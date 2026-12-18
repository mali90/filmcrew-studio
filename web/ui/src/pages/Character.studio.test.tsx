// The character owns its Studio history. Looking never submits anything. Adding reuses the exact
// version being shown, and deletion needs an explicit confirmation of that history even at zero.
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { changesIn, gate, recordRequests } from '../test/cast';
import { CAST_AT, CAST_DRAFT_ID, makeCastBatch, makeCastDraft, makeCastDraftRow, makeCastImage } from '../test/fixtures';
import { http, HttpResponse, server } from '../test/msw';
import { installStorage } from '../test/storage';
import { ToastProvider } from '../components/ui/Toast';
import Cast from './Cast';
import Character from './Character';

const PROFILE = '/api/cast/profiles/bea';
const HISTORY = PROFILE + '/history';
const REV = 'a'.repeat(64);
const NEXT = 'b'.repeat(64);
const target = { slug: 'bea', name: 'Bea', heroRef: 'bea-01.png', existingRefs: ['bea-01.png'] };
const example = (count = 2) => ({
  slug: 'bea', name: 'Bea', description: '# Bea\n\nA baker.', voice: null, waitingViews: 2,
  refs: Array.from({ length: count }, (_, i) => ({
    id: 'bea-0' + (i + 1), type: 'reference', file: 'bea-0' + (i + 1) + '.png', abs: 'local', url: '/mock/' + (i + 1),
  })),
});
const receipt = {
  ...makeCastImage({ id: 'i002' }).provenance, billedUsd: 0.025, submits: 1,
};
const scratch = makeCastDraft({
  status: 'committed', commit: { slug: 'bea', mode: 'create' },
  images: [makeCastImage(), makeCastImage({ id: 'i002', provenance: receipt })],
});
const extension = makeCastDraft({
  id: '20261218-115506-55af', kind: 'extend', target,
  batches: [
    makeCastBatch({ kind: 'views', imageIds: ['i002','i003'] }),
    makeCastBatch({ id: 'b002', kind: 'retrieve', imageIds: ['i002'], estUsd: 0 }),
  ],
  images: [
    makeCastImage({ role: 'existing', batchId: null, url: '/mock/copied', provenance: { source: 'existing' } }),
    makeCastImage({ id: 'i002', role: 'view', view: 'profile', url: '/mock/profile' }),
    makeCastImage({ id: 'i003', role: 'view', view: 'back', status: 'refused', url: null }),
    makeCastImage({ id: 'i004', role: 'view', view: 'full-body', url: '/mock/upload', batchId: null, provenance: { source: 'upload' } }),
  ],
});
const archive = (version = REV) => ({
  version, refs: example().refs.map((r) => r.file), draftImages: 4, unused: 3, generated: 3, uploads: 1,
  drafts: [scratch, extension], used: { [scratch.id]: ['i001'] } as Record<string, string[]>,
});
const versioned = (n: number, version = REV) => ({
  ...archive(version), draftImages: n, generated: n, uploads: 0, unused: n, used: {},
  drafts: [makeCastDraft({ images: Array.from({ length: n }, (_, k) => makeCastImage({ id: 'i00' + (k + 1) })) })],
});
const unanswered = (version = REV) => ({
  ...versioned(0, version), recoverable: 1,
  drafts: [{
    ...extension, batches: [makeCastBatch({ kind: 'views', state: 'partial' })],
    images: [
      makeCastImage({ role: 'view', status: 'abandoned' }),
      makeCastImage({ id: 'i002', role: 'view', status: 'abandoned', provenance: { requestId: null } }),
    ],
  }],
});
const roster = (count: number) => ({ characters: [example(count)], unassigned: { references: [], voices: [] } });
function GenerationPage() {
  const navigate = useNavigate();
  return <><p>More views of Bea</p><button onClick={() => navigate(-1)}>Back to profile</button></>;
}
function show(route = '/cast/bea', count = 2, cast = roster(count)) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  server.use(http.get('/api/cast/characters', () => HttpResponse.json(cast)));
  const ui = render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={[route]}>
          <Routes>
            <Route path="/cast" element={<Cast />} />
            <Route path="/cast/:slug" element={<Character />} />
            <Route path="/cast/:slug/generate" element={<GenerationPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { ...ui, qc };
}
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const findButton = (name: string | RegExp) => screen.findByRole('button', { name });
const openHistory = async () => userEvent.click(await findButton(/^Studio history/i));
const openDelete = async () => userEvent.click(await findButton('Delete Bea'));
const confirm = () => button('Delete character');
let restore: () => void;
beforeEach(() => {
  restore = installStorage();
  server.use(http.get(HISTORY, () => HttpResponse.json(archive())));
});
afterEach(() => { restore(); onlineManager.setOnline(true); });

