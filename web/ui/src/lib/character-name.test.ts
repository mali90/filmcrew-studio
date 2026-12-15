// What a character may be called — one rule for the Character page's form and the creator's steps. The
// rule itself (SAFE_NAME) is pinned to the engine's by cast-limits.test.ts.
import { describe, expect, it } from 'vitest';
import { isTaken, NAME_HINT, nameProblem, profileNameNote, slugOf } from './character-name';

describe('nameProblem', () => {
  it('lets a name that can be saved through, and an empty one: it may still be given later', () => {
    for (const ok of ['', '   ', 'Bea', ' Bea ', 'Newt', 'Dr. No-Name_2', '7 of 9']) expect(nameProblem(ok), ok).toBeNull();
  });

  it('refuses what the engine refuses, and the address of the creator itself', () => {
    for (const bad of ['.hidden', 'a/b', 'Béa', 'x'.repeat(65)]) expect(nameProblem(bad), bad).toBe(NAME_HINT);
    for (const taken of ['new', 'New', ' NEW ', 'new.']) expect(nameProblem(taken), taken).toBe('“new” is reserved — try another name.');
  });

  it('slugs as file names do', () => {
    expect(slugOf(' Dr. No ')).toBe('dr-no');
  });
});

describe('isTaken', () => {
  const cast = [{ slug: 'old-keeper', name: 'The Keeper' }];
  it('goes by the name shown and by the files it would share', () => {
    for (const taken of ['the keeper', ' The Keeper ', 'Old Keeper', 'old_keeper.']) expect(isTaken(taken, cast), taken).toBe(true);
    for (const ok of ['', '  ', 'Keeper', 'Old Keeper 2']) expect(isTaken(ok, cast), ok).toBe(false);
  });
});

describe('profileNameNote', () => {
  const text = '# Bo\n\nBo hums. Nobody stops Bo, and Bobby is not Bo\'s brother.\n\n## World & style\n';
  it('counts the old name as a word of its own', () => {
    expect(profileNameNote(text, 'Bea')).toBe('The profile still says “Bo” in 4 places.');
    expect(profileNameNote('# Dr. No (old)\n\nhums', 'Bea')).toBe('The profile still says “Dr. No (old)” in 1 place.');
  });

  it('has nothing to say while the names agree, or there is nothing to compare', () => {
    for (const [t, name] of [[text, ' Bo '], ['', 'Bea'], ['  \n', 'Bea'], [text, '']] as const) expect(profileNameNote(t, name)).toBeNull();
  });

  it('a text without a name would be shown under its file name', () => {
    expect(profileNameNote('She hums.\n\n## World & style', 'Bea')).toBe('Start it with “# Bea” — its first heading is the name the Cast page shows.');
  });
});
