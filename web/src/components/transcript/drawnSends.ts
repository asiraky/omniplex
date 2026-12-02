import { useEffect, useState, type CSSProperties } from "react";

// When each send this client drew was first on screen. A new thread's first
// message is drawn by the draft, then the attaching view, then the thread's
// transcript: three trees, so three nodes. Each one after the first carries
// on the fade the first started rather than starting it again, so the swap
// shows nothing. Within one transcript the server's copy takes the send's
// node over in place, and the entry goes once it does. One left behind by a
// send that never landed is dropped once it is older than any hand-over.
const firstDrawn = new Map<string, number>();
const KEEP_MS = 60_000;

/**
 * How long ago `key` was first drawn, read when this node mounts: 0 for the
 * first. `drawing` is whether this node draws it as this client's send; one
 * that draws the server's copy ends the record.
 */
export function useDrawnAge(key: string | null, drawing: boolean): number {
  const [age] = useState(() => {
    const at = key ? firstDrawn.get(key) : undefined;
    const since = at === undefined ? 0 : performance.now() - at;
    return since > KEEP_MS ? 0 : since;
  });
  useEffect(() => {
    if (!key) return;
    if (!drawing) {
      firstDrawn.delete(key);
      return;
    }
    const now = performance.now();
    for (const [k, at] of firstDrawn) if (now - at > KEEP_MS) firstDrawn.delete(k);
    if (!firstDrawn.has(key)) firstDrawn.set(key, now - age);
  }, [key, drawing, age]);
  return age;
}

/** The style that picks a node's animation up where it is `age` after it
    started, for a node taking over a send another view drew first. */
export const sinceDrawn = (age: number): CSSProperties | undefined =>
  age > 0 ? { animationDelay: `${-age}ms` } : undefined;
