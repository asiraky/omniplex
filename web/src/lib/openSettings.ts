import { createContext, useContext } from "react";

import type { SettingsSection } from "~/components/SettingsScreen";

/**
 * Opens Settings at a section, for a control deep in the thread view that
 * points the user at a setting. App provides it; null where there is no
 * Settings to open, and the control says where to go instead.
 */
export const OpenSettingsContext = createContext<((at: SettingsSection) => void) | null>(null);

export function useOpenSettings() {
  return useContext(OpenSettingsContext);
}
