// A saved default may be canonical ('seedance-2.0@fal') while the value on disk is a legacy one-word
// id (codex finding): without canonical mapping no option is selected, the radiogroup loses its tab
// stop, and saving would report a phantom backend change.
//
// The list itself is registry-derived: every (model, provider) pair the build can render is offerable
// as a default, because a default is just what the create page starts on — including the Segmind
// pairs, whose per-second rate nobody publishes.
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { http, HttpResponse, server } from '../../test/msw';
import { gate } from '../../test/cast';
import { CAST_IMAGE_MODELS } from '../../test/fixtures';
import { ToastProvider } from '../ui/Toast';
import { DefaultsCard } from './DefaultsCard';
import { BACKEND_IDS } from '../../../../../src/lib/render-models.js';

function renderCard() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider><DefaultsCard /></ToastProvider>
    </QueryClientProvider>,
  );
  return qc;
}

const defaults = (backend: string, aspect = '9:16') =>
  http.get('/api/settings/defaults', () =>
    HttpResponse.json({ backend, aspect, resolution: '720p', seedanceResolution: '480p' }));

const backendGroup = () => screen.getByRole('radiogroup', { name: 'Default render backend' });

describe('DefaultsCard backend normalization', () => {
  beforeEach(() => server.use(defaults('seedance-2.0@fal')));

  it('maps a canonical saved default onto its option', async () => {
    renderCard();
    // The picker renders instantly with its pre-seed state, so WAIT for the seeded selection —
    // asserting on first paint would (vacuously) see the initial value.
    await waitFor(() =>
      expect(screen.getByRole('radio', { name: /Seedance 2\.0 fal/ })).toHaveAttribute('aria-checked', 'true'));
    expect(screen.getByRole('radio', { name: /Kling/ })).toHaveAttribute('aria-checked', 'false');
  });

  it('still takes the legacy one-word value as itself', async () => {
    // 'seedance', not 'kling': the initial state IS kling, so only a non-initial legacy value
    // proves the seed actually ran.
    server.use(defaults('seedance'));
    renderCard();
    await waitFor(() =>
      expect(screen.getByRole('radio', { name: /Seedance 2\.0 fal/ })).toHaveAttribute('aria-checked', 'true'));
  });
});

describe('DefaultsCard — every renderable pair is offerable as the default', () => {
  it('offers exactly the registry\'s backend ids, Segmind included', async () => {
    server.use(defaults('kling'));
    renderCard();
    await waitFor(() => expect(within(backendGroup()).getAllByRole('radio')).toHaveLength(BACKEND_IDS.length));
    expect(screen.getAllByText('Segmind').length).toBe(
      BACKEND_IDS.filter((id: string) => id.endsWith('@segmind')).length,
    );
  });

  it('hydrates a Segmind default and saves the compound id it was picked as', async () => {
    let body: unknown = null;
    server.use(
      defaults('seedance-2.5@segmind', '21:9'),
      http.post('/api/settings/defaults', async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ written: ['RENDER_BACKEND'] });
      }),
    );
    renderCard();
    await waitFor(() =>
      expect(screen.getByRole('radio', { name: /Seedance 2\.5 Segmind/ })).toHaveAttribute('aria-checked', 'true'));
    // 21:9 is a Seedance 2.5 ratio — the seeded aspect survives because the model renders it
    expect(screen.getByRole('radio', { name: /21:9/ })).toHaveAttribute('aria-checked', 'true');

    await userEvent.click(screen.getByRole('radio', { name: /Seedance 2\.0 Segmind/ }));
    // 2.0 on Segmind renders 21:9 too, so only the backend changed
    await userEvent.click(screen.getByRole('button', { name: 'Save defaults' }));
    await waitFor(() => expect(body).toEqual({ backend: 'seedance-2.0@segmind' }));
  });

  it('trims an aspect the newly chosen model cannot render', async () => {
    let body: unknown = null;
    server.use(
      defaults('seedance-2.5@segmind', '21:9'),
      http.post('/api/settings/defaults', async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ written: ['RENDER_BACKEND', 'KLING_ASPECT'] });
      }),
    );
    renderCard();
    await waitFor(() =>
      expect(screen.getByRole('radio', { name: /Seedance 2\.5 Segmind/ })).toHaveAttribute('aria-checked', 'true'));

    await userEvent.click(screen.getByRole('radio', { name: /Kling/ }));
    expect(screen.queryByRole('radio', { name: /21:9/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Save defaults' }));
    // a pair the create page would refuse is never what gets saved
    await waitFor(() => expect(body).toEqual({ backend: 'kling-o3@fal', aspect: '16:9' }));
  });
});

