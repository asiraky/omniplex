export const WIDTH_KEY = "omniplex.changesWidth";
export const MIN_WIDTH = 320;
const DEFAULT_WIDTH = 460;

/** How wide the user last left the panel beside the chat. */
export function storedPanelWidth() {
  const stored = Number(localStorage.getItem(WIDTH_KEY));
  return Number.isFinite(stored) && stored >= MIN_WIDTH ? stored : DEFAULT_WIDTH;
}
