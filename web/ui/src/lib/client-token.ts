/**
 * The double-submit key of one click that spends: 128 random bits as 32 url-safe characters, the shape
 * the server accepts (CLIENT_TOKEN_RE). Make it AT the click, never on render, and send the same one
 * again if that click's request has to be repeated: the server answers a token it has seen with the
 * order it already placed, so a repeat cannot buy twice — and a token shared by two clicks would
 * quietly drop the second.
 */
export function newClientToken(): string {
  // getRandomValues, not randomUUID: the latter exists only in a secure context.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
