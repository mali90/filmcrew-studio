// Where a queue row or a header pill may send the person. Three kinds of job share the global queue,
// and only one of them is a run: a cast creator job (`cast:<draftId>/<job>`) belongs to a draft page,
// a voice mint has no page at all — and neither may ever become /runs/cast:….
//
// SPEC (A3-1):
//   · a run id → {kind:'run', href:'/runs/<id>'}
//   · cast:<draftId>/<job> → {kind:'draft', href:'/cast/drafts/<draftId>'}, the id checked against the
//     draft-id shape: anything else gets no link (null), never a guessed path
//   · voice-<key> → {kind:'voice', href:null}
//   · KIND_LABEL names every ActionKind (the shared table QueueStrip and Shell use); an unknown kind
//     from a newer server is 'Working', never a crash
import { describe, expect, it } from 'vitest';
import type { ActionKind } from '../../../shared/api-types';
import { BATCH_QUEUE_KINDS } from '../../../server/lib/cast-service.js';
import { KIND_LABEL, castJobCodes, jobTarget, kindLabel } from './job-target';

const DRAFT = '20261212-100000-abcd';
// Exhaustive on purpose: a new ActionKind without a label here fails the type-check.
const EVERY_KIND = {
  plan: 1, revise: 1, render: 1, probe: 1, 'render-job': 1, assemble: 1, upscale: 1, 'mint-voice': 1,
  'cast-looks': 1, 'cast-views': 1, 'cast-edit': 1, 'cast-retrieve': 1, 'cast-profile': 1,
} satisfies Record<ActionKind, 1>;

describe('jobTarget', () => {
  it('a run opens its run page', () => {
    expect(jobTarget('web-20260704100000-ab12')).toMatchObject({ kind: 'run', href: '/runs/web-20260704100000-ab12' });
  });

  it('a cast creator job opens its draft — the image batches and the profile draft alike', () => {
    expect(jobTarget(`cast:${DRAFT}/b001`)).toMatchObject({ kind: 'draft', href: `/cast/drafts/${DRAFT}` });
    expect(jobTarget(`cast:${DRAFT}/p1`)).toMatchObject({ kind: 'draft', href: `/cast/drafts/${DRAFT}`, draftId: DRAFT });
  });

  it('a malformed cast id gets no link — never a path built from it', () => {
    for (const bad of ['cast:', 'cast:../../etc/b001', 'cast:bogus/b001', 'cast:20261212-100000-ABCD/b001', 'cast:%2e%2e/b001']) {
      const t = jobTarget(bad);
      expect(t.kind, bad).toBe('draft');
      expect(t.href, bad).toBeNull();
      expect(t.draftId, bad).toBeUndefined();
      expect(t.label.length, bad).toBeGreaterThan(0);
    }
  });

  it('a voice mint has no page', () => {
    expect(jobTarget('voice-keeper')).toMatchObject({ kind: 'voice', href: null });
  });
});

describe('kindLabel', () => {
  it('every kind this build knows has its own words', () => {
    for (const kind of Object.keys(EVERY_KIND) as ActionKind[]) {
      expect(KIND_LABEL[kind], kind).toBeTruthy();
      expect(kindLabel(kind), kind).toBe(KIND_LABEL[kind]);
    }
    expect(kindLabel('cast-looks')).toBe('Generating looks');
    expect(kindLabel('cast-views')).toBe('Generating views');
    expect(kindLabel('cast-profile')).toBe('Drafting a profile');
  });

  it('every kind the server queues a cast batch under is one this build has words for', () => {
    for (const [batch, kind] of Object.entries(BATCH_QUEUE_KINDS as Record<string, string>)) expect(KIND_LABEL, batch).toHaveProperty(kind);
  });

  it('a kind from a newer server still renders', () => {
    expect(kindLabel('cast-upscale')).toBe('Working');
    expect(kindLabel('constructor')).toBe('Working');
  });
});

it('gives only valid cast jobs a compact ID, expanding collisions across the queue', () => {
  const first = `cast:${DRAFT}/b001`;
  const second = 'cast:20261212-110000-abcd/b001';
  const profile = `cast:${DRAFT}/p1`;
  const codes = castJobCodes([first, second, profile, 'cast:bad/b001', 'voice-keeper:unique', 'web-queued-1']);
  expect([...codes]).toEqual([
    [first, `${DRAFT}/b001`],
    [second, '20261212-110000-abcd/b001'],
    [profile, 'abcd/p1'],
  ]);
});
