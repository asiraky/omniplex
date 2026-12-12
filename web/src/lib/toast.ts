import type { toast as sonnerToast } from "sonner";

import { chunk } from "./chunk";

// Sonner is a toast library plus its stylesheet as a string, and nothing it
// does is needed for first paint: every toast reports something that happened
// after load, a failure or a thread in the background changing. So it loads
// after first paint rather than with the app, and a toast raised before it has
// arrived waits for it. The Toaster in main.tsx is the same chunk: if its own
// fetch failed, the next toast to get through puts it on screen. Sonner
// replays the toasts it already holds to a Toaster that subscribes late, so
// none are lost.
export const sonner = chunk(() => import("~/components/ui/sonner"));

type Args = Parameters<(typeof sonnerToast)["message"]>;

const later =
  (kind: "success" | "info" | "warning" | "error") =>
  (...args: Args) =>
    void sonner.load().then((m) => m?.toast[kind](...args));

export const toast = {
  success: later("success"),
  info: later("info"),
  warning: later("warning"),
  error: later("error"),
  /** Takes down the toast raised with this id. */
  dismiss: (id: string) => void sonner.load().then((m) => m?.toast.dismiss(id)),
};
