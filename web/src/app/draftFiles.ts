import { chunk } from "~/lib/chunk";

/** Where a new thread's files are kept on the device (draftFileStore.ts). Most
    visits attach none, so the code stays out of the first load. */
export const draftFiles = chunk(() => import("./draftFileStore").then((m) => m.draftFileStore));

/** Reloads, once the files being kept for a draft are down. */
export function reload() {
  const store = draftFiles.get();
  if (store) void store.settled().then(() => location.reload());
  else location.reload();
}
