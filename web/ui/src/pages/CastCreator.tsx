// The AI cast creator — /cast/new (a brief nobody has paid for yet, kept in this browser) and
// /cast/drafts/:id (a saved draft). One frame around five steps, Describe → Look → Views → Profile →
// Save (ux-spec §3): the stepper above, the character so far at the side, the step's own body in the
// middle. The frame itself never buys anything, and deletes nothing without asking first. What outlives
// a step is held here: the words not saved yet, and the purchase that creates the draft.
import { useCallback, useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, UserX } from 'lucide-react';
import type { CastDraft, CastImageModelsResponse } from '../../../shared/api-types';
import { api, ApiClientError } from '../api/client';
import { useDraftEvents } from '../api/useDraftEvents';
import { CharacterRail, ForwardButton, RailFooter, UNNAMED, type ForwardAction } from '../components/cast/creator/CharacterRail';
import { TEXT_LINK } from '../components/cast/creator/common';
import { CreatorStepper } from '../components/cast/creator/CreatorStepper';
import { clearBrief, forgetDraft, readBrief, readLastDraft, readStep, readVisit, writeBrief, writeLastDraft, writeStep, writeVisit, type CreatorBrief } from '../components/cast/creator/creator-storage';
import { isPendingBatch, isProfilePending, isUnfinished, resumeStep, stepLocks, stepperSteps, stuckReport, type CreatorStep } from '../components/cast/creator/creator-steps';
import { DescribeStep } from '../components/cast/creator/DescribeStep';
import { DiscardDraftDialog } from '../components/cast/creator/DiscardDraftDialog';
import { useFirstBatch, type FirstBatch } from '../components/cast/creator/first-batch';
import { isRefusal } from '../components/cast/creator/orders';
import { LiveAnnouncer } from '../components/cast/creator/LiveAnnouncer';
import { LookStep } from '../components/cast/creator/LookStep';
import { ProfileStep } from '../components/cast/creator/ProfileStep';
import { RailSummary } from '../components/cast/creator/RailSummary';
import { SaveStep } from '../components/cast/creator/SaveStep';
import type { StepProps } from '../components/cast/creator/step-props';
import type { CastOrderNotice } from '../components/cast/creator/useCastOrder';
import { saveBlockers, useCharacterSave } from '../components/cast/creator/useCharacterSave';
import { useDraftAutosave, type NameIssue } from '../components/cast/creator/useDraftAutosave';
import { useLookChoice } from '../components/cast/creator/useLookChoice';
import { useNameCheck } from '../components/cast/creator/useNameCheck';
import { useProfileDraft, type ProfileProblem } from '../components/cast/creator/useProfileDraft';
import { useProfileText } from '../components/cast/creator/useProfileText';
import { useSelectionWriter } from '../components/cast/creator/useSelectionWriter';
import { useViewSet } from '../components/cast/creator/useViewSet';
import { ViewsStep } from '../components/cast/creator/ViewsStep';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { Spinner } from '../components/ui/Spinner';
import { modelNames } from '../lib/cast-tiles';

const HEADINGS: Record<CreatorStep, string> = {
  describe: 'Describe them', look: 'Pick a look', views: 'Reference views', profile: 'Profile', save: 'Save to your cast',
};

/** What stands under each step's heading. */
const STEP_BODY: Record<CreatorStep, ComponentType<StepProps>> = { describe: DescribeStep, look: LookStep, views: ViewsStep, profile: ProfileStep, save: SaveStep };

/** The steps that settle the name: only they ask who is in the cast already. */
const settlesName = (step: CreatorStep) => step === 'profile' || step === 'save';

/** Steps whose way forward is simply the next step. (Choosing a look and saving the character are writes:
 *  useLookChoice and useCharacterSave.) */
const NEXT: Partial<Record<CreatorStep, { label: string; step: CreatorStep }>> = {
  views: { label: 'Next: profile', step: 'profile' },
  profile: { label: 'Next: save', step: 'save' },
};

/** Ask again once for a lost answer — but a refusal (no such draft) IS the answer. */
const retryUnanswered = (failures: number, e: Error) => !isRefusal(e) && failures < 1;

/** "GPT Image 2.6 Sunburst on fal.ai". */
function imageModelName(id: string | null | undefined, models: CastImageModelsResponse | undefined): string | null {
  if (!id) return null;
  const { model, provider } = modelNames(id, models?.custom);
  return provider ? `${model} on ${provider}` : model;
}

export default function CastCreatorPage() {
  const { id } = useParams();
  const { outcome, ...first } = useFirstBatch(id);
  // React Router keeps one instance across these addresses; a step or a dialog must not outlive its draft.
  return id
    ? <DraftCreator key={id} id={id} first={first} landing={outcome?.draftId === id ? outcome : null} />
    : <NewCreator first={first} />;
}

