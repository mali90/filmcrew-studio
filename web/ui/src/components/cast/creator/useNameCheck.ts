// What is wrong with a name, as far as this page can tell before anything is sent: the name rule, and who is
// in the cast already. The second needs the cast, which only the steps that settle the name ask for.
import { useQuery } from '@tanstack/react-query';
import { api } from '../../../api/client';
import { DUPLICATE_HINT, isTaken, nameProblem } from '../../../lib/character-name';
import type { NameIssue } from './useDraftAutosave';

export function useNameCheck(enabled: boolean): NameIssue {
  const cast = useQuery({ queryKey: ['cast-characters'], queryFn: api.characters, enabled });
  const characters = cast.data?.characters ?? [];
  return (name) => nameProblem(name) ?? (isTaken(name, characters) ? DUPLICATE_HINT : null);
}
