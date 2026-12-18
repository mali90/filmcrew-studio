// What every step of the creator is given by the page that holds it (pages/CastCreator.tsx). It stands here,
// beside the steps, so that they need nothing from the page.
import type { RefObject } from 'react';
import type { CastDraft } from '../../../../../shared/api-types';
import type { CreatorBrief } from './creator-storage';
import type { CreatorStep } from './creator-steps';
import type { FirstBatch } from './first-batch';
import type { CastOrderNotice } from './useCastOrder';
import type { CharacterSave } from './useCharacterSave';
import type { DraftAutosave, NameIssue } from './useDraftAutosave';
import type { LookChoice } from './useLookChoice';
import type { ProfileDraft } from './useProfileDraft';
import type { ProfileText } from './useProfileText';
import type { ViewSet } from './useViewSet';

export interface ProfileWork { text: ProfileText; draft: ProfileDraft }

/** What a step is given. `draft` is null on /cast/new, where only the brief exists. */
export interface StepProps {
  draft: CastDraft | null;
  /** What is on screen: on a draft, the person's latest words, saved or not. */
  brief: CreatorBrief;
  /** Keep what the person has just written or picked — in this browser, or on the draft. */
  onBrief: (brief: CreatorBrief) => void;
  /** To another step: its heading takes the focus — or, going to Describe to reword it, the description. A locked
   *  step does not open, so a button that leads to one is off while it is, and says why. */
  go: (step: CreatorStep, focus?: 'description') => void;
  /** Why each step is locked, in words; null for one that opens. */
  locks: Record<CreatorStep, string | null>;
  /** Where Describe puts "Who are they?", for that. */
  descriptionRef: RefObject<HTMLTextAreaElement>;
  /** How far a draft's words are saved; null on /cast/new. */
  autosave: DraftAutosave | null;
  /** Why they cannot be called something, in words. */
  nameIssue: NameIssue;
  /** The click that creates the draft (used on /cast/new only). */
  first: FirstBatch;
  /** What that purchase had to say when it bought nothing (surely), on the draft it created. */
  landing: CastOrderNotice | null;
  /** The look being weighed; null on /cast/new, which has none. */
  look: LookChoice | null;
  /** Choosing an existing reference only changes the source of future drawings. */
  source?: { choose: (imageId: string) => void; saving: boolean };
  /** The set of views, and everything that changes it; null on /cast/new. */
  set: ViewSet | null;
  /** The profile's text, and the LLM's part in it; null on /cast/new. */
  profile: ProfileWork | null;
  /** The save of the character; null on /cast/new. */
  save: CharacterSave | null;
  /** The time (ISO) this browser did not have the draft open, just before now; null on a first visit. */
  away: { since: string; until: string } | null;
  /** /cast/new only: forget the brief. */
  onStartOver?: () => void;
  /** A local preview can change the summary without editing the draft. */
  onPreviewStyle?: (label?: string) => void;
  /** The uploaded picture and any first order travel to the step together. */
  afterUpload?: (imageId: string, step: 'look' | 'views', notice: CastOrderNotice | null) => void;
}
