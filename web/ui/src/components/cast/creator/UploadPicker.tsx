// Read only the selected file. The preview never leaves the browser. The server repeats the checks
// when the person explicitly uses the picture and retains the original, including any transparency.
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, ImagePlus } from 'lucide-react';
import clsx from 'clsx';
import { Button } from '../../ui/Button';
import { CARD, messageOf } from './common';

const TYPES = ['image/png', 'image/jpeg', 'image/webp'];
const SIZE = 20 * 1024 * 1024;
const UNSUPPORTED = "That file type isn't supported — use PNG, JPEG or WebP.";
const BROKEN = "Couldn't read this image. Choose another PNG, JPEG or WebP.";
const TILE = 1024;

function signature(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const read = new FileReader();
    read.onerror = () => reject(new Error(BROKEN));
    read.onload = () => {
      const b = new Uint8Array(read.result as ArrayBuffer);
      const at = (i: number, ...bytes: number[]) => bytes.every((x, k) => x === b[i + k]);
      if (at(0, 137, 80, 78, 71, 13, 10, 26, 10)) resolve('image/png');
      else if (at(0, 255, 216, 255)) resolve('image/jpeg');
      else if (at(0, 82, 73, 70, 70) && at(8, 87, 69, 66, 80)) resolve('image/webp');
      else reject(new Error(UNSUPPORTED));
    };
    read.readAsArrayBuffer(file.slice(0, 12));
  });
}

export interface Preview {
  file: File;
  url: string;
  width: number;
  height: number;
  crop: boolean;
  transparent: boolean;
  /** Any existing look the person is replacing. Retain the choice from before decoding. */
  basis?: string;
}

