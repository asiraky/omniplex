import type { PointerEvent as ReactPointerEvent } from "react";

/**
 * Follows a press on a column's resize handle until it is released, reporting
 * the pointer's x as it moves and calling `onEnd` once when the press ends.
 *
 * An iframe under the pointer (an HTML artefact, the mini browser) receives
 * the moves in its own document, where the page never hears them: the drag
 * stuttered and stopped following the pointer as it crossed one. So the handle
 * captures the pointer, and `data-column-drag` on the root turns every iframe's
 * pointer events off (index.css) until the drag ends.
 */
export function dragColumnEdge(
  e: ReactPointerEvent<HTMLElement>,
  onMove: (clientX: number) => void,
  onEnd: () => void,
): void {
  if (e.button !== 0) return;
  e.preventDefault();
  const { pointerId } = e;
  try {
    e.currentTarget.setPointerCapture(pointerId);
  } catch {
    // No capture (an old engine, or the press already ended): the iframes are
    // still switched off, which is the half that matters.
  }
  const root = document.documentElement;
  root.dataset.columnDrag = "";

  const move = (m: PointerEvent) => {
    if (m.pointerId === pointerId) onMove(m.clientX);
  };
  const end = (u: PointerEvent) => {
    if (u.pointerId !== pointerId) return;
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", end);
    window.removeEventListener("pointercancel", end);
    delete root.dataset.columnDrag;
    onEnd();
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
}
