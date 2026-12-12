import { createContext } from "react";

/**
 * Set over a dialog or sheet taking the place of one already on screen, its
 * placeholder while its code loaded: it is drawn in place, with no entrance.
 */
export const EnteredContext = createContext(false);