function NewCreator({ first }: { first: FirstBatch }) {
  const [brief, setBrief] = useState(readBrief);
  const onBrief = (next: CreatorBrief) => { writeBrief(next); setBrief(next); };
  const [step, setStep] = useState<CreatorStep>('describe');
  const go = (next: CreatorStep) => { if (!stepLocks({ description: brief.description, hero: null })[next]) setStep(next); };
  const nameIssue = useNameCheck(settlesName(step));
  return (
    <CreatorFrame
      draft={null}
      brief={brief}
      onBrief={onBrief}
      step={step}
      go={go}
      autosave={null}
      nameIssue={nameIssue}
      first={first}
      landing={null}
      look={null}
      set={null}
      profile={null}
      save={null}
      away={null}
      onStartOver={() => { clearBrief(); setBrief(readBrief()); }}
      keptAs="Not saved yet — kept in this browser until your first image."
      beside={<LastDraftLink />}
    />
  );
}

/** The way back to a draft that is not on the Cast page (nothing has arrived in it yet). Shown only
 *  once that draft has answered: it may have been discarded elsewhere. */
function LastDraftLink() {
  const [id] = useState(readLastDraft);
  const q = useQuery({ queryKey: ['cast-draft', id], queryFn: () => api.castDraft(id!), enabled: !!id, retry: retryUnanswered });
  if (!id || !q.isSuccess || !isUnfinished(q.data.draft)) return null;
  return <Link to={`/cast/drafts/${id}`} className={TEXT_LINK}>Pick up your last draft</Link>;
}

/** `landing` is what the click that created the draft came to, when it has just been created. */
interface Opened { first: FirstBatch; landing: { notice: CastOrderNotice | null; profile?: ProfileProblem | null } | null }

function DraftCreator({ id, ...rest }: { id: string } & Opened) {
  const q = useQuery({ queryKey: ['cast-draft', id], queryFn: () => api.castDraft(id), retry: retryUnanswered });
  useDraftEvents(id);
  const gone = q.error instanceof ApiClientError && (q.error.status === 404 || q.error.status === 400);

  // A draft deleted in another tab is gone here too, whatever this page still has cached. Any other
  // failed re-read keeps the page: the next event reads it again.
  if (q.data && !gone) return <OpenDraft draft={q.data.draft} {...rest} />;
  if (q.isPending) {
    return (
      <p className="flex items-center gap-2 text-caption text-ink-muted" aria-live="polite">
        <Spinner size={12} /> Loading draft…
      </p>
    );
  }
  return (
    <EmptyState
      icon={<UserX size={18} />}
      title={gone ? 'No such draft' : 'This draft could not be opened'}
      action={
        <div className="flex items-center gap-4">
          {!gone && <Button loading={q.isFetching} onClick={() => void q.refetch()}>Try again</Button>}
          <Link to="/cast" className={TEXT_LINK}>Back to Cast</Link>
        </div>
      }
    >
      {gone ? 'It may have been discarded. Unfinished characters are on the Cast page.' : q.error?.message}
    </EmptyState>
  );
}

function OpenDraft({ draft, first, landing }: { draft: CastDraft } & Opened) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [step, setStep] = useState(() => resumeStep(draft, readStep(draft.id)));
  const checkName = useNameCheck(settlesName(step));
  const nameIssue: NameIssue = (name) => (draft.status === 'open' ? checkName(name) : null); // once it is being saved, that name in the cast is its own
  const autosave = useDraftAutosave(draft, nameIssue);
  const text = useProfileText(draft, settlesName(step));
  const profileDraft = useProfileDraft(draft, text, landing?.profile ?? null);
  const [notice, setNotice] = useState(landing?.notice ?? null);
  const go = (next: CreatorStep) => {
    // asked of the newest draft: a look chosen this very moment opens Views before this page has it
    const { selection } = qc.getQueryData<{ draft: CastDraft }>(['cast-draft', draft.id])?.draft ?? draft;
    if (stepLocks({ description: autosave.brief.description, hero: selection.hero })[next]) return;
    autosave.flush(); // the next step works on the draft, so it must not wait for the typing to rest
    text.flush();
    setNotice(null);
    writeStep(draft.id, next);
    setStep(next);
  };

  // Both of these write the one selection, in turns. They are kept here and not on their steps: a change may
  // still be on its way when the person goes on to the next one.
  const write = useSelectionWriter(draft.id);
  const look = useLookChoice(draft, { open: step === 'look', onChosen: () => go('views'), write });
  const set = useViewSet(draft, write);
  const save = useCharacterSave(draft, { open: step === 'save', autosave, text });

  const unfinished = isUnfinished(draft);
  const [away] = useState(() => { const since = readVisit(draft.id); return since ? { since, until: new Date().toISOString() } : null; });
  useEffect(() => { if (unfinished) writeLastDraft(draft.id); else forgetDraft(draft.id); }, [draft.id, unfinished]);
  // Whatever the draft shows while it is open here has been seen; what ends after this page goes has not.
  useEffect(() => { if (unfinished) writeVisit(draft.id, new Date().toISOString()); }, [draft, unfinished]);

  const [discarding, setDiscarding] = useState(false);
  const closeDiscard = useCallback(() => setDiscarding(false), []);
  const pending = draft.batches.some(isPendingBatch) ? 'batch' : isProfilePending(draft.profile) ? 'profile' : null;
  return (
    <>
      <CreatorFrame
        draft={draft}
        brief={autosave.brief}
        onBrief={autosave.edit}
        step={step}
        go={go}
        autosave={autosave}
        nameIssue={nameIssue}
        first={first}
        landing={notice}
        look={look}
        set={set}
        profile={{ text, draft: profileDraft }}
        save={save}
        away={away}
        keptAs={text.status ?? autosave.status}
        // a draft that was (or is being) saved goes with its character: the server refuses to delete it
        onDiscard={draft.status === 'open' ? () => setDiscarding(true) : undefined}
      />
      <LiveAnnouncer draft={draft} />
      <DiscardDraftDialog
        open={discarding}
        onClose={closeDiscard}
        draft={{ id: draft.id, name: draft.brief.name, images: draft.images.length, done: draft.images.filter((i) => i.status === 'done').length, totals: draft.totals, pending }}
        onDiscarded={() => navigate('/cast')}
      />
    </>
  );
}

