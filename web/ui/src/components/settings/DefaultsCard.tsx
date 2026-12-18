// Render defaults and the model used for new character images.
// Only the values the user actually changed are posted; the legacy 'kling' spelling still goes
// through as-is when it is what the server already has, and the server maps it to RENDER_BACKEND=''.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { api, ApiClientError } from '../../api/client';
import { refreshImageModels } from '../../api/refreshImageModels';
import { modelOptions } from '../cast/creator/model-options';
import {
  MODEL_IDS, aspectsFor, backendIdFor, canonicalBackendFor, defaultResolutionFor, modelIdFor,
  modelLabelFor, providersFor, resolutionsFor,
} from '../../../../shared/render-models';
import { Button } from '../ui/Button';
import { useToast } from '../ui/Toast';

// Every pair this build can render, straight from the registry: a saved default is a per-run default,
// so the list here must be the same list the create page offers.
const BACKEND_OPTIONS = MODEL_IDS.flatMap((model) =>
  providersFor(model).map((p) => ({
    value: backendIdFor(model, p.id),
    model: modelLabelFor(model),
    provider: p.label,
  })));

// A saved default may be canonical ('seedance-2.0@fal') or a legacy one-word id ('seedance') — map
// both onto the canonical pair the options are keyed by, or nothing is selected and the radiogroup
// loses its tab stop.
const optionFor = (value: string): string => {
  try { return canonicalBackendFor(value); } catch { return value; }
};

// A typo'd RENDER_BACKEND in .env survives optionFor as-is (so the picker shows nothing selected
// rather than lying) — but the ratio lookup must not THROW on it: this card is exactly where the
// bad default gets corrected, and a crash here locks the user out of the fix.
const aspectsOf = (value: string): string[] => {
  try { return aspectsFor(value) as string[]; } catch { return ['9:16', '16:9', '1:1']; }
};
const resolutionsOf = (value: string): string[] => {
  try { return resolutionsFor(value) as string[]; } catch { return []; }
};

/** The saved tier for a backend's MODEL, from the per-model map GET /settings/defaults answers —
 *  the server reads the knob each model ACTUALLY uses, so with a Seedance backend this is never a
 *  stale KLING_RESOLUTION value the render would ignore. Registry default until the query lands. */
const savedResolutionFor = (value: string, d?: { resolutions?: Record<string, string> }): string => {
  try { return d?.resolutions?.[modelIdFor(value)] ?? defaultResolutionFor(value); } catch { return ''; }
};

// Silhouette + plain-word name per ratio; WHICH ratios are offered comes from the chosen model.
const ASPECT_SHAPE: Record<string, { label: string; box: string }> = {
  '9:16': { label: 'Portrait', box: 'h-7 w-4' },
  '16:9': { label: 'Landscape', box: 'h-4 w-7' },
  '1:1': { label: 'Square', box: 'h-5 w-5' },
  '4:3': { label: 'Classic', box: 'h-5 w-7' },
  '3:4': { label: 'Tall', box: 'h-7 w-5' },
  '21:9': { label: 'Wide', box: 'h-3 w-8' },
};

