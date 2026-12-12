import { useState } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { HttpResponse, http, server } from '../../test/msw';
import { ModelSelect } from './ModelSelect';

// A controlled harness so onChange actually updates the value (and echoes it for assertions).
function Harness({ provider = 'claude', initial = '' }: { provider?: string; initial?: string }) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <ModelSelect provider={provider} value={value} onChange={setValue} />
      <span data-testid="val">{value}</span>
    </>
  );
}
function renderHarness(props?: { provider?: string; initial?: string }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={qc}><Harness {...props} /></QueryClientProvider>);
}
const modelsResponse = (extra: Record<string, unknown>) =>
  http.get('/api/setup/models', () => HttpResponse.json({ provider: 'claude', default: 'claude-opus-4-8', options: [], live: null, ...extra }));

describe('ModelSelect', () => {
  it('lists the provider default, curated options, and live models (deduped) in an optgroup', async () => {
    server.use(modelsResponse({
      options: [{ id: 'claude-sonnet-4-6', hint: 'cheaper, faster' }],
      live: [{ id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5' }, { id: 'claude-opus-4-8' }],
    }));
    renderHarness();
    await waitFor(() => expect(screen.getByRole('option', { name: /provider default — claude-opus-4-8/i })).toBeInTheDocument());
    expect(screen.getByRole('option', { name: /claude-sonnet-4-6 · cheaper, faster/i })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: /from your claude key/i })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Claude Haiku 4.5' })).toBeInTheDocument(); // live option uses its label
    // the default id must not appear as its own bare option (the sentinel already represents it)
    expect(screen.queryByRole('option', { name: 'claude-opus-4-8' })).not.toBeInTheDocument();
  });

  it('degrades to curated + Custom (no optgroup) when there is no key', async () => {
    server.use(modelsResponse({ options: [{ id: 'claude-sonnet-4-6' }], live: null, liveError: 'no-key' }));
    renderHarness();
    // wait for a data-dependent option (the always-present sentinel would resolve before the fetch)
    expect(await screen.findByRole('option', { name: /claude-sonnet-4-6/i })).toBeInTheDocument();
    expect(screen.queryByRole('group')).not.toBeInTheDocument(); // no live optgroup without a key
    expect(screen.getByRole('option', { name: /custom/i })).toBeInTheDocument();
    expect(screen.getByText(/add an api key to list all available models/i)).toBeInTheDocument();
  });

  it('Custom… reveals a monospace field and emits the typed id', async () => {
    server.use(modelsResponse({ options: [], live: null, liveError: 'no-key' }));
    renderHarness();
    await waitFor(() => screen.getByRole('option', { name: /custom/i }));
    await userEvent.selectOptions(screen.getByLabelText('Model'), '__custom__');
    await userEvent.type(await screen.findByPlaceholderText(/blank uses the provider default/i), 'my-model');
    expect(screen.getByTestId('val')).toHaveTextContent('my-model');
  });

  // A curated pick is a pin: the caption states what the hint says and that a future catalog refresh
  // will not move it — never a comparison ("Most capable than the default.") that reads as nonsense.
  it('captions a saved curated pick with its hint and the pin warning', async () => {
    server.use(modelsResponse({ default: 'claude-opus-5-5', options: [{ id: 'claude-sonnet-5-5', hint: 'faster, half the price' }], live: null }));
    renderHarness({ initial: 'claude-sonnet-5-5' });
    expect(await screen.findByText("Faster, half the price. Pinned — won't follow future default changes.")).toBeInTheDocument();
    expect(screen.queryByText(/than the default/i)).not.toBeInTheDocument();
  });

  it('selecting a curated option switches the caption to its hint + the pin warning', async () => {
    server.use(modelsResponse({ default: 'claude-opus-5-5', options: [{ id: 'claude-fable-5-2', hint: 'most capable' }], live: null }));
    renderHarness();
    await screen.findByRole('option', { name: /claude-fable-5-2 · most capable/i });
    expect(screen.getByText(/not pinned/i)).toBeInTheDocument(); // the default sentinel is the unpinned state
    await userEvent.selectOptions(screen.getByLabelText('Model'), 'claude-fable-5-2');
    expect(screen.getByTestId('val')).toHaveTextContent('claude-fable-5-2');
    expect(screen.getByText("Most capable. Pinned — won't follow future default changes.")).toBeInTheDocument();
    expect(screen.queryByText(/than the default/i)).not.toBeInTheDocument();
  });

  // A saved id equal to the default is a pin (it will not follow a later default change). The catalog
  // does not list the default as an option, so without its own option the select would fall back to
  // "Provider default" (with a live list) or open Custom (without one) — hiding the pin either way.
  it.each([
    ['with a live list', { live: [{ id: 'claude-opus-5-5' }, { id: 'claude-haiku-5-5' }] }],
    ['without a live list', { live: null, liveError: 'no-key' }],
  ])('shows a saved value equal to the default as a pinned option (%s)', async (_label, extra) => {
    server.use(modelsResponse({ default: 'claude-opus-5-5', options: [{ id: 'claude-sonnet-5-5', hint: 'faster, half the price' }], ...extra }));
    renderHarness({ initial: 'claude-opus-5-5' });
    expect(await screen.findByRole('option', { name: 'claude-opus-5-5 · current default, pinned' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: /model/i })).toHaveValue('claude-opus-5-5'); // not Custom, not the sentinel
    expect(screen.getByText("Claude's current default, saved by id. Pinned — won't follow future default changes.")).toBeInTheDocument();
    expect(screen.queryByText(/not pinned/i)).not.toBeInTheDocument();
    expect(screen.getByTestId('val')).toHaveTextContent('claude-opus-5-5');
  });

  it('a pinned default is listed once, even when the live list also returns that id', async () => {
    server.use(modelsResponse({ default: 'claude-opus-5-5', options: [{ id: 'claude-sonnet-5-5' }], live: [{ id: 'claude-opus-5-5' }, { id: 'claude-haiku-5-5' }] }));
    renderHarness({ initial: 'claude-opus-5-5' });
    await screen.findByRole('option', { name: 'claude-opus-5-5 · current default, pinned' });
    const same = screen.getAllByRole('option').filter((o) => (o as HTMLOptionElement).value === 'claude-opus-5-5');
    expect(same).toHaveLength(1);
  });

  it('un-pinning: Provider default from a pinned default emits "" and drops the pinned option', async () => {
    server.use(modelsResponse({ default: 'claude-opus-5-5', options: [{ id: 'claude-sonnet-5-5' }], live: null, liveError: 'no-key' }));
    renderHarness({ initial: 'claude-opus-5-5' });
    await screen.findByRole('option', { name: 'claude-opus-5-5 · current default, pinned' });
    await userEvent.selectOptions(screen.getByLabelText('Model'), '');
    expect(screen.getByTestId('val')).toHaveTextContent(/^$/);
    expect(screen.getByText(/not pinned/i)).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /current default, pinned/i })).not.toBeInTheDocument();
  });

  it('a curated pick without a hint gets no caption sentence (never "undefined" or a comparison)', async () => {
    server.use(modelsResponse({ default: 'claude-opus-5-5', options: [{ id: 'claude-sonnet-5-5' }], live: null }));
    renderHarness({ initial: 'claude-sonnet-5-5' });
    await screen.findByRole('option', { name: 'claude-sonnet-5-5' });
    expect(screen.getByRole('combobox', { name: /model/i })).toHaveValue('claude-sonnet-5-5');
    expect(screen.queryByText(/undefined|than the default|not pinned/i)).not.toBeInTheDocument();
  });

  it('Copilot (blank default): a saved dotted id is a curated pin, with the pin caption', async () => {
    server.use(modelsResponse({ provider: 'copilot', default: '', options: [{ id: 'claude-sonnet-5.5', hint: 'via Copilot' }], live: null, liveError: 'cli-only' }));
    renderHarness({ provider: 'copilot', initial: 'claude-sonnet-5.5' });
    expect(await screen.findByText("Via Copilot. Pinned — won't follow future default changes.")).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Provider default' })).toBeInTheDocument(); // no "— <id>" for a blank default
    expect(screen.queryByRole('option', { name: /current default, pinned/i })).not.toBeInTheDocument();
  });

  it('no pinned-default option while the picker is on Provider default', async () => {
    server.use(modelsResponse({ default: 'claude-opus-5-5', options: [{ id: 'claude-sonnet-5-5' }], live: [{ id: 'claude-opus-5-5' }] }));
    renderHarness();
    await screen.findByRole('option', { name: /claude-sonnet-5-5/i });
    expect(screen.queryByRole('option', { name: /current default, pinned/i })).not.toBeInTheDocument();
  });

  it('opens in Custom mode, prefilled, for a saved value not in the catalog', async () => {
    server.use(modelsResponse({ options: [{ id: 'claude-sonnet-4-6' }], live: null, liveError: 'no-key' }));
    renderHarness({ initial: 'some-exotic-model' });
    expect(await screen.findByDisplayValue('some-exotic-model')).toBeInTheDocument();
  });
});
