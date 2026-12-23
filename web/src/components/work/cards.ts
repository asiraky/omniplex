import type { PendingPermission } from "~/protocol";

export const btnClass = (phone: boolean) => (phone ? "h-11 flex-1 text-[13px]" : "h-7 px-2.5 text-[12px] md:h-7");

/** The first option of each kind a permission offers: what Approve and Deny
    send. Anything else it offers is on the full prompt. */
export function approveDeny(request: PendingPermission) {
  return {
    approve: request.options.find((o) => o.kind.startsWith("allow")),
    deny: request.options.find((o) => !o.kind.startsWith("allow")),
  };
}
