// Parity for web/ui/src/lib/cast-limits.ts: the few engine and server limits the creator states
// before a request (a character count, a name rule, the 7-image cap) are restated in the bundle only
// because their module imports node builtins (src/lib/cast-draft.js). A drifted copy would let the
// page accept what the server refuses — or refuse what it accepts — so each one is pinned here to the
// module that enforces it.
//
// SPEC (A3-1): MAX_REFS, SAFE_NAME, DRAFT_ID_RE, LIMITS {description, look, instruction, viewText,
// looks, more}, PROFILE_EDIT_MAX, PROFILE_SAVE_MAX and CLIENT_TOKEN_RE equal the engine's and the cast service's.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DRAFT_ID_RE as ENGINE_DRAFT_ID_RE, LIMITS as ENGINE_LIMITS, MAX_REFS as ENGINE_MAX_REFS, SAFE_NAME as ENGINE_SAFE_NAME,
} from '../../../../src/lib/cast-draft.js';
import { MAX_PROFILE_CHARS } from '../../../../src/lib/cast-commit.js';
import { CLIENT_TOKEN_RE as SERVER_TOKEN_RE } from '../../../server/lib/cast-service.js';
import { CLIENT_TOKEN_RE, DRAFT_ID_RE, LIMITS, MAX_REFS, PROFILE_EDIT_MAX, PROFILE_SAVE_MAX, SAFE_NAME } from './cast-limits';

// (path.resolve, not `new URL(…, import.meta.url)`: vite rewrites that form into an asset URL)
const SERVICE_SRC = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../server/lib/cast-service.js'), 'utf8');

describe('cast-limits — the server\'s limits, not our own', () => {
  it('the 7-image cap and the name rule are the engine\'s', () => {
    expect(MAX_REFS).toBe(ENGINE_MAX_REFS);
    expect(SAFE_NAME.source).toBe((ENGINE_SAFE_NAME as RegExp).source);
    expect(SAFE_NAME.flags).toBe((ENGINE_SAFE_NAME as RegExp).flags);
    for (const ok of ['Bea', 'Old Keeper', 'r2.d2']) expect(SAFE_NAME.test(ok), ok).toBe(true);
    for (const bad of ['', ' Bea', '.hidden', 'a/b', 'x'.repeat(65)]) expect(SAFE_NAME.test(bad), bad).toBe(false);
  });

  it('every text and count limit is the engine\'s', () => {
    const limits = ENGINE_LIMITS as Record<string, number>;
    for (const key of ['description', 'look', 'instruction', 'viewText', 'looks', 'more'] as const) {
      expect(LIMITS[key], key).toBe(limits[key]);
      expect(Number.isInteger(LIMITS[key]), key).toBe(true);
    }
  });

  it('the profile edit limit is the server\'s (PROFILE_EDIT_MAX is not exported: read from its source)', () => {
    const declared = /const PROFILE_EDIT_MAX = (\d+);/.exec(SERVICE_SRC);
    expect(declared, 'web/server/lib/cast-service.js declares PROFILE_EDIT_MAX').not.toBeNull();
    expect(PROFILE_EDIT_MAX).toBe(Number(declared![1]));
  });

  it('the profile a save keeps is the engine\'s', () => {
    expect(PROFILE_SAVE_MAX).toBe(MAX_PROFILE_CHARS);
  });

  it('a draft link is built only from the engine\'s draft-id shape', () => {
    expect(DRAFT_ID_RE.source).toBe((ENGINE_DRAFT_ID_RE as RegExp).source);
    expect(DRAFT_ID_RE.flags).toBe((ENGINE_DRAFT_ID_RE as RegExp).flags);
  });

  it('a client token is judged by the server\'s own shape', () => {
    expect(CLIENT_TOKEN_RE.source).toBe((SERVER_TOKEN_RE as RegExp).source);
    expect(CLIENT_TOKEN_RE.test('tok-12345678')).toBe(true);
    expect(CLIENT_TOKEN_RE.test('short')).toBe(false);
  });
});
