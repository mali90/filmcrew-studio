// Validating an LLM API key is a real, billed request (a short probe — thinking counts against its
// ceiling), so the wizard says so BEFORE the click, with the ceiling read from the planner catalog
// rather than restated here. The note stays beside the check's result: Validate can be clicked
// again, and the next check is billed like the first.
import { useReducer } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { server, http, HttpResponse } from '../../test/msw';
import { ToastProvider } from '../ui/Toast';
import { StepLlm } from './StepLlm';
import { initialWizardState, wizardReducer, type WizardState } from './wizard';
import { llmKeyCheckNote, probeMaxTokensFor } from '../../../../shared/planner-models';
import { MODELS } from '../../../../../src/lib/models.js';

function Harness({ over }: { over: Partial<WizardState> }) {
  const [state, dispatch] = useReducer(wizardReducer, { ...initialWizardState, ...over });
  return <StepLlm state={state} dispatch={dispatch} />;
}
function renderStep(over: Partial<WizardState> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  server.use(http.get('/api/setup/models', () => HttpResponse.json({ provider: 'claude', default: 'claude-opus-5-5', options: [], live: null, liveError: 'no-key' })));
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <Harness over={over} />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('StepLlm — what validating a key costs', () => {
  it('the facade reads the probe ceiling from the catalog (no number of its own)', () => {
    const catalog = MODELS as Record<string, { probeMaxTokens?: number }>;
    for (const provider of ['claude', 'openai', 'gemini']) expect(probeMaxTokensFor(provider)).toBe(catalog[provider].probeMaxTokens);
    expect(probeMaxTokensFor('copilot')).toBeNull();
    expect(probeMaxTokensFor('__proto__')).toBeNull();
    expect(llmKeyCheckNote('Claude', 'claude')).toBe('Validate sends one short request to Claude (up to 1,024 output tokens), billed at its rates.');
    expect(llmKeyCheckNote('Copilot', 'copilot')).toBe('Validate sends one short request to Copilot, billed at its rates.');
  });

  it('says it before the click, and keeps saying it beside the result', async () => {
    server.use(http.post('/api/setup/validate-llm', () => HttpResponse.json({ ok: true })));
    renderStep({ provider: 'claude', transport: 'api', llmKey: 'sk-test' });
    const note = /Validate sends one short request to Claude \(up to 1,024 output tokens\), billed at its rates\./;
    expect(screen.getByText(note)).toBeInTheDocument();
    expect(screen.getByText(note).textContent).not.toMatch(/free/i);
    // …and is the button's accessible description: a screen-reader user tabbing to Validate hears the cost
    expect(screen.getByRole('button', { name: 'Validate' })).toHaveAccessibleDescription(note);
    await userEvent.click(screen.getByRole('button', { name: 'Validate' }));
    await waitFor(() => expect(screen.getByText(/Key valid/)).toBeInTheDocument());
    expect(screen.getByText(note)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Validate' })).toBeEnabled();
  });

  it('a failed check keeps the note too — trying again is another billed request', async () => {
    server.use(http.post('/api/setup/validate-llm', () => HttpResponse.json({ ok: false, reason: 'claude did not answer the setup check within 60 s' })));
    renderStep({ provider: 'claude', transport: 'api', llmKey: 'sk-test' });
    await userEvent.click(screen.getByRole('button', { name: 'Validate' }));
    await waitFor(() => expect(screen.getByText(/did not answer the setup check/)).toBeInTheDocument());
    expect(screen.getByText(/Validate sends one short request to Claude/)).toBeInTheDocument();
  });
});
