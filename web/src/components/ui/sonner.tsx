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
 * How far a press on a toast travels before sonner sees it move. Sonner picks
 * the swipe's axis from the first pixel or two of movement and ignores the
 * other axis for the rest of the gesture, so a thumb that wobbles sideways
 * before sweeping up locked to "sideways", moved a few pixels, and snapped
 * back. Holding the first few moves back makes the axis the gesture's own.
 */
const AXIS_SLOP_PX = 10

/** A primary press on the body of a toast that can be swiped away. */
function isSwipeablePress(e: PointerEvent): boolean {
  if (e.button !== 0 || !(e.target instanceof Element)) return false
  const toast = e.target.closest("[data-sonner-toast]")
  if (!toast || toast.getAttribute("data-dismissible") === "false") return false
  // A press on one of its buttons is a click, which sonner never swipes.
  return !e.target.closest("button")
}

/**
 * Pressing a toast starts a swipe, and these listeners clear its way. They
 * capture on the document, so each runs before sonner's own handlers, which
 * React attaches further down at the app root.
 */
function useSwipeGuard() {
  useEffect(() => {
    const starts = new Map<number, { x: number; y: number }>()

    const down = (e: PointerEvent) => {
      if (!isSwipeablePress(e)) return
      starts.set(e.pointerId, { x: e.clientX, y: e.clientY })
      // Sonner drops every move while any text on the page is selected,
      // reading it as someone picking out the toast's words. The toast's own
      // text cannot be selected (index.css), so a selection here is a stale
      // one elsewhere, and a press on ordinary text would clear it too.
      const selection = window.getSelection()
      if (selection && selection.toString().length > 0) selection.removeAllRanges()
    }

    const move = (e: PointerEvent) => {
      const start = starts.get(e.pointerId)
      if (!start) return
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < AXIS_SLOP_PX) {
        e.stopPropagation()
        return
      }
      starts.delete(e.pointerId)
    }

    const end = (e: PointerEvent) => starts.delete(e.pointerId)

    document.addEventListener("pointerdown", down, true)
    document.addEventListener("pointermove", move, true)
    document.addEventListener("pointerup", end, true)
    document.addEventListener("pointercancel", end, true)
    return () => {
      document.removeEventListener("pointerdown", down, true)
      document.removeEventListener("pointermove", move, true)
      document.removeEventListener("pointerup", end, true)
      document.removeEventListener("pointercancel", end, true)
    }
  }, [])
}

const Toaster = ({ ...props }: ToasterProps) => {
  // Upstream reads next-themes here. omniplex owns its own theme, so it reads that
  // instead — same three values, one less dependency.
  const { theme } = useTheme()

  useSwipeGuard()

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
export { toast } from "sonner"