// A scaled thumbnail can lose small transparent regions. Read full-resolution tiles with
// bounded scratch space. Opaque RGBA files do not need a warning or a prepared copy.
function transparency(image: ImageBitmap): boolean {
  const canvas = document.createElement('canvas');
  canvas.width = Math.min(TILE, image.width);
  canvas.height = Math.min(TILE, image.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return false;
  ctx.globalCompositeOperation = 'copy';
  for (let y = 0; y < image.height; y += TILE) {
    for (let x = 0; x < image.width; x += TILE) {
      const w = Math.min(TILE, image.width - x);
      const h = Math.min(TILE, image.height - y);
      ctx.drawImage(image, x, y, w, h, 0, 0, w, h);
      const { data } = ctx.getImageData(0, 0, w, h);
      for (let i = 3; i < data.length; i += 4) if (data[i]! < 255) return true;
    }
  }
  return false;
}

async function inspect(file: File, hero: boolean) {
  if (file.size > SIZE) throw new Error('Over 20 MB — export a smaller copy.');
  const mime = file.type === 'application/octet-stream' ? '' : file.type;
  if (mime && !TYPES.includes(mime)) throw new Error(UNSUPPORTED);
  const type = await signature(file);
  const ext = file.name.match(/\.([^.]+)$/)?.[1]?.toLowerCase().replace(/^jpg$/, 'jpeg');
  if ((mime && type !== mime) || (ext && type !== `image/${ext}`)) throw new Error(UNSUPPORTED);
  const image = await createImageBitmap(file).catch(() => { throw new Error(BROKEN); });
  try {
    const { width, height } = image;
    if (Math.min(width, height) < 512) throw new Error(`This image is ${width}×${height} — views need at least 512 px on the short side.`);
    const crop = hero && (width * 4 < height * 3 || width * 3 > height * 4);
    return { file, width, height, crop, transparent: type !== 'image/jpeg' && transparency(image) };
  } finally {
    image.close();
  }
}

function Guidance({ preview, hero }: { preview: Preview | null; hero: boolean }) {
  const warnings = preview ? [
    Math.min(preview.width, preview.height) < 1024 && 'Under 1024 px — views may come out soft.',
    preview.crop && "Not square — it'll be cropped like the preview. Check the face isn't cut off.",
    preview.transparent && 'Transparent areas will be filled with grey.',
  ].filter((w): w is string => !!w) : [];
  if (!hero && !warnings.length) return null;
  return (
    <div className={clsx('min-w-0 flex-1 space-y-2 rounded-r2 p-3 text-caption text-ink-secondary', warnings.length ? 'bg-[var(--status-warn-soft)]' : 'bg-surface-2')}>
      {warnings.map((w) => <p key={w} className="flex items-start gap-2 text-status-warn"><AlertTriangle size={14} aria-hidden className="shrink-0" />{w}</p>)}
      {hero && (
        <>
          <p className="text-label text-ink">Works best as a hero image</p>
          <ul className="list-disc space-y-0.5 pl-4">
            <li>One character, alone</li>
            <li>Facing the camera, head and shoulders</li>
            <li>Plain, even background</li>
            <li>Soft, even light</li>
            <li>No text or watermarks</li>
          </ul>
          <p>We can't check the face itself — you're the judge. If it isn't a clean front view, make one from it first. Your image stays in the draft.</p>
        </>
      )}
    </div>
  );
}

/** One consent and one ephemeral preview per picker. Revoking consent, choosing a new image or
 * leaving the step cancels any earlier decode before it can re-enable an action or leak a blob URL. */
export function UploadPicker({ hero = false, disabled, basis, children }: {
  hero?: boolean;
  disabled?: boolean;
  basis?: string;
  children: (image: Preview) => ReactNode;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [consent, setConsent] = useState(false);
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [preview, setPreview] = useState<Preview | null>(null);
  const attempt = useRef(0);
  const changed = preview && !disabled && preview.basis !== basis;
  useEffect(() => () => { attempt.current++; }, []);
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview.url); }, [preview]);

  const choose = async (file?: File) => {
    const turn = ++attempt.current;
    setPreview(null);
    setProblem(undefined);
    setChecking(!!file);
    if (!file) return;
    try {
      const details = await inspect(file, hero);
      if (attempt.current === turn) setPreview({ ...details, basis, url: URL.createObjectURL(file) });
    } catch (e) {
      if (attempt.current === turn) setProblem(messageOf(e));
    } finally {
      if (attempt.current === turn) setChecking(false);
    }
  };

  return (
    <div className={clsx(CARD, 'max-w-[640px] space-y-4')}>
      <label className="flex items-start gap-2.5 text-dense text-ink">
        <input
          type="checkbox"
          className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--accent)]"
          checked={consent}
          disabled={disabled}
          onChange={(e) => { setConsent(e.target.checked); if (!e.target.checked) void choose(); }}
        />
        I made this image or have the right to use it — and it isn't a real person who hasn't agreed.
      </label>
      <div className="space-y-1.5">
        <input
          hidden type="file" ref={input} aria-label="Image file" accept={TYPES.join(',')} disabled={!consent || disabled}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file && consent && !disabled) void choose(file);
          }}
        />
        <Button
          variant={preview ? 'quiet' : 'secondary'}
          size={preview ? 'sm' : 'md'}
          disabled={!consent || disabled}
          icon={<ImagePlus size={15} aria-hidden />}
          aria-describedby={id}
          onClick={() => input.current?.click()}
        >
          {preview ? 'Choose a different image' : 'Choose an image'}
        </Button>
        <p id={id} className="text-caption text-ink-muted">PNG, JPEG or WebP · up to 20 MB · at least 512 px on the short side.</p>
        {checking && <p role="status" className="text-caption text-ink-secondary">Checking image…</p>}
        {problem && <p role="alert" className="text-caption text-status-failed">{problem}</p>}
      </div>
      <div className="flex flex-col gap-3 sm:flex-row" aria-live="polite">
        {preview && (
          <div className="w-[240px] max-w-full shrink-0 space-y-1.5">
            <img
              src={preview.url}
              alt={preview.crop ? 'Square crop preview' : 'Image preview'}
              className={clsx('aspect-square w-full rounded-r2 bg-stage', preview.crop ? 'object-cover' : 'object-contain')}
              style={preview.transparent ? { backgroundColor: 'rgb(128 128 128)' } : undefined}
            />
            <p className="tnum text-caption text-ink-muted">{preview.width}×{preview.height} px</p>
          </div>
        )}
        <Guidance preview={preview} hero={hero} />
      </div>
      {changed
        ? <p role="alert" className="text-caption text-status-warn">The look changed in another tab. Review the draft and choose your image again.</p>
        : consent && preview && children(preview)}
    </div>
  );
}
