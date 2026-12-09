// Whether a thread's schedules line was left expanded, on this device.

const key = (threadId: string) => `omniplex.schedules.open.${threadId}`;

export function loadSchedulesOpen(threadId: string): boolean {
  try {
    return localStorage.getItem(key(threadId)) === "1";
  } catch {
    return false;
  }
}

export function saveSchedulesOpen(threadId: string, open: boolean) {
  try {
    if (open) localStorage.setItem(key(threadId), "1");
    else localStorage.removeItem(key(threadId));
  } catch {
    // Storage can be denied; the line still toggles, it just opens collapsed.
  }
}