// The resolution control is per MODEL: it offers the chosen backend's own ladder, seeds from the
// per-model map (the server reads the knob each model ACTUALLY uses — never a stale
// KLING_RESOLUTION for a Seedance backend), and posts `resolution` for the server to write to the
// TARGET model's knob.
describe('DefaultsCard — per-model resolution', () => {
  const withResolutions = (backend: string) =>
    http.get('/api/settings/defaults', () =>
      HttpResponse.json({
        backend, aspect: '16:9', resolution: '720p',
        // kling-o3 is null on the wire now — the server reports no tier for a ladder-less model
        resolutions: { 'kling-o3': null, 'seedance-2.0': '480p', 'seedance-2.5': '720p' },
        seedanceResolution: '480p',
      }));
  const resolutionGroup = () => screen.getByRole('radiogroup', { name: 'Default resolution' });

  it('offers the chosen model’s ladder, seeded from ITS knob, and posts only a real change', async () => {
    let body: unknown = null;
    server.use(
      withResolutions('seedance-2.5@fal'),
      http.post('/api/settings/defaults', async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({ written: ['SEEDANCE25_RESOLUTION'] });
      }),
    );
    renderCard();
    await waitFor(() =>
      expect(within(resolutionGroup()).getByRole('radio', { name: '720p' })).toHaveAttribute('aria-checked', 'true'));
    // 2.5's ladder only — a tier the model cannot render is not offerable
    expect(within(resolutionGroup()).queryByRole('radio', { name: '1080p' })).not.toBeInTheDocument();

    await userEvent.click(within(resolutionGroup()).getByRole('radio', { name: '480p' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save defaults' }));
    // resolution-only save: the server maps it onto the saved default backend's knob
    await waitFor(() => expect(body).toEqual({ resolution: '480p' }));
  });

  it('switching backends shows THAT model’s saved tier — never the previous model’s pick', async () => {
    server.use(withResolutions('seedance-2.5@fal'));
    renderCard();
    await waitFor(() =>
      expect(screen.getByRole('radio', { name: /Seedance 2\.5 fal/ })).toHaveAttribute('aria-checked', 'true'));
    // 2.0's own saved tier (480p), not 720p carried over from the 2.5 view
    await userEvent.click(screen.getByRole('radio', { name: /Seedance 2\.0 fal/ }));
    expect(within(resolutionGroup()).getByRole('radio', { name: '480p' })).toHaveAttribute('aria-checked', 'true');
    // Kling has no ladder at all: no tier buttons, and the card says why instead of showing blanks
    await userEvent.click(screen.getByRole('radio', { name: /Kling/ }));
    expect(within(resolutionGroup()).queryAllByRole('radio')).toHaveLength(0);
    expect(screen.getByText(/renders at the endpoint’s own output/)).toBeInTheDocument();
  });
});

describe('DefaultsCard — new character images', () => {
  const model = () => screen.getByRole('combobox', { name: 'Default image model' });
  const renderWith = (stored: string | null) => {
    const posts: unknown[] = [];
    let reads = 0;
    server.use(
      http.get('/api/settings/defaults', () => HttpResponse.json({ backend: 'kling', aspect: '16:9', imageModel: stored })),
      http.get('/api/cast/image-models', () => { reads++; return HttpResponse.json(CAST_IMAGE_MODELS); }),
      http.post('/api/settings/defaults', async ({ request }) => {
        const body = await request.json() as { imageModel?: string };
        posts.push(body);
        if (body.imageModel !== undefined) stored = body.imageModel || null;
        return HttpResponse.json({ written: ['IMAGE_MODEL'] });
      }),
    );
    const qc = renderCard();
    return { posts, reads: () => reads, qc };
  };
  it('offers only usable pairs, posts the provider id for an explicit choice and clears to Auto with an empty string', async () => {
    const { posts, reads } = renderWith(null);
    await screen.findByRole('option', { name: /Nano Banana 3.*fal.ai/i });
    expect(model()).toHaveValue('');
    expect(screen.getByRole('option', { name: /Nano Banana 3.*Segmind/i })).toBeDisabled();
    await userEvent.selectOptions(model(), 'nano-banana-3@fal');
    await userEvent.click(screen.getByRole('button', { name: 'Save defaults' }));
    await waitFor(() => expect(posts).toEqual([{ imageModel: 'nano-banana-3@fal' }]));
    await waitFor(() => expect(reads()).toBeGreaterThan(1));
    await userEvent.selectOptions(model(), '');
    await userEvent.click(screen.getByRole('button', { name: 'Save defaults' }));
    await waitFor(() => expect(posts[1]).toEqual({ imageModel: '' }));
    expect(posts).toHaveLength(2);
  });
  it('does not move an edited resolution to a different model during a defaults refresh', async () => {
    const { posts, qc } = renderWith(null);
    await screen.findByRole('option', { name: /Nano Banana 3.*fal.ai/i });
    const switchModel = (backend: string) => act(() => {
      qc.setQueryData(['settings-defaults'], {
        backend, aspect: '16:9', imageModel: null,
        resolutions: { 'seedance-2.0': '480p', 'seedance-2.5': '480p' },
      });
    });
    switchModel('seedance-2.0@fal');
    await userEvent.click(await screen.findByRole('radio', { name: '720p' }));
    await userEvent.selectOptions(model(), 'nano-banana-3@fal');
    switchModel('seedance-2.5@fal');
    await waitFor(() => expect(screen.getByRole('radio', { name: /Seedance 2\.5 fal/ })).toHaveAttribute('aria-checked', 'true'));
    expect(screen.getByRole('radio', { name: '480p' })).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(screen.getByRole('button', { name: 'Save defaults' }));
    await waitFor(() => expect(posts).toEqual([{ imageModel: 'nano-banana-3@fal' }]));
  });

  it('does not overwrite refreshed video defaults when just changing the image model', async () => {
    const { posts, qc } = renderWith(null);
    await screen.findByRole('option', { name: /Nano Banana 3.*fal.ai/i });
    await userEvent.selectOptions(model(), 'nano-banana-3@fal');
    act(() => { qc.setQueryData(['settings-defaults'], { backend: 'seedance-2.5@fal', aspect: '21:9', imageModel: null }); });
    await userEvent.click(screen.getByRole('button', { name: 'Save defaults' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts).toEqual([{ imageModel: 'nano-banana-3@fal' }]);
  });

  it('follows a refreshed image default after undoing a local choice', async () => {
    const { posts, qc } = renderWith(null);
    await screen.findByRole('option', { name: /Nano Banana 3.*fal.ai/i });
    await userEvent.selectOptions(model(), 'nano-banana-3@fal');
    await userEvent.selectOptions(model(), '');
    act(() => { qc.setQueryData(['settings-defaults'], { backend: 'kling', aspect: '16:9', imageModel: 'nano-banana-3@fal' }); });
    await waitFor(() => expect(model()).toHaveValue('nano-banana-3@fal'));
    await userEvent.click(screen.getByRole('radio', { name: /9:16/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Save defaults' }));
    await waitFor(() => expect(posts).toEqual([{ aspect: '9:16' }]));
  });

  it('keeps the chosen model visible until the saved defaults return', async () => {
    const hold = gate();
    const { posts } = renderWith(null);
    await screen.findByRole('option', { name: /Nano Banana 3.*fal.ai/i });
    await userEvent.selectOptions(model(), 'nano-banana-3@fal');
    let reading = false;
    server.use(http.get('/api/settings/defaults', async () => {
      reading = true;
      await hold.opened;
      return HttpResponse.json({ backend: 'kling', aspect: '16:9', imageModel: 'nano-banana-3@fal' });
    }));
    try {
      await userEvent.click(screen.getByRole('button', { name: 'Save defaults' }));
      await waitFor(() => expect(reading).toBe(true));
      expect(posts).toEqual([{ imageModel: 'nano-banana-3@fal' }]);
      expect(model()).toBeDisabled();
      expect(model()).toHaveValue('nano-banana-3@fal');
    } finally { hold.open(); }
    await waitFor(() => expect(model()).toBeEnabled());
    expect(model()).toHaveValue('nano-banana-3@fal');
  });

  it.each(['custom@segmind', 'nano-banana-3@segmind'])('retains saved unavailable %s across unrelated changes', async (chosen) => {
    const { posts } = renderWith(chosen);
    await waitFor(() => expect(model()).toHaveValue(chosen));
    await userEvent.click(screen.getByRole('radio', { name: /9:16/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Save defaults' }));
    await waitFor(() => expect(posts).toEqual([{ aspect: '9:16' }]));
  });
});
