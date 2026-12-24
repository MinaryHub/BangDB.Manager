import { useEffect } from 'react';
import { tp } from '../i18n';

/** Unsaved changes on the open page. */
let unsaved = 0;

/** True when nothing would be lost, or the user agrees to lose it. Ask before navigating from code. */
export function confirmLeave(): boolean {
  return !unsaved || window.confirm(tp(unsaved, 'Discard {n} unsaved change and leave?', 'Discard {n} unsaved changes and leave?'));
}

/** Ask before unsaved changes are lost to a reload, a closed tab or a click on one of the app's links. */
export function useUnsavedGuard(changes: number) {
  useEffect(() => {
    if (!changes) return;
    unsaved = changes;
    const onUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    const onClick = (e: MouseEvent) => {
      const link = (e.target as Element | null)?.closest?.('a[href^="#/"]');
      if (!link || e.ctrlKey || e.metaKey || link.getAttribute('href') === window.location.hash || confirmLeave()) return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('beforeunload', onUnload);
    document.addEventListener('click', onClick, true); // before the router sees the click
    return () => {
      unsaved = 0;
      window.removeEventListener('beforeunload', onUnload);
      document.removeEventListener('click', onClick, true);
    };
  }, [changes]);
}
