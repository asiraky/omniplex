/**
 * A Radix `onInteractOutside` that leaves its sheet or dialog open for a press
 * on a toast. Toasts sit above every modal and take presses through one
 * (index.css), so dismissing a toast over the phone's open sidebar does not
 * also throw the sidebar away. ui/sheet and ui/dialog pass every caller's
 * handler through this.
 *
 * Kept out of lib/toast, which tests replace wholesale with a mock.
 */
export function keepOpenForToasts<E extends Event>(handler?: (e: E) => void): (e: E) => void {
  return (e) => {
    if (e.target instanceof Element && e.target.closest("[data-sonner-toaster]")) {
      e.preventDefault();
      return;
    }
    handler?.(e);
  };
}
