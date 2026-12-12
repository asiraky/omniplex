import { chunk } from "~/lib/chunk";

import { loadAttachments } from "./composerStorage";
import { NEW_THREAD } from "./threadKeys";

/** Where a new thread's files are kept on the device (draftFileStore.ts). Most
    visits attach none, so the code stays out of the first load. */
export const draftFiles = chunk(() => import("./draftFileStore").then((m) => m.draftFileStore));

/** How long a reload waits for files still being stored. */
export const SETTLE_MS = 10_000;

/** Reloads, once a new thread's files are stored or have taken too long. */
export function reload() {
  const go = () => location.reload();
  if (!loadAttachments()[NEW_THREAD]) return go();
  setTimeout(go, SETTLE_MS);
  void draftFiles.load().then((store) => store?.settled()).then(go);
}
