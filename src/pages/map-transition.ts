// The way into the buyers map and back: the white card grows into the dark panel, and shrinks again.
// Uses the browser's own view transitions; browsers without them, and people who asked for less
// motion, simply change page.
import { useCallback, type ComponentType, type MouseEvent } from 'react';
import { flushSync } from 'react-dom';
import { useNavigate } from 'react-router-dom';

/** The map page, once its code has loaded with the card. Lets the route show it at once, with no loading flash mid-move. */
export const mapPage: { ready: ComponentType | null } = { ready: null };

export function useMapTransition(to: string) {
  const navigate = useNavigate();
  return useCallback(
    (e: MouseEvent) => {
      // New tab, new window and other special clicks stay as they are.
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      if (!('startViewTransition' in document) || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      e.preventDefault();
      const move = document.startViewTransition(() => {
        flushSync(() => navigate(to));
        window.scrollTo(0, 0);
      });
      // Skipped (another click, a hidden tab): the page has still changed.
      move.ready.catch(() => undefined);
      move.finished.catch(() => undefined);
    },
    [navigate, to],
  );
}
