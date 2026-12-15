// One token per paid click is the double-submit key: the server answers a repeated token with the
// order it already placed (200 duplicate), so two clicks must never share one, and a retry of the
// same click must reuse it (useCastOrder.test.tsx covers the reuse).
//
// SPEC (A3-1): newClientToken() returns 32 url-safe characters the server accepts (CLIENT_TOKEN_RE),
// different on every call.
import { describe, expect, it } from 'vitest';
import { CLIENT_TOKEN_RE as SERVER_TOKEN_RE } from '../../../server/lib/cast-service.js';
import { newClientToken } from './client-token';

describe('newClientToken', () => {
  it('is 32 url-safe characters the server accepts', () => {
    const token = newClientToken();
    expect(token).toHaveLength(32);
    expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect((SERVER_TOKEN_RE as RegExp).test(token)).toBe(true);
  });

  it('never repeats: 100 clicks, 100 tokens', () => {
    expect(new Set(Array.from({ length: 100 }, () => newClientToken())).size).toBe(100);
  });
});