describe('Character generation entry', () => {
  it.each([0, 2])('opens the bound generation route from %i references without ordering', async (count) => {
    const seen = recordRequests();
    show('/cast/bea', count);
    const tile = await screen.findByRole('link', { name: count ? 'Generate' : 'Generate a look' });
    expect(tile).toHaveAttribute('href', '/cast/bea/generate');
    expect(screen.getByRole('link', { name: /Generate matching views/i })).toHaveAttribute('href', '/cast/bea/generate');
    await userEvent.click(tile);
    expect(await screen.findByText('More views of Bea')).toBeInTheDocument();
    expect(changesIn(seen)).toEqual([]);
  });
  it.each([
    [0, /^Generate a look$/], [2, /^Generate matching views/],
  ] as const)('protects unsaved edits before leaving through a Generate link with %i references', async (count, label) => {
    const seen = recordRequests();
    show('/cast/bea', count);
    const bio = await screen.findByRole('textbox', { name: 'Description' });
    const link = screen.getByRole('link', { name: label });
    await userEvent.type(bio, ' Loves the moon.');
    await userEvent.click(link);
    expect(screen.getByRole('dialog')).toHaveTextContent(/save/i);
    await userEvent.keyboard('{Escape}');
    expect(bio).toHaveValue('A baker. Loves the moon.');
    expect(link).toHaveFocus();
    expect(changesIn(seen)).toEqual([]);
    let saved = false;
    server.use(
      http.put(PROFILE, () => { saved = true; return HttpResponse.json({ slug: 'bea' }); }),
      http.get('/api/cast/characters', () => {
        const current = roster(count);
        if (saved) current.characters[0]!.description += ' Loves the moon.';
        return HttpResponse.json(current);
      }),
    );
    await userEvent.click(link);
    await userEvent.click(button('Save and continue'));
    expect(await screen.findByText('More views of Bea')).toBeInTheDocument();
    await userEvent.click(button('Back to profile'));
    expect(await screen.findByRole('textbox', { name: 'Description' })).toHaveValue('A baker. Loves the moon.');
    expect(changesIn(seen)).toHaveLength(1);
    expect(changesIn(seen)[0]).toMatchObject({ method: 'PUT', path: PROFILE, json: { description: 'A baker. Loves the moon.' } });
  });

  it('does not classify words typed after Save was clicked as already stored', async () => {
    const sent = gate();
    const hold = gate();
    const seen = recordRequests();
    server.use(http.put(PROFILE, async () => {
      sent.open();
      await hold.opened;
      return HttpResponse.json({ slug: 'bea' });
    }));
    show();
    const bio = await screen.findByRole('textbox', { name: 'Description' });
    await userEvent.type(bio, ' Saved.');
    await userEvent.click(button('Save'));
    try {
      await sent.opened;
      await userEvent.type(bio, ' Still editing.');
    } finally { hold.open(); }
    await waitFor(() => expect(button('Save')).toBeEnabled());
    expect(changesIn(seen)[0]).toMatchObject({ method: 'PUT', path: PROFILE, json: { description: 'A baker. Saved.' } });
    await userEvent.click(screen.getByRole('link', { name: 'Generate' }));
    expect(screen.getByRole('dialog')).toHaveTextContent(/save/i);
    expect(bio).toHaveValue('A baker. Saved. Still editing.');
  });

  it('does not leave a failed profile save, and offers an explicit discard before navigating', async () => {
    const seen = recordRequests();
    server.use(http.put(PROFILE, () => HttpResponse.json({ error: 'Write failed', hint: 'Check the profile' }, { status: 409 })));
    show();
    const bio = await screen.findByRole('textbox', { name: 'Description' });
    await userEvent.type(bio, ' Unsaved.');
    await userEvent.click(screen.getByRole('link', { name: 'Generate' }));
    await userEvent.click(button('Save and continue'));
    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent(/Write failed/);
    expect(bio).toHaveValue('A baker. Unsaved.');
    expect(screen.queryByText('More views of Bea')).toBeNull();
    await userEvent.click(button('Discard edits'));
    expect(await screen.findByText('More views of Bea')).toBeInTheDocument();
    await userEvent.click(button('Back to profile'));
    expect(await screen.findByRole('textbox', { name: 'Description' })).toHaveValue('A baker.');
    expect(changesIn(seen)).toHaveLength(1);
  });

  it('prevents both generation and adding an unused image at the seven-reference cap', async () => {
    show('/cast/bea', 7);
    const tile = await findButton('Generate');
    expect(tile).toBeDisabled();
    expect(tile).toHaveAttribute('title', expect.stringContaining('7'));
    expect(screen.queryByRole('link', { name: /generate/i })).toBeNull();
    await openHistory();
    const add = screen.getAllByRole('button', { name: /^Add to references/ });
    expect(add).toHaveLength(3);
    for (const b of add) expect(b).toBeDisabled();
  });
  it('keeps bound drafts off In progress, but shows the number of views waiting on the card', async () => {
    server.use(http.get('/api/cast/drafts', () => HttpResponse.json({ drafts: [
      makeCastDraftRow({ kind: 'extend', target, name: 'Bound' }),
      makeCastDraftRow({ id: '20261212-120000-0001', kind: 'extend', status: 'committing', name: 'Incomplete append' }),
      makeCastDraftRow({ id: '20261212-120000-0002', kind: 'upload', name: 'Ungrouped' }),
    ] })));
    show('/cast');
    expect(await screen.findByRole('link', { name: 'Continue Ungrouped (draft)' })).toBeInTheDocument();
    expect(screen.queryByText('Bound')).not.toBeInTheDocument();
    expect(screen.queryByText('Incomplete append')).not.toBeInTheDocument();
    const article = (await screen.findByRole('link', { name: 'Edit Bea' })).closest('article')!;
    expect(article).toHaveTextContent('2 views waiting');
  });
});

