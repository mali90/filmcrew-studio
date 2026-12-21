// The last words go with the person. What they typed a moment ago may still be waiting for the typing to rest when
// they leave: for another page of the studio, or with the whole document (a reload, a closed tab), when nothing this
// page has sent is sure to get through either.
import { useEffect, useRef, type RefObject } from 'react';

/** `save` is called as the page goes. `leaving`: the document goes with it, so whatever is not confirmed has to be sent
 *  now, in a request that outlives it (`keepalive`). Gives whether the person is still here: after that, nothing
 *  is tried again. */
export function useLastWords(save: (leaving: boolean) => void): RefObject<boolean> {
  const here = useRef(true);
  const latest = useRef(save);
  latest.current = save;
  useEffect(() => {
    here.current = true;
    const leave = () => latest.current(true);
    window.addEventListener('pagehide', leave);
    return () => {
      window.removeEventListener('pagehide', leave);
      here.current = false;
      latest.current(false);
    };
  }, []);
  return here;
}
