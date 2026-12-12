import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import { chunk } from "~/lib/chunk";
import { dropPosition, type Orderable } from "~/threadOrder";
import { useChunk } from "~/useChunk";
import { useLatest } from "~/useLatest";

import { ChunkFallback } from "../ChunkFallback";

/**
 * What a row needs to be dragged. One object for the whole run, each handler
 * told which row it is for, so it keeps its identity across renders and a
 * memoised row is not re-rendered for a fresh one.
 */
export interface RowDrag {
  /** On the row's own surface: a mouse or pen drags the row directly. A
      finger does not — on touch that press is a scroll or a long-press. */
  onRowPointerDown: (e: ReactPointerEvent, id: string) => void;
  /** On the reorder handle: any pointer drags. */
  onHandlePointerDown: (e: ReactPointerEvent, id: string) => void;
  /** On the reorder handle: the arrow keys step. */
  onHandleKeyDown: (e: ReactKeyboardEvent, id: string) => void;
}

// The pointer half of a drag, fetched once a sortable list is on screen
// rather than with the first paint. Until it lands a press on a row is only
// a click, which is all it would have been a second earlier anyway. The
// reorder handle does nothing else, so a press on that shows what it waits for.
const dragSession = chunk(() => import("./dragSession"));

/**
 * One run of rows the user can put in their own order: Pinned, a project's
 * threads or its agents, the flat list's agents or its threads. A drag never
 * leaves its run, which is what keeps a reorder inside one project when the
 * list is grouped, and an agent among agents outside Pinned.
 *
 * Hand-rolled on pointer events rather than a library: it is one axis, one
 * list, and no drop targets, and every kilobyte here is paid on a phone over
 * 4G before the sidebar can paint. The pointer handling itself is in
 * `dragSession`, loaded after the first paint.
 */
export function SortableRows<T extends Orderable>({
  rows,
  enabled,
  onReorder,
  children,
}: {
  rows: T[];
  /** Off while a delete holds the list still for its exit animation. */
  enabled: boolean;
  /** The row's id, which the caller maps back to a thread or an agent. */
  onReorder: (id: string, position: number) => void;
  children: (row: T, drag: RowDrag | undefined) => ReactNode;
}) {
  const container = useRef<HTMLDivElement>(null);
  // Tears down whatever drag is live, if the list unmounts under it — the
  // sheet closing, the breakpoint swapping the sidebar's shape.
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);
  const { loaded: session, ...load } = useChunk(dragSession);
  // Set by a press on a handle that could not start a drag.
  const [asked, setAsked] = useState(false);

  // A drag holds the rows' indexes from when it began. A row arriving or
  // leaving under it (a thread made on another device) would hand the pointer
  // to a different row, so the drag is dropped instead. Statuses change all
  // the time and move nothing, so only the order counts.
  const order = rows.map((s) => s.id).join(" ");
  useEffect(() => () => stop.current?.(), [order]);

  // The handlers read the run as it was last committed rather than closing
  // over this render's, so the one `drag` below outlives every status change
  // and the rows under it stay memoised.
  const latest = useLatest({ rows, enabled, onReorder, session });
  const drag = useMemo((): RowDrag => {
    const move = (rowsAtStart: Orderable[], id: string, to: number) => {
      const position = dropPosition(rowsAtStart, id, to);
      if (position !== null) latest.current.onReorder(id, position);
    };

    const start = (e: ReactPointerEvent, id: string, anyPointer: boolean) => {
      const { rows: rowsAtStart, enabled, session } = latest.current;
      if (!enabled || e.button !== 0 || stop.current) return;
      if (!anyPointer && e.pointerType === "touch") return;
      if (!session) {
        if (anyPointer) setAsked(true);
        return;
      }
      const el = container.current;
      const from = rowsAtStart.findIndex((s) => s.id === id);
      if (!el || from < 0) return;
      // The handle is for nothing but dragging, so a finger on it must not
      // scroll the list or raise a long-press menu.
      if (anyPointer) e.preventDefault();
      stop.current = session.beginDrag(
        e,
        el,
        from,
        (to) => move(rowsAtStart, id, to),
        () => {
          stop.current = null;
        },
      );
    };

    // The handle answers the arrow keys too: one step per press, so the order
    // is reachable without a pointer at all.
    const step = (e: ReactKeyboardEvent, id: string) => {
      const { rows, enabled } = latest.current;
      if (!enabled || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
      e.preventDefault();
      const from = rows.findIndex((s) => s.id === id);
      const to = e.key === "ArrowUp" ? from - 1 : from + 1;
      if (from < 0 || to < 0 || to >= rows.length) return;
      move(rows, id, to);
    };

    return {
      onRowPointerDown: (e, id) => start(e, id, false),
      onHandlePointerDown: (e, id) => start(e, id, true),
      onHandleKeyDown: step,
    };
  }, [latest]);

  return (
    <>
      {asked && !session && (
        <ChunkFallback
          {...load}
          what="reordering"
          // Sticky: the handle pressed may be far down a long list.
          className="bg-sidebar sticky top-0 z-10 min-h-11 flex-row justify-between px-2 py-1 text-left text-[13px]"
        />
      )}
      <div ref={container}>
        {rows.map((s) => (
          <div key={s.id} data-reorder-id={s.id}>
            {children(s, enabled ? drag : undefined)}
          </div>
        ))}
      </div>
    </>
  );
}
