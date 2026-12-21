// The few engine and server limits the creator states BEFORE a request: a character count, the name
// rule, the image cap. They are restated here only because the modules that own them import node
// builtins and cannot enter the bundle (the style, view and model tables can: web/shared/). Each one
// is pinned to its source by cast-limits.test.ts — a drifted copy would let the page accept what the
// server refuses, or refuse what it accepts. The server's own check is the one that counts.

// src/lib/cast-draft.js
/** The most reference images one character can hold: a render cannot use more. */
export const MAX_REFS = 7;
/** A character's name (it becomes file names). */
export const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
/** A draft's id: the only thing a /cast/drafts/<id> link may be built from. */
export const DRAFT_ID_RE = /^\d{8}-\d{6}-[0-9a-f]{4}$/;
/** Characters per text field, and images per batch (`looks`, `more`). */
export const LIMITS = Object.freeze({ description: 2000, look: 1000, instruction: 500, viewText: 200, looks: 8, more: 4 });

// web/server/lib/cast-service.js
/** The longest profile an edit may save. */
export const PROFILE_EDIT_MAX = 6000;
/** The double-submit key of one paid click (lib/client-token.ts makes them). */
export const CLIENT_TOKEN_RE = /^[A-Za-z0-9_-]{8,64}$/;

// src/lib/cast-commit.js
/** The longest profile a save to the cast writes, its last line break included: the rest is cut off. */
export const PROFILE_SAVE_MAX = 4000;
