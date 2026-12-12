import { useEffect, useState } from "react";

import { ALERT_SOUND_KEY, alertSoundOn, storeAlertSound } from "./alertSound";

// Apart from alertSound.ts, which is in the first load: only Settings needs this.

// Every mounted switch moves together, including ones in other tabs.
const listeners = new Set<(on: boolean) => void>();

function broadcast(on: boolean) {
  for (const listener of listeners) listener(on);
}

/** The stored preference, and a setter that persists it. */
export function useAlertSound(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(alertSoundOn);

  useEffect(() => {
    listeners.add(setOn);
    const onStorage = (e: StorageEvent) => {
      if (e.key === ALERT_SOUND_KEY) setOn(alertSoundOn());
    };
    window.addEventListener("storage", onStorage);
    return () => {
      listeners.delete(setOn);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  return [
    on,
    (next: boolean) => {
      storeAlertSound(next);
      broadcast(next);
    },
  ];
}
