// The pure half of the per-draft stream (GET /api/cast/drafts/:id/events), as run-events.test.ts is
// for runs. Nothing an event says is load-bearing beyond "this draft moved": the UI refetches, so the
// only thing to get right here is WHICH cached views went stale.
//
// SPEC (A3-1):
//   · parseDraftEvent: a known event comes back typed; malformed JSON, a non-object, an unknown type
//     or a snapshot with no draft in it is null (a newer server's event must never throw inside an SSE
//     handler, and a snapshot replaces the page's draft)
//   · invalidationsFor: snapshot → ['cast-draft-profile', id] alone (it seeds the draft itself, and does not
//     hold the text) · batch/image → ['cast-draft', id] · draft → also ['cast-drafts'] (the Cast page list
//     moved too) and ['cast-draft-profile', id] (a text saved by hand in another tab is announced as a
//     change of the draft) · profile → also ['cast-draft-profile', id]
import { describe, expect, it } from 'vitest';
import type { CastDraftEvent } from '../../../shared/api-types';
import { CAST_DRAFT_ID as D, makeCastDraft } from '../test/fixtures';
import { invalidationsFor, parseDraftEvent } from './draft-events';

const EVENTS: CastDraftEvent[] = [
  { type: 'snapshot', draft: makeCastDraft() },
  { type: 'draft', draftId: D, status: 'open', active: 1, updatedAt: '2026-12-12T10:01:00.000Z' },
  { type: 'batch', draftId: D, batchId: 'b001', state: 'running' },
  { type: 'image', draftId: D, batchId: 'b001', imageId: 'i001', state: 'done' },
  { type: 'profile', draftId: D, state: 'ready' },
];
const keysOf = (event: CastDraftEvent) => invalidationsFor(event, D).map((k) => JSON.stringify(k));

describe('parseDraftEvent', () => {
  it('reads every event the server sends', () => {
    for (const event of EVENTS) expect(parseDraftEvent(JSON.stringify(event))).toEqual(event);
  });

  it('is null for anything it cannot read — never a throw inside the stream handler', () => {
    for (const bad of ['', 'not json', '42', 'null', '[]', '{}', '{"type":"shiny-new-event"}', '{"type":"constructor"}', '{"type":"snapshot"}']) {
      expect(parseDraftEvent(bad), bad).toBeNull();
    }
  });
});

describe('invalidationsFor', () => {
  it('a snapshot is fresh data for the draft — but the profile text is not in it, and may have changed while the stream was down', () => {
    expect(invalidationsFor(EVENTS[0], D)).toEqual([['cast-draft-profile', D]]);
  });

  it('any other event makes the draft itself stale', () => {
    for (const event of EVENTS.slice(1)) expect(keysOf(event), event.type).toContain(JSON.stringify(['cast-draft', D]));
  });

  it('a draft event also moves the Cast page list; that and a profile event move the profile text, an image does not', () => {
    expect(keysOf(EVENTS[1])).toContain(JSON.stringify(['cast-drafts']));
    const text = JSON.stringify(['cast-draft-profile', D]);
    expect(EVENTS.filter((event) => keysOf(event).includes(text)).map((event) => event.type)).toEqual(['snapshot', 'draft', 'profile']);
  });
});