function CreatorFrame({ step, go: goTo, keptAs, onDiscard, beside, ...stepProps }: Omit<StepProps, 'go' | 'locks' | 'descriptionRef'> & {
  step: CreatorStep;
  go: (step: CreatorStep) => void;
  /** Where the person's words are kept right now. */
  keptAs: string;
  onDiscard?: () => void;
  /** Sits on the line of the page's name. */
  beside?: ReactNode;
}) {
  const { draft, brief, look, save, nameIssue, autosave, profile } = stepProps;
  const navigate = useNavigate();
  const models = useQuery({ queryKey: ['cast-image-models'], queryFn: api.castImageModels });
  // Every step starts at its heading — the first one shown, too: a reader hears where they are, and a
  // page scrolled down in the last step comes back up (ux-spec §8).
  const heading = useRef<HTMLHeadingElement>(null);
  const description = useRef<HTMLTextAreaElement>(null);
  const toDescription = useRef(false);
  useEffect(() => {
    (toDescription.current ? description : heading).current?.focus();
    toDescription.current = false;
  }, [step]);
  const go: StepProps['go'] = (next, focus) => { toDescription.current = focus === 'description'; goTo(next); };

  const locks = stepLocks({ description: brief.description, hero: draft?.selection.hero ?? null });
  const next = NEXT[step];
  const saveForward = (): ForwardAction | null => {
    if (draft?.status === 'committed') return null;
    const missing = !!nameIssue(brief.name) || saveBlockers(draft, brief, { autosave, text: profile?.text }).length > 0;
    return { label: 'Save character', onClick: () => save?.save(), blocked: missing ? 'Not ready to save — this step says what is missing.' : null, loading: !missing && (save?.saving || save?.settling) };
  };
  const forward: ForwardAction | null = step === 'save' ? saveForward() : step === 'look'
    ? { label: 'Use this look', onClick: () => look?.use(), blocked: look?.image ? null : 'Pick a look first.', loading: look?.using }
    : next ? { label: next.label, onClick: () => go(next.step), blocked: locks[next.step] } : null;
  // Once a look is chosen, the other steps are about that one; the one being weighed is the Look step's.
  const selected = step === 'look' || !draft?.selection.hero ? look?.image : null;
  const stuck = draft && stuckReport(draft, step);
  const Body = STEP_BODY[step];
  return (
    <div>
      <Button variant="ghost" icon={<ArrowLeft size={14} aria-hidden />} onClick={() => navigate('/cast')}>Cast</Button>
      <div className="mb-4 mt-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h1 className="min-w-0 truncate text-display text-ink">{brief.name.trim() || UNNAMED}</h1>
        {beside}
      </div>
      <CreatorStepper steps={stepperSteps({ draft, brief, current: step })} current={step} onSelect={go} />
      <div className="flex flex-col gap-6 pt-6 lg:flex-row">
        <RailSummary draft={draft} brief={brief} selected={selected} />
        <div className="min-w-0 flex-1 space-y-6">
          {/* the margin keeps the heading clear of the two sticky bars when focus scrolls it into view */}
          <h2 ref={heading} tabIndex={-1} className="scroll-mt-32 text-title text-ink outline-none">{HEADINGS[step]}</h2>
          {stuck && <p role="alert" className="max-w-[640px] text-caption text-status-warn">{stuck}</p>}
          <Body {...stepProps} go={go} locks={locks} descriptionRef={description} />
          {/* what ends the rail, where there is no rail */}
          <div className="space-y-4 lg:hidden">
            {forward && <ForwardButton forward={forward} />}
            <RailFooter autosave={keptAs} onDiscard={onDiscard} />
          </div>
        </div>
        <CharacterRail
          draft={draft}
          brief={brief}
          selected={selected}
          modelName={imageModelName(brief.model ?? models.data?.default, models.data)}
          forward={forward}
          autosave={keptAs}
          onDiscard={onDiscard}
        />
      </div>
    </div>
  );
}