describe('Studio history', () => {
  it('shows local uploads with missing or null status, excluding failed uploads, missing bytes and cached references', async () => {
    const seen = recordRequests();
    const upload = { ...makeCastImage({ role: 'upload', batchId: null, provenance: null }), status: undefined };
    const images = [
      upload, { ...upload, id: 'i002', status: null, url: '/mock/original' },
      { ...upload, id: 'i003', url: null }, { ...upload, id: 'i004', status: 'failed' },
      { ...upload, id: 'i005', role: 'existing' }, { ...upload, id: 'i006', role: 'look' },
    ];
    server.use(http.get(HISTORY, () => HttpResponse.json({
      ...versioned(2), uploads: 2, generated: 0, drafts: [{ ...scratch, images, batches: [] }],
    })));
    show();
    await openHistory();
    const area = screen.getByRole('region', { name: 'Studio history' });
    expect([...area.querySelectorAll('img')].map((item) => item.getAttribute('src'))).toEqual([upload.url, '/mock/original']);
    expect(within(area).getAllByRole('button', { name: /^Add to references .*Original upload/ })).toHaveLength(2);
    expect(changesIn(seen)).toEqual([]);
  });
  it('remembers disclosure and lists dated batches with costs, uploaded originals and no duplicate retrieves', async () => {
    const seen = recordRequests();
    const { unmount } = show();
    const history = await findButton(/^Studio history/i);
    expect(history).toHaveTextContent('4 images');
    expect(history).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: /add to references/i })).toBeNull();
    await userEvent.click(history);
    const area = screen.getByRole('region', { name: 'Studio history' });
    expect(area).toHaveTextContent(/Looks/i);
    expect(area).toHaveTextContent(/Views/i);
    expect(area).toHaveTextContent(/Uploads?/i);
    expect(area).toHaveTextContent('$0.03 billed + ≈ $0.05 est.');
    expect(area.querySelector('time')).toHaveAttribute('datetime', CAST_AT);
    expect(area.querySelectorAll('img')).toHaveLength(4);
    expect(area.querySelector('img[src="/mock/copied"]')).toBeNull();
    expect(area.querySelector('img[src="/mock/upload"]')).toBeVisible();
    expect(within(area).getAllByRole('button', { name: /^Add to references/ })).toHaveLength(3);
    expect(within(area).queryByRole('button', { name: /delete|discard/i })).toBeNull();
    expect(localStorage.getItem('kva-studio-open')).toBe('1');
    unmount();
    show();
    expect(await findButton(/^Studio history/i)).toHaveAttribute('aria-expanded', 'true');
    await openHistory();
    expect(localStorage.getItem('kva-studio-open')).toBe('0');
    expect(changesIn(seen)).toEqual([]);
  });

  it('dates each original with its prepared copy and retains earlier uploads separately', async () => {
    const before = '2026-12-10T10:15:00.000Z';
    const after = '2026-12-17T20:30:00.000Z';
    const upload = (id: string, completedAt: string, originalId?: string) => makeCastImage({
      id, role: 'upload', url: '/mock/' + id, batchId: null, provenance: { source: 'upload', completedAt, originalId },
    });
    const draft = makeCastDraft({
      batches: [], images: [upload('i001', before), upload('i002', before, 'i001'), upload('i003', after)],
    });
    server.use(http.get(HISTORY, () => HttpResponse.json({
      ...archive(), drafts: [draft], generated: 0, uploads: 3, draftImages: 3, unused: 3, used: {},
    })));
    show();
    await openHistory();
    const area = screen.getByRole('region', { name: 'Studio history' });
    expect([...area.querySelectorAll('time')].map((item) => item.dateTime)).toEqual([after, before]);
    expect(within(area).getAllByRole('button', { name: /^View Original upload/ })).toHaveLength(2);
    expect(within(area).getByRole('button', { name: /^View Prepared copy/ })).toBeEnabled();
    expect([...area.querySelectorAll('img')].map((item) => item.getAttribute('src'))).toEqual(['/mock/i003', '/mock/i001', '/mock/i002']);
  });

  it('keeps full-size navigation inside the viewer, then restores the exact opener', async () => {
    const seen = recordRequests();
    show();
    const thumb = await findButton(/View bea-02.png/i);
    await userEvent.click(thumb);
    const dlg = screen.getByRole('dialog');
    expect(within(dlg).getByRole('img')).toHaveAttribute('src', '/mock/2');
    expect(dlg).toContainElement(document.activeElement as HTMLElement);
    await userEvent.keyboard('{ArrowLeft}');
    expect(within(dlg).getByRole('img')).toHaveAttribute('src', '/mock/1');
    await userEvent.keyboard('{ArrowRight}');
    expect(within(dlg).getByRole('img')).toHaveAttribute('src', '/mock/2');
    await userEvent.tab({ shift: true });
    expect(dlg).toContainElement(document.activeElement as HTMLElement);
    await userEvent.tab();
    expect(dlg).toContainElement(document.activeElement as HTMLElement);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(thumb).toHaveFocus();
    await openHistory();
    const area = screen.getByRole('region', { name: 'Studio history' });
    const enlarge = within(area).getAllByRole('button', { name: /^View / })[0]!;
    await userEvent.click(enlarge);
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Close/ }));
    expect(enlarge).toHaveFocus();
    expect(changesIn(seen)).toEqual([]);
  });

  it('adds the chosen history image once locally, refreshes the roster and keeps unsaved profile words', async () => {
    const seen = recordRequests();
    const hold = gate();
    let attached = false;
    server.use(
      http.get(HISTORY, () => HttpResponse.json(attached ? { ...archive(NEXT), used: { [scratch.id]: ['i001','i002'] } } : archive())),
      http.post(PROFILE + '/references', async () => {
        await hold.opened;
        attached = true;
        return HttpResponse.json({ slug: 'bea', mode: 'append', profile: null, files: [{ imageId: 'i002', file: 'bea-03.png', sha256: NEXT, view: 'front' }] });
      }),
    );
    show();
    await openHistory();
    const bio = screen.getByRole('textbox', { name: 'Description' });
    await userEvent.type(bio, ' Loves clocks.');
    const item = screen.getByRole('region', { name: 'Studio history' }).querySelector('img[src*="/i002.png"]')!.closest('li')!;
    const add = within(item).getByRole('button', { name: /^Add to references/ });
    try {
      await userEvent.dblClick(add);
      await waitFor(() => expect(changesIn(seen)).toHaveLength(1));
      expect(changesIn(seen)[0]).toMatchObject({ method: 'POST', path: PROFILE + '/references', json: { draftId: CAST_DRAFT_ID, imageId: 'i002', version: REV } });
      expect(add).toBeDisabled();
    } finally { hold.open(); }
    await waitFor(() => expect(within(item).queryByRole('button', { name: /^Add to references/ })).toBeNull());
    await waitFor(() => expect(seen.filter((r) => r.path === '/api/cast/characters').length).toBeGreaterThan(1));
    expect(bio).toHaveValue('A baker. Loves clocks.');
    expect(changesIn(seen)).toHaveLength(1);
  });

  it.each([2, 7])('offers only the interrupted free Add when %i references are visible, even if already copied', async (count) => {
    const seen = recordRequests();
    const hold = gate();
    const resume = { draftId: extension.id, imageId: 'i002' };
    const used = { [scratch.id]: ['i001'], [extension.id]: ['i002'] };
    let complete = false;
    server.use(
      http.get(HISTORY, () => HttpResponse.json({
        ...archive(complete ? NEXT : REV), used, unused: 2, resume: complete ? undefined : resume,
      })),
      http.post(PROFILE + '/references', async () => {
        await hold.opened;
        complete = true;
        return HttpResponse.json({ slug: 'bea', mode: 'append', profile: null, files: [] });
      }),
    );
    show('/cast/bea', count);
    const finish = await findButton('Finish adding reference');
    expect(screen.getByRole('region', { name: 'Studio history' })).toHaveTextContent(/free/i);
    expect(button('Save')).toBeDisabled();
    expect(screen.queryByRole('link', { name: 'Finish adding views' })).toBeNull();
    await openHistory();
    await waitFor(() => expect(finish).toBeEnabled());
    const normal = screen.getAllByRole('button', { name: /^Add to references/ });
    expect(normal).toHaveLength(2);
    for (const b of normal) expect(b).toBeDisabled();
    expect(screen.queryByText(/unlink one first/i)).toBeNull();
    expect(changesIn(seen)).toEqual([]);
    try {
      await userEvent.dblClick(finish);
      await waitFor(() => expect(changesIn(seen)).toHaveLength(1));
      expect(changesIn(seen)[0]).toMatchObject({
        method: 'POST', path: PROFILE + '/references', json: { ...resume, version: REV },
      });
      expect(finish).toBeDisabled();
    } finally { hold.open(); }
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Finish adding reference' })).toBeNull());
    await waitFor(() => {
      for (const b of normal) expect(b).toHaveProperty('disabled', count === 7);
    });
    expect(changesIn(seen)).toHaveLength(1);
  });

  it('uses the same history snapshot to pause uploads, assignments and unlinks during an interrupted Add', async () => {
    const seen = recordRequests();
    const { qc } = show();
    await findButton(/^Studio history/);
    const reference = { ...example(1).refs[0], id: 'hat', file: 'hat.png' };
    act(() => { qc.setQueryData(['cast-characters'], { ...roster(2), unassigned: { references: [reference], voices: [] } }); });
    await userEvent.click(await findButton(/Pick from library/));
    const upload = screen.getByLabelText('Upload reference images');
    const controls = [button('Unlink bea-01.png'), button('Add'), upload, button('Link hat.png')];
    for (const control of controls) expect(control).toBeEnabled();
    act(() => {
      qc.setQueryData(['cast-history', 'bea'], {
        ...archive(NEXT), resume: { draftId: extension.id, imageId: 'i002' },
      });
    });
    await findButton('Finish adding reference');
    for (const control of controls) expect(control).toBeDisabled();
    expect(button(/View bea-01.png/i)).toBeEnabled();
    await userEvent.upload(upload, new File(['png'], 'img.png', { type: 'image/png' }));
    for (const control of controls) await userEvent.click(control);
    expect(changesIn(seen)).toEqual([]);
    expect(seen.filter((r) => r.path === HISTORY)).toHaveLength(1);
    act(() => { qc.setQueryData(['cast-history', 'bea'], archive()); });
    await waitFor(() => {
      for (const control of controls) expect(control).toBeEnabled();
    });
  });

  it('asks for an explicit new recovery click after a 409 and uses the refreshed version', async () => {
    const seen = recordRequests();
    const resume = { draftId: scratch.id, imageId: 'i002' };
    let attempts = 0;
    server.use(
      http.get(HISTORY, () => HttpResponse.json({
        ...archive(attempts ? NEXT : REV), resume: attempts >= 2 ? undefined : resume,
      })),
      http.post(PROFILE + '/references', () => {
        attempts++;
        if (attempts === 1) return HttpResponse.json({ error: 'References changed', hint: 'Review first' }, { status: 409 });
        return HttpResponse.json({ slug: 'bea', mode: 'append', profile: null, files: [] });
      }),
    );
    show();
    const finish = await findButton('Finish adding reference');
    act(() => onlineManager.setOnline(false));
    try {
      expect(finish).toBeDisabled();
      await userEvent.click(finish);
    } finally { act(() => onlineManager.setOnline(true)); }
    await waitFor(() => expect(finish).toBeEnabled());
    expect(changesIn(seen)).toEqual([]);
    await userEvent.click(finish);
    expect(await screen.findByText(/References changed/)).toBeInTheDocument();
    await waitFor(() => expect(finish).toBeEnabled());
    expect(changesIn(seen)).toHaveLength(1);
    await userEvent.click(finish);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Finish adding reference' })).toBeNull());
    expect(changesIn(seen).map((r) => r.json)).toEqual([{ ...resume, version: REV }, { ...resume, version: NEXT }]);
  });

  it.each(['committed', 'open'] as const)('checks abandoned work in a %s session once and returns the recovered file to its original batch', async (status) => {
    const seen = recordRequests();
    const hold = gate();
    const base = status === 'committed' ? scratch : extension;
    const path = '/api/cast/drafts/' + base.id + '/batches/b001/retrieve';
    let recovered = false;
    const original = makeCastBatch({ kind: status === 'committed' ? 'looks' : 'views', state: 'partial' });
    server.use(
      http.get(HISTORY, () => {
        const draft = {
          ...base, batches: [original, makeCastBatch({ id: 'b002', kind: 'retrieve', imageIds: ['i002'] })],
          images: [makeCastImage(), makeCastImage({
            id: 'i002', status: recovered ? 'done' : 'abandoned',
            ...(status === 'open' && { role: 'view' as const, view: 'profile' as const }),
          })],
        };
        return HttpResponse.json({ ...versioned(recovered ? 2 : 1, recovered ? NEXT : REV), drafts: [draft], recoverable: recovered ? undefined : 1 });
      }),
      http.post(path, async () => {
        await hold.opened;
        recovered = true;
        return HttpResponse.json({ batch: makeCastBatch({ id: 'b003', kind: 'retrieve', state: 'queued' }) }, { status: 202 });
      }),
    );
    show();
    await openHistory();
    const history = screen.getByRole('region', { name: 'Studio history' });
    const originalHeading = within(history).getByRole('heading', { name: status === 'committed' ? 'Looks' : 'Views' });
    const check = within(history).getByRole('button', { name: 'Check again' });
    expect(history).toHaveTextContent(/outcome unknown/i);
    expect(history).toHaveTextContent(/free/i);
    expect(changesIn(seen)).toEqual([]);
    try {
      await userEvent.dblClick(check);
      await waitFor(() => expect(changesIn(seen)).toHaveLength(1));
      expect(changesIn(seen)[0]).toMatchObject({ method: 'POST', path, body: '' });
      expect(check).toBeDisabled();
    } finally { hold.open(); }
    await waitFor(() => expect(history.querySelectorAll('img')).toHaveLength(2));
    expect(originalHeading.parentElement!.parentElement!.querySelector('img[src*="i002.png"]')).toBeVisible();
    expect(within(history).queryByRole('button', { name: 'Check again' })).toBeNull();
    expect(changesIn(seen)).toHaveLength(1);
  });

  it('avoids a second check while the first is pending and never tries a missing receipt', async () => {
    const seen = recordRequests();
    const batch = makeCastBatch({ state: 'partial' });
    const missing = makeCastImage({ id: 'i002', status: 'abandoned', provenance: { submits: 1, requestId: null } });
    const checking = makeCastBatch({ id: 'b002', kind: 'retrieve', state: 'running', imageIds: ['i001'] });
    const images = [makeCastImage({ status: 'abandoned' }), missing];
    const pending = { ...scratch, images, batches: [batch, checking] };
    server.use(http.get(HISTORY, () => HttpResponse.json({ ...versioned(0), drafts: [pending], recoverable: 1 })));
    const { qc } = show();
    await openHistory();
    const history = screen.getByRole('region', { name: 'Studio history' });
    expect(within(history).getByRole('button', { name: /Checking/ })).toBeDisabled();
    expect(within(history).queryByRole('button', { name: 'Check again' })).toBeNull();
    act(() => { qc.setQueryData(['cast-history', 'bea'], { ...versioned(0, NEXT), drafts: [{ ...scratch, images: [missing], batches: [batch] }] }); });
    await waitFor(() => expect(within(history).queryByRole('button', { name: /Checking|Check again/ })).toBeNull());
    expect(history).toHaveTextContent(/outcome unknown/i);
    expect(changesIn(seen)).toEqual([]);
  });

  it('distinguishes repeated takes of the same view in the accessible controls', async () => {
    const views = makeCastDraft({
      batches: [makeCastBatch({ kind: 'views', imageIds: ['i001', 'i002'] })],
      images: [makeCastImage({ role: 'view', view: 'profile' }), makeCastImage({ role: 'view', view: 'profile', id: 'i002' })],
    });
    server.use(http.get(HISTORY, () => HttpResponse.json({ ...versioned(2), drafts: [views] })));
    show();
    await openHistory();
    expect(button(/View Profile view of Bea, take 1/i)).toBeEnabled();
    expect(button(/Add to references .*Profile view of Bea, take 2/i)).toBeEnabled();
  });

  it('does not retry a stale Add by itself', async () => {
    const seen = recordRequests();
    let changed = false;
    server.use(
      http.get(HISTORY, () => HttpResponse.json(archive(changed ? NEXT : REV))),
      http.post(PROFILE + '/references', () => {
        changed = true;
        return HttpResponse.json({ error: 'References changed', hint: 'Review again' }, { status: 409 });
      }),
    );
    show();
    await openHistory();
    await userEvent.click(screen.getAllByRole('button', { name: /^Add to references/ })[0]!);
    await waitFor(() => expect(seen.filter((r) => r.path === HISTORY).length).toBeGreaterThan(1));
    expect(await screen.findByText(/References changed/)).toBeInTheDocument();
    expect(changesIn(seen)).toHaveLength(1);
  });
});

