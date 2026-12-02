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

/** The last few lines of what a failure said. */
export function tailLines(s: string | undefined, n: number): string {
  if (!s) return "";
  return s.trimEnd().split("\n").slice(-n).join("\n");
}

/** How much of a failed shell's output its card reads: the end of the file,
    enough for its last few lines, small enough for a phone's link. */
export const FAILED_TAIL_BYTES = 2048;
