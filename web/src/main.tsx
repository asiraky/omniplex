import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { App } from "./App";
import { ThemeProvider } from "./components/ThemeProvider";
import { TooltipProvider } from "./components/ui/tooltip";
import { registerServiceWorker } from "./lib/threadLinks";
import { sonner } from "./lib/toast";
import { useChunk } from "./useChunk";

// Toasts only ever report something that happened after load, so the Toaster
// arrives after first paint; see lib/toast.ts.
function Toaster() {
  const { loaded } = useChunk(sonner);
  return (
    loaded && (
      <loaded.Toaster
        position="top-center"
        offset={{ top: "var(--toast-top)" }}
        mobileOffset={{ top: "var(--toast-top)" }}
      />
    )
  );
}

// Push notifications need a worker registered before Settings can subscribe,
// and a tapped notification is routed by it.
registerServiceWorker();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ThemeProvider>
      {/* Tooltips are hints on icon-only controls, so they wait longer than
          the default before appearing and never fire on a touch tap. */}
      <TooltipProvider delayDuration={400}>
        <App />
        {/* Top on a phone keeps toasts clear of the composer and keyboard.
            How far down is --toast-top, in index.css: below whatever header
            is showing, so a toast never sits on its buttons. */}
        <Toaster />
      </TooltipProvider>
    </ThemeProvider>
  </StrictMode>,
);
