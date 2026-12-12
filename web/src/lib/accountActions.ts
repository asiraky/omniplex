import { createContext, useContext } from "react";

/** What can be done about a provider account that cannot run. */
export interface AccountActions {
  /** Open the account's own sign-in over whatever is on screen. */
  signIn: (instanceId: string) => void;
  /** Ask the server to look at every account again. Rejects if it could not. */
  recheck: () => Promise<void> | undefined;
  /** Open Providers settings, for when signing in is not the fix. */
  manage: () => void;
  /** Open adding an account: for this harness, or null to ask which. */
  addAccount: (harnessId: string | null) => void;
}

/**
 * App provides these, so a control that names an account can fix one wherever
 * it is. Null outside the app, and then no action is offered.
 */
export const AccountActionsContext = createContext<AccountActions | null>(null);

export function useAccountActions() {
  return useContext(AccountActionsContext);
}