describe('Delete a character', () => {
  it('requires an independent decision for an abandoned-only history even when all reference images are kept', async () => {
    const seen = recordRequests();
    server.use(
      http.get(HISTORY, () => HttpResponse.json(unanswered())),
      http.delete(PROFILE, () => HttpResponse.json({ deleted: 'bea', refsDeleted: 0 })),
    );
    show('/cast');
    await openDelete();
    const dialog = screen.getByRole('dialog');
    const refs = await within(dialog).findByRole('checkbox', { name: /Also delete/ });
    await waitFor(() => expect(refs).toBeEnabled());
    expect(dialog).toHaveTextContent(/1 recoverable request/i);
    expect(dialog).toHaveTextContent(/may have been billed/i);
    expect(dialog).toHaveTextContent(/Check again.*free/i);
    const abandon = within(dialog).getByRole('checkbox', { name: /lose access/i });
    expect(abandon).not.toBeChecked();
    await userEvent.click(refs);
    expect(confirm()).toBeDisabled();
    await userEvent.click(refs);
    await userEvent.click(abandon);
    expect(confirm()).toBeEnabled();
    await userEvent.click(abandon);
    expect(confirm()).toBeDisabled();
    await userEvent.click(confirm());
    expect(changesIn(seen)).toEqual([]);
    await userEvent.click(abandon);
    await userEvent.click(confirm());
    expect(await screen.findByText('Deleted Bea.')).toBeInTheDocument();
    expect(changesIn(seen)).toMatchObject([{
      method: 'DELETE', path: PROFILE, search: `?draftImages=0&historyVersion=${REV}&abandonRequests=1`,
    }]);
  });

  it('does not retry a lost answer or reuse approval across dialogs or a new history version', async () => {
    const seen = recordRequests();
    const mixed = (version = REV) => ({
      ...versioned(2, version), recoverable: 2,
      drafts: [
        { ...scratch, images: [...scratch.images, makeCastImage({ id: 'i003', status: 'abandoned' })] },
        ...unanswered().drafts,
      ],
    });
    server.use(http.get(HISTORY, () => HttpResponse.json(mixed())), http.delete(PROFILE, () => HttpResponse.error()));
    const { qc } = show('/cast');
    await openDelete();
    expect(await screen.findByText(/2 generated images/)).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toHaveTextContent(/2 recoverable requests/i);
    const choice = () => screen.getByRole('checkbox', { name: /lose access/i });
    await waitFor(() => expect(choice()).toBeEnabled());
    await userEvent.click(choice());
    await userEvent.click(confirm());
    expect(await screen.findByText(/close this dialog and review/i)).toBeInTheDocument();
    expect(confirm()).toBeDisabled();
    expect(changesIn(seen)).toMatchObject([{ method: 'DELETE', search: `?draftImages=2&historyVersion=${REV}&abandonRequests=2` }]);
    await userEvent.click(button('Cancel'));
    await openDelete();
    await waitFor(() => expect(choice()).toBeEnabled());
    expect(choice()).not.toBeChecked();
    expect(confirm()).toBeDisabled();
    await userEvent.click(choice());
    expect(confirm()).toBeEnabled();
    act(() => { qc.setQueryData(['cast-history', 'bea'], mixed(NEXT)); });
    await waitFor(() => expect(confirm()).toBeDisabled());
    expect(screen.getByRole('dialog')).toHaveTextContent(/changed/i);
    expect(changesIn(seen)).toHaveLength(1);
  });

  it('refuses to delete if history omits a request that still has a receipt', async () => {
    const seen = recordRequests();
    server.use(http.get(HISTORY, () => HttpResponse.json({ ...unanswered(), recoverable: undefined })));
    show('/cast');
    await openDelete();
    expect(await findButton('Try again')).toBeEnabled();
    expect(confirm()).toBeDisabled();
    expect(changesIn(seen)).toEqual([]);
  });

  it.each([
    ['a third reference', ['bea-01.png', 'bea-02.png', 'bea-03.png']],
    ['a same-count replacement', ['bea-01.png', 'bea-03.png']],
  ] as const)('rejects a roster GET that started before history discovered %s', async (_change, refs) => {
    const seen = recordRequests();
    const { qc } = show('/cast', 2);
    await findButton('Delete Bea');
    const snapshot = gate();
    const release = gate();
    server.use(
      http.get('/api/cast/characters', async () => {
        const older = roster(2);
        snapshot.open();
        await release.opened;
        return HttpResponse.json(older);
      }),
      http.get(HISTORY, () => HttpResponse.json({ ...archive(), refs })),
    );
    const pending = qc.refetchQueries({ queryKey: ['cast-characters'] });
    try {
      await snapshot.opened;
      await openDelete();
      await screen.findByText(/3 generated images/);
      expect(confirm()).toBeDisabled();
    } finally { release.open(); await pending; }
    await waitFor(() => expect(screen.getByRole('dialog')).not.toHaveTextContent(/Checking Studio history/));
    const choice = screen.getByRole('checkbox', { name: 'Also delete its ' + refs.length + ' reference images' });
    expect(choice).toBeDisabled();
    expect(confirm()).toBeDisabled();
    expect(screen.getByRole('dialog')).toHaveTextContent(/changed/i);
    await userEvent.click(confirm());
    expect(changesIn(seen)).toEqual([]);
  });

  it('requires a new decision when the roster was stale before opening, even for the same history size', async () => {
    const seen = recordRequests();
    show('/cast', 2);
    await findButton('Delete Bea');
    server.use(
      http.get('/api/cast/characters', () => HttpResponse.json(roster(3))),
      http.get(HISTORY, () => HttpResponse.json({ ...archive(), refs: example(3).refs.map((r) => r.file) })),
    );
    await openDelete();
    await screen.findByRole('checkbox', { name: 'Also delete its 3 reference images' });
    expect(screen.getByRole('dialog')).toHaveTextContent(/changed/i);
    expect(confirm()).toBeDisabled();
    await userEvent.click(button('Cancel'));
    await openDelete();
    await waitFor(() => expect(confirm()).toBeEnabled());
    expect(changesIn(seen)).toEqual([]);
  });

  it('keeps an interrupted roster refresh visible and never submits before a successful check', async () => {
    const seen = recordRequests();
    let online = false;
    show('/cast', 2);
    await findButton('Delete Bea');
    server.use(http.get('/api/cast/characters', () => online
      ? HttpResponse.json(roster(2))
      : HttpResponse.json({ error: 'Read failed', hint: 'Reconnect' }, { status: 503 })));
    await openDelete();
    const again = await within(screen.getByRole('dialog')).findByRole('button', { name: 'Try again' });
    expect(confirm()).toBeDisabled();
    online = true;
    await userEvent.click(again);
    await waitFor(() => expect(confirm()).toBeEnabled());
    expect(changesIn(seen)).toEqual([]);
  });

  it('blocks a partial history response, retries the read and confirms an actual zero', async () => {
    const seen = recordRequests();
    let complete = false;
    server.use(
      http.get(HISTORY, () => HttpResponse.json(complete ? versioned(0) : { unused: 0, version: REV })),
      http.delete(PROFILE, () => HttpResponse.json({ deleted: 'bea', refsDeleted: 0 })),
    );
    show('/cast');
    await openDelete();
    const again = await findButton('Try again');
    expect(confirm()).toBeDisabled();
    expect(changesIn(seen)).toEqual([]);
    complete = true;
    await userEvent.click(again);
    await waitFor(() => expect(confirm()).toBeEnabled());
    expect(screen.getByRole('dialog')).not.toHaveTextContent(/generated image/);
    await userEvent.click(confirm());
    await waitFor(() => expect(changesIn(seen)).toHaveLength(1));
    const query = new URLSearchParams(changesIn(seen)[0]!.search);
    expect(query.get('draftImages')).toBe('0');
    expect(query.get('historyVersion')).toBe(REV);
    expect(query.has('abandonRequests')).toBe(false);
  });

  it('waits for its scope and confirms nine actual generated pictures with version and count', async () => {
    const seen = recordRequests();
    const hold = gate();
    server.use(http.get(HISTORY, async () => { await hold.opened; return HttpResponse.json(versioned(9)); }),
      http.delete(PROFILE, () => HttpResponse.json({ deleted: 'bea', refsDeleted: 0 })));
    show('/cast');
    await openDelete();
    try { expect(confirm()).toBeDisabled(); } finally { hold.open(); }
    expect(await screen.findByText(/9 generated images/)).toBeInTheDocument();
    await waitFor(() => expect(confirm()).toBeEnabled());
    await userEvent.click(confirm());
    await waitFor(() => expect(changesIn(seen)).toHaveLength(1));
    const search = new URLSearchParams(changesIn(seen)[0]!.search);
    expect(search.get('draftImages')).toBe('9');
    expect(search.get('historyVersion')).toBe(REV);
    expect(search.has('deleteRefs')).toBe(false);
  });

  it('counts uploads separately and invalidates an open dialog on a different version at the same total', async () => {
    const seen = recordRequests();
    const { qc } = show('/cast');
    await openDelete();
    expect(await screen.findByText(/3 generated images/)).toHaveTextContent('1 upload');
    await waitFor(() => expect(confirm()).toBeEnabled());
    act(() => { qc.setQueryData(['cast-history', 'bea'], archive(NEXT)); });
    await waitFor(() => expect(confirm()).toBeDisabled());
    expect(screen.getByRole('dialog')).toHaveTextContent(/changed/i);
    await userEvent.click(confirm());
    expect(changesIn(seen)).toEqual([]);
  });

  it('refreshes a refused scope and requires reopening before deleting', async () => {
    const seen = recordRequests();
    let changed = false;
    server.use(http.get(HISTORY, () => HttpResponse.json(changed ? versioned(5, NEXT) : archive())),
      http.delete(PROFILE, () => {
        changed = true;
        return HttpResponse.json({ error: 'History changed', hint: 'Review again' }, { status: 409 });
      }));
    show('/cast');
    await openDelete();
    await screen.findByText(/3 generated images/);
    await waitFor(() => expect(confirm()).toBeEnabled());
    await userEvent.click(confirm());
    expect(await screen.findByText(/5 generated images/)).toBeInTheDocument();
    expect(confirm()).toBeDisabled();
    await userEvent.click(button('Cancel'));
    await openDelete();
    await waitFor(() => expect(confirm()).toBeEnabled());
    expect(changesIn(seen)).toHaveLength(1);
  });

  it('never queues a destructive confirmation offline, or permits dismissal or a second click while deleting', async () => {
    const seen = recordRequests();
    const hold = gate();
    server.use(http.delete(PROFILE, async () => { await hold.opened; return HttpResponse.json({ deleted: 'bea', refsDeleted: 0 }); }));
    show('/cast');
    await openDelete();
    await screen.findByText(/3 generated images/);
    act(() => onlineManager.setOnline(false));
    try {
      expect(confirm()).toBeDisabled();
      await userEvent.click(confirm());
      await userEvent.click(button('Cancel'));
    } finally { act(() => onlineManager.setOnline(true)); }
    await openDelete();
    await waitFor(() => expect(confirm()).toBeEnabled());
    expect(changesIn(seen)).toEqual([]);
    try {
      await userEvent.dblClick(confirm());
      await userEvent.keyboard('{Escape}');
      expect(button('Cancel')).toBeDisabled();
      expect(changesIn(seen)).toHaveLength(1);
    } finally { hold.open(); }
    expect(await screen.findByText('Deleted Bea.')).toBeInTheDocument();
  });
});

