// The look being weighed, and the act of choosing it (ux-spec §3.2). Weighing is free and local: it is kept
// in this browser and shown in the rail. Choosing is a write to the draft — every view is drawn from the
// chosen look — so the Views step waits until the server has it. The views drawn from it before come back
// with it, in the same write.
import { useEffect, useRef, useState } from 'react';
import type { CastDraft, CastImage } from '../../../../../shared/api-types';
import { setForLook } from '../../../lib/cast-slots';
import { isUsableLook, looksOf } from '../../../lib/cast-tiles';
import { useToast } from '../../ui/Toast';
import { wordsOf } from './common';
import { readCandidate, writeCandidate } from './creator-storage';
import type { WriteSelection } from './useSelectionWriter';

export interface LookChoice {
  /** The look the person is looking at: the last one they picked, else the chosen one. */
  image: CastImage | null;
  pick: (imageId: string) => void;
  use: () => void;
  using: boolean;
}

/** `onChosen` runs once the draft holds the choice — and only while `open` (the person is still here). */
export function useLookChoice(draft: CastDraft, { open, onChosen, write }: { open: boolean; onChosen: () => void; write: WriteSelection }): LookChoice {
  const { toast } = useToast();
  const [picked, setPicked] = useState(() => readCandidate(draft.id));
  const [using, setUsing] = useState(false);
  const busy = useRef(false);
  const waiting = useRef(open);
  useEffect(() => { waiting.current = open; return () => { waiting.current = false; }; }, [open]);

  const { hero } = draft.selection;
  // Checked against the draft: the remembered one comes from this browser's storage.
  const usable = (id: string | null) => looksOf(draft).find((i) => i.id === id && isUsableLook(i)) ?? null;
  const image = usable(picked) ?? usable(hero);

  const use = async () => {
    if (!image || busy.current) return;
    if (image.id === hero) { onChosen(); return; } // the draft has it already
    busy.current = true;
    setUsing(true);
    try {
      await write((d) => {
        // Another write may have won before our turn, or during a selection retry.
        // Even the same choice may have had some views deliberately taken out.
        if (d.selection.hero === image.id) return null;
        if (d.selection.hero !== hero) throw new Error('the chosen look changed in another tab. Check the draft and choose again.');
        return { hero: image.id, views: setForLook(d, image.id) };
      });
      if (waiting.current) onChosen();
    } catch (e) {
      toast({ kind: 'error', text: `Couldn't use this look — ${wordsOf(e)}` });
    } finally {
      busy.current = false;
      setUsing(false);
    }
  };

  return {
    image,
    pick: (id) => { writeCandidate(draft.id, id); setPicked(id); },
    use: () => void use(),
    using,
  };
}