export function DefaultsCard() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const q = useQuery({ queryKey: ['settings-defaults'], queryFn: api.defaults });

  // Only hold overrides for edited controls. A server refresh while choosing an
  // image model must not turn a stale video setting into an accidental write.
  const seeded = !!q.data;
  const [editedBackend, setBackend] = useState<string>();
  const [editedAspect, setAspect] = useState<string>();
  const [editedResolution, setResolution] = useState<{ backend: string; value: string }>();
  const savedBackend = optionFor(q.data?.backend ?? BACKEND_OPTIONS[0]!.value);
  const backend = editedBackend ?? savedBackend;
  const aspect = editedAspect ?? q.data?.aspect ?? '9:16';
  const savedResolution = savedResolutionFor(backend, q.data);
  // A refresh can change the active model while the resolution control is dirty.
  // Never submit a tier selected for a different backend.
  const resolution = editedResolution?.backend === backend ? editedResolution.value : savedResolution;
  const models = useQuery({ queryKey: ['cast-image-models'], queryFn: api.castImageModels });
  const choices = models.data ? modelOptions(models.data) : [];
  // Unchanged image settings follow the server, including unknown or temporarily unavailable
  // endpoints. Editing a video default must never clear such an image model by accident.
  const [editedModel, setEditedModel] = useState<string>();
  const savedModel = q.data?.imageModel ?? '';
  const imageModel = editedModel ?? savedModel;
  const choice = choices.find((m) => m.id === imageModel);
  const unavailable = imageModel !== savedModel && !!imageModel && !choice?.available;

  const offeredAspects = aspectsOf(backend);
  // Saving a pair the create page would refuse helps nobody: switching model trims an unrenderable
  // ratio to that model's first, exactly as the create page does. The resolution snaps to the NEW
  // model's own saved tier — each model has its own knob, and showing the previous model's pick as
  // "selected" would misreport what is saved (and silently rewrite the knob on Save).
  const chooseBackend = (next: string) => {
    setBackend(next === savedBackend ? undefined : next);
    const offered = aspectsOf(next);
    if (!offered.includes(aspect)) setAspect(offered[0]!);
    setResolution(undefined);
  };

  const save = useMutation({
    mutationFn: api.saveDefaults,
    onSuccess: async (_response, submitted) => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['settings-defaults'] }),
        submitted.imageModel !== undefined && refreshImageModels(qc),
      ]);
      if (qc.getQueryState(['settings-defaults'])?.status === 'success') {
        setEditedModel(undefined);
        setBackend(undefined);
        setAspect(undefined);
        setResolution(undefined);
      }
      toast({ kind: 'success', text: submitted.imageModel === undefined ? 'Defaults saved — new runs start from these.' : 'Defaults saved.' });
      qc.invalidateQueries({ queryKey: ['doctor'] }); // the health card re-verifies the fix
      qc.invalidateQueries({ queryKey: ['setup-status'] });
    },
    onError: (e) =>
      toast({ kind: 'error', text: e instanceof ApiClientError ? `${e.message} — ${e.hint}` : 'Saving defaults failed.' }),
  });

  const onSave = () => {
    const d: Parameters<typeof api.saveDefaults>[0] = {};
    if (imageModel !== savedModel) d.imageModel = imageModel;
    // Compare canonically: a legacy saved value that means the selected pair is unchanged.
    if (backend !== savedBackend) d.backend = backend;
    if (aspect !== q.data?.aspect) d.aspect = aspect;
    // Compared against the CHOSEN model's own saved tier: the server writes `resolution` to that
    // model's knob (the posted backend's, or the saved default's when only the tier changed).
    if (resolution && resolution !== savedResolution) d.resolution = resolution;
    if (!Object.keys(d).length) {
      toast({ kind: 'info', text: 'Nothing changed — there is nothing to save.' });
      return;
    }
    save.mutate(d);
  };

  return (
    <section aria-labelledby="defaults-heading" className="rounded-r3 border border-line bg-surface-1 p-5">
      <h2 id="defaults-heading" className="text-heading text-ink">Defaults</h2>
      <p className="mt-1 text-dense text-ink-muted">Choose how new videos and character images start. Existing drafts keep their model.</p>

      <div className="mt-4 space-y-4">
        <div>
          <span className="mb-1 block text-label text-ink-secondary">Backend</span>
          <div role="radiogroup" aria-label="Default render backend" className="flex flex-wrap gap-1.5">
            {BACKEND_OPTIONS.map((b) => {
              const selected = backend === b.value;
              return (
                <button
                  key={b.value}
                  type="button"
                  role="radio"
                  disabled={!seeded || save.isPending}
                  aria-checked={selected}
                  onClick={() => chooseBackend(b.value)}
                  className={clsx(
                    'inline-flex h-8 items-center gap-1.5 rounded-full border px-2.5 text-label transition-colors duration-[120ms]',
                    selected
                      ? 'border-accent bg-[var(--accent-soft)] text-ink'
                      : 'border-line bg-surface-2 text-ink-secondary hover:border-line-strong',
                  )}
                >
                  {b.model}
                  <span className="text-caption text-ink-secondary">{b.provider}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <span className="mb-1 block text-label text-ink-secondary">Aspect</span>
          <div role="radiogroup" aria-label="Default aspect ratio" className="flex flex-wrap gap-2">
            {offeredAspects.map((value) => {
              const shape = ASPECT_SHAPE[value] ?? { label: '', box: 'h-5 w-5' };
              return (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  disabled={!seeded || save.isPending}
                  aria-checked={aspect === value}
                  onClick={() => setAspect(value === q.data?.aspect ? undefined : value)}
                  className={clsx(
                    'flex h-16 w-24 flex-col items-center justify-center gap-1.5 rounded-r2 border transition-colors',
                    aspect === value ? 'border-accent bg-[var(--accent-soft)] text-ink' : 'border-line bg-surface-2 text-ink-secondary hover:text-ink',
                  )}
                >
                  <span className={clsx('rounded-[2px] border border-current', shape.box)} aria-hidden />
                  <span className="text-caption">{value} · {shape.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <span className="mb-1 block text-label text-ink-secondary">Resolution</span>
          {resolutionsOf(backend).length === 0 && (
            <p className="text-caption text-ink-muted">
              {`${modelLabelFor(backend)} renders at the endpoint’s own output — there is no tier to pick. Approving a finished video can still upscale it.`}
            </p>
          )}
          <div role="radiogroup" aria-label="Default resolution" className="flex flex-wrap gap-1.5">
            {resolutionsOf(backend).map((value) => (
              <button
                key={value}
                type="button"
                role="radio"
                disabled={!seeded || save.isPending}
                aria-checked={resolution === value}
                onClick={() => setResolution(value === savedResolution ? undefined : { backend, value })}
                className={clsx(
                  'tnum inline-flex h-8 items-center rounded-full border px-3 text-label transition-colors duration-[120ms]',
                  resolution === value
                    ? 'border-accent bg-[var(--accent-soft)] text-ink'
                    : 'border-line bg-surface-2 text-ink-secondary hover:border-line-strong',
                )}
              >
                {value}
              </button>
            ))}
          </div>
          <p className="mt-1 text-caption text-ink-muted">
            {resolutionsOf(backend).length === 0
              ? ''
              : `${modelLabelFor(backend)}’s own tiers, saved to its own setting — each model keeps its own default.`}
          </p>
        </div>

        <p className="text-caption text-ink-muted">
          Renders are deliberately economical by default, and Seedance bills per pixel — higher
          tiers cost more per second. Approving a finished video offers an optional Topaz upscale
          to 1080p — full quality can come from there, not from rendering large.
        </p>
        <p className="text-caption text-ink-muted">
          The same model bills differently per provider: Segmind runs Seedance at roughly half
          fal&rsquo;s per-second rate. Every estimate says which pair it priced.
        </p>
      </div>

      <div className="mt-4 border-t border-line pt-4">
        <label htmlFor="default-image-model" className="mb-1 block text-label text-ink-secondary">Default image model</label>
        <select
          id="default-image-model"
          value={imageModel}
          disabled={!seeded || save.isPending}
          onChange={(e) => setEditedModel(e.target.value === savedModel ? undefined : e.target.value)}
          className="h-8 w-full min-w-0 max-w-full rounded-r2 border border-line-strong bg-surface-2 px-2 text-dense text-ink outline-none focus:border-accent"
        >
          <option value="">Automatic</option>
          {imageModel && !choice && <option value={imageModel} disabled>{imageModel} — unavailable</option>}
          {choices.map((m) => (
            <option key={m.id} value={m.id} disabled={!m.available}>
              {m.label} on {m.providerLabel}{m.available ? '' : ' — unavailable'}
            </option>
          ))}
        </select>
        <p className="mt-1 text-caption text-ink-secondary">
          {imageModel && !choice && models.isSuccess
            ? 'The saved model is unavailable. Choose Automatic or set up that model to use it again.'
            : choice?.reason ?? 'Automatic picks an image model for the provider keys you have. You can change it in the creator.'}
        </p>
        {models.error && (
          <div role="alert" className="mt-1 text-caption text-status-failed">
            Couldn’t read image models. <Button size="sm" variant="ghost" loading={models.isFetching} onClick={() => void models.refetch()}>Try again</Button>
          </div>
        )}
      </div>
      {q.error && (
        <div role="alert" className="mt-4 text-caption text-status-failed">
          Couldn’t read saved defaults. <Button size="sm" variant="ghost" loading={q.isFetching} onClick={() => void q.refetch()}>Try again</Button>
        </div>
      )}
      <div className="mt-5">
        <Button variant="secondary" disabled={!seeded || unavailable || q.isError} loading={save.isPending} onClick={onSave}>Save defaults</Button>
      </div>
    </section>
  );
}
