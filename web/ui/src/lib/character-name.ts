// What a character may be called, for every field that asks: the Character page's form and the creator's
// steps. The server checks again — these are the words a person reads before anything is sent.
import type { CharacterView } from '../../../shared/api-types';
import { SAFE_NAME } from './cast-limits';

export const NAME_HINT = 'Start with a letter or number; then letters, numbers, spaces, dots, underscores or dashes (max 64).';
export const DUPLICATE_HINT = 'A character with this name already exists.';
const RESERVED_HINT = '“new” is reserved — try another name.'; // /cast/new is the creator's address

/** The name as file names and addresses spell it. */
export const slugOf = (name: string) => name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/** Why no character can ever have this name, or null. An empty name is not a wrong one (yet), and a
 *  name that is merely taken is for the caller, who knows the cast. */
export function nameProblem(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return null;
  if (!SAFE_NAME.test(trimmed)) return NAME_HINT;
  return slugOf(trimmed) === 'new' ? RESERVED_HINT : null;
}

/** Is there a character under this name already? By its file names, too: a save of "bea." would land on Bea's. */
export function isTaken(name: string, cast: readonly Pick<CharacterView, 'name' | 'slug'>[]): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  return cast.some((c) => c.name.toLowerCase() === trimmed.toLowerCase() || c.slug === slugOf(trimmed));
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** What is wrong with the name a profile goes by, or null. Its first "# " heading is the name the Cast page
 *  shows (displayName in web/server/routes/cast.js), and a save keeps the text as it is: renaming the
 *  character renames nothing in there. */
export function profileNameNote(text: string, name: string): string | null {
  const now = name.trim();
  if (!now || !text.trim()) return null;
  const old = /^#\s+(.+)$/m.exec(text)?.[1]?.trim();
  if (!old) return `Start it with “# ${now}” — its first heading is the name the Cast page shows.`;
  if (old === now) return null;
  const places = text.match(new RegExp(`(?<![\\p{L}\\p{N}])${escaped(old)}(?![\\p{L}\\p{N}])`, 'gu'))?.length ?? 1;
  return `The profile still says “${old}” in ${places} place${places === 1 ? '' : 's'}.`;
}
