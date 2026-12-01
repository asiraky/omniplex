import {
  CircleCheckIcon,
  InfoIcon,
  Loader2Icon,
  OctagonXIcon,
  TriangleAlertIcon,
} from "lucide-react"
import { useEffect } from "react"
import { Toaster as Sonner, type ToasterProps } from "sonner"

import { useTheme } from "~/lib/theme"

/**
 * Sonner will not start a swipe while any text on the page is selected: it
 * reads a selection as the user picking out the toast's words. With the toast
 * itself unselectable (index.css), a selection left anywhere else, a line of
 * the transcript copied a minute ago, would make every drag on a toast do
 * nothing. Pressing a toast is not a selection gesture, so it clears one, as a
 * press on any ordinary text would. A press on one of its buttons is a click,
 * not a drag, and leaves the selection alone.
 */
function clearSelectionForSwipe(event: Pick<PointerEvent, "target">) {
  if (!(event.target instanceof Element)) return
  if (!event.target.closest("[data-sonner-toast]")) return
  if (event.target.closest("button")) return
  const selection = window.getSelection()
  if (selection && selection.toString().length > 0) selection.removeAllRanges()
}

const Toaster = ({ ...props }: ToasterProps) => {
  // Upstream reads next-themes here. omniplex owns its own theme, so it reads that
  // instead — same three values, one less dependency.
  const { theme } = useTheme()

  // Capture on the document runs before React's own listener on the root, so
  // the selection is gone by the time sonner's pointerdown handler looks.
  useEffect(() => {
    document.addEventListener("pointerdown", clearSelectionForSwipe, true)
    return () => document.removeEventListener("pointerdown", clearSelectionForSwipe, true)
  }, [])

  return (
    <Sonner
      theme={theme as ToasterProps["theme"]}
      className="toaster group"
      // Every toast can be closed with a tap or a click, not only a swipe.
      closeButton
      // Sonner's default for a top toast is up only, so the sideways flick a
      // thumb makes on a phone was damped and snapped back. Any way but down,
      // toward the content the toast is covering.
      swipeDirections={["top", "left", "right"]}
      toastOptions={{ classNames: { closeButton: "hit-44" } }}
      icons={{
        success: <CircleCheckIcon className="size-4" />,
        info: <InfoIcon className="size-4" />,
        warning: <TriangleAlertIcon className="size-4" />,
        error: <OctagonXIcon className="size-4" />,
        loading: <Loader2Icon className="spin-icon size-4" />,
      }}
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          "--border-radius": "var(--radius)",
        } as React.CSSProperties
      }
      {...props}
    />
  )
}

export { Toaster }
