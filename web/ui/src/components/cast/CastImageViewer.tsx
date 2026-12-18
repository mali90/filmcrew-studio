// The same full-size viewer for a priced candidate, a local upload and a character's references.
// Keep its controls outside scrolling images and leave focus management to the shared dialog hook.
import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { Button } from '../ui/Button';
import { useDialogFocus } from '../ui/useDialogFocus';

export function CastImageViewer({ images, index, onClose }: {
  images: readonly { url: string; label: string }[];
  /** Zero-based index of the thumbnail which opened the viewer. */
  index: number;
  onClose: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState(index);
  const [failed, setFailed] = useState<string>();
  const current = Math.max(0, Math.min(position, images.length - 1));
  const image = images[current];
  const open = !!image;
  useDialogFocus(root, open, onClose);
  useLayoutEffect(() => {
    if (!open) return;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = overflow; };
  }, [open]);
  if (!image) return null;
  const many = images.length > 1;
  const move = (step: number) => setPosition((current + images.length + step) % images.length);
  return createPortal(
    <div
      ref={root}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label="Full-size image"
      className="fixed inset-0 z-50 flex flex-col bg-stage"
      onKeyDown={(e) => {
        if (!many || e.altKey || e.metaKey || e.ctrlKey || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
        e.preventDefault();
        move(e.key === 'ArrowLeft' ? -1 : 1);
      }}
    >
      <div className="flex items-center gap-2 border-b border-line bg-surface-1 px-3 py-2 sm:px-5">
        <p role="status" title={image.label} className="line-clamp-2 min-w-0 flex-1 text-balance break-words text-label text-ink">
          {many && <span className="tnum text-ink-secondary">{current + 1} of {images.length} · </span>}
          {image.label}
        </p>
        <Button variant="ghost" aria-label="Close viewer" icon={<X size={18} aria-hidden />} onClick={onClose} />
        {many && (
          <>
            <Button variant="ghost" aria-label="Previous image" icon={<ChevronLeft size={18} aria-hidden />} onClick={() => move(-1)} />
            <Button variant="ghost" aria-label="Next image" icon={<ChevronRight size={18} aria-hidden />} onClick={() => move(1)} />
          </>
        )}
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center p-2 sm:p-5">
        {failed === image.url
          ? <p role="alert" className="rounded-r2 bg-surface-1 p-3 text-dense text-ink">Couldn’t open this image.</p>
          : <img key={image.url} src={image.url} alt={image.label} className="h-full w-full object-contain" onError={() => setFailed(image.url)} />}
      </div>
    </div>,
    document.body,
  );
}