it('even after a seventh copy lands, an interrupted drawing session has a free way back to finish', async () => {
  const partial = { ...extension, status: 'committing', commit: { mode: 'append', slug: 'bea' } };
  server.use(http.get(HISTORY, () => HttpResponse.json({ ...archive(), drafts: [scratch, partial] })));
  show('/cast/bea', 7);
  const resume = await screen.findByRole('link', { name: 'Finish adding views' });
  expect(resume).toHaveAttribute('href', '/cast/bea/generate');
  expect(screen.getByLabelText('Upload reference images')).toBeDisabled();
  expect(screen.getAllByRole('button', { name: /Unlink/i })[0]).toBeDisabled();
  expect(button('Generate')).toBeDisabled();
  expect(button('Save')).toBeDisabled();
  expect(screen.getByRole('textbox', { name: 'Description' })).toHaveAttribute('readonly');
  await openHistory();
  for (const add of screen.getAllByRole('button', { name: /^Add to references/ })) expect(add).toBeDisabled();
  expect(screen.queryByText(/unlink one first/i)).toBeNull();
  await userEvent.click(resume);
  expect(await screen.findByText('More views of Bea')).toBeInTheDocument();
});

it('matches references in a configured relative or absolute media root by filename', async () => {
  const response = roster(2);
  const refs = response.characters[0]!.refs;
  refs[0]!.file = '../../../runs-demo/cast/elements/references/bea-01.png';
  refs[1]!.file = 'D:\\art\\references\\bea-02.png';
  show('/cast', 2, response);
  await openDelete();
  await waitFor(() => expect(confirm()).toBeEnabled());
});
