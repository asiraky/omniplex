import { useEffect, useState } from "react";

/**
 * A yes/no preference kept on this device. For how something reads —
 * wrapped or not, split or unified — which is a property of the screen you are
 * reading on, not of a thread or a project, so ticking one once should hold
 * everywhere: the same call theme and sidebar width already make.
 */
export interface Pref {
  key: string;
  fallback: boolean;
  // Every mounted reader moves together, including ones in other tabs, so a
  // toggle never disagrees with what it controls on the same screen.
  listeners: Set<(value: boolean) => void>;
  // A choice storage refused to keep. It holds for this page and outranks
  // storage, so a reader mounted after a failed write agrees with the rest.
  unsaved?: boolean;
  set: (value: boolean) => void;
}

export function pref(key: string, fallback: boolean): Pref {
  const p: Pref = {
    key,
    fallback,
    listeners: new Set(),
    set: (value) => {
      try {
        localStorage.setItem(key, value ? "1" : "0");
        p.unsaved = undefined;
      } catch {
        // Not persisted. The choice still applies for this page.
        p.unsaved = value;
      }
      for (const listener of p.listeners) listener(value);
    },
  };
  return p;
}

function read(p: Pref): boolean {
  if (p.unsaved !== undefined) return p.unsaved;
  try {
    const raw = localStorage.getItem(p.key);
    return raw === null ? p.fallback : raw === "1";
  } catch {
    // Storage blocked (Safari private mode). The preference is not worth
    // failing a render over — this page just gets the default.
    return p.fallback;
  }
}

export function useBoolPref(p: Pref): [boolean, (value: boolean) => void] {
  const [value, setValue] = useState(() => read(p));

  useEffect(() => {
    p.listeners.add(setValue);
    // A set between this reader's render and now reached no listener of its.
    setValue(read(p));
    const onStorage = (e: StorageEvent) => {
      // A null key is another tab clearing storage outright. Either way that
      // tab's write is newer than a choice this page could not save.
      if (e.key === p.key || e.key === null) {
        p.unsaved = undefined;
        setValue(read(p));
      }
    };
    window.addEventListener("storage", onStorage);
    return () => {
      p.listeners.delete(setValue);
      window.removeEventListener("storage", onStorage);
    };
  }, [p]);

  return [value, p.set];
}
