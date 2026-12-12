import type { toast as sonnerToast } from "sonner";

import { chunk } from "./chunk";

// Sonner is a toast library plus its stylesheet as a string, and nothing it
// does is needed for first paint: every toast reports something that happened
// after load, a failure or a thread in the background changing. So it loads
// after first paint rather than with the app, and a toast raised before it has
// arrived waits for it, through a failed fetch if need be: the next toast, or the
// Toaster in main.tsx once the browser is back online, asks for the same chunk
// again. Sonner replays the toasts it already holds to a Toaster that
// subscribes late, so none are lost.
export const sonner = chunk(() => import("~/components/ui/sonner"));

function whenIn(act: (toast: typeof sonnerToast) => void) {
  const m = sonner.get();
  if (m) return act(m.toast);
  const off = sonner.subscribe(() => {
    off();
    act(sonner.get()!.toast);
  });
  void sonner.load();
}

type Args = Parameters<(typeof sonnerToast)["message"]>;

const later =
  (kind: "success" | "info" | "warning" | "error") =>
  (...args: Args) =>
    whenIn((toast) => toast[kind](...args));

export const toast = {
  success: later("success"),
  info: later("info"),
  warning: later("warning"),
  error: later("error"),
  /** Takes down the toast raised with this id. */
  dismiss: (id: string) => whenIn((toast) => toast.dismiss(id)),
};
