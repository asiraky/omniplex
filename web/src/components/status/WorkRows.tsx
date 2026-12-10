import { LocateIcon } from "lucide-react";

import { Elapsed } from "~/components/Elapsed";
import { IconButton } from "~/components/IconButton";
import { RollupChips } from "~/components/RollupChips";
import { shownInChat } from "~/components/work/actions";
import { beyondItself } from "~/components/work/format";
import { nodeTitle, rowLine, rowSince } from "~/components/work/line";
import { KindIcon, RowDot } from "~/components/work/marks";
import { cn } from "~/lib/utils";
import type { LiveRow, WorkNode } from "~/lib/work";

/**
 * The status panel's running work, one line a row: what it is, what it is
 * doing, how long. A row opens what the Work panel's row opens.
 */
export function WorkRows({
  rows,
  now,
  rootId,
  phone,
  onOpen,
  onShowInChat,
}: {
  rows: LiveRow[];
  now: number;
  rootId: string;
  phone: boolean;
  onOpen: (row: LiveRow) => void;
  onShowInChat: (node: WorkNode) => void;
}) {
  return (
    <ul aria-label="Running work" className="p-px">
      {rows.map((row) => (
        <Row
          key={row.node.id}
          row={row}
          now={now}
          phone={phone}
          onOpen={() => onOpen(row)}
          onShowInChat={shownInChat(row.node, rootId, rootId) ? () => onShowInChat(row.node) : undefined}
        />
      ))}
    </ul>
  );
}

function Row({
  row,
  now,
  phone,
  onOpen,
  onShowInChat,
}: {
  row: LiveRow;
  now: number;
  phone: boolean;
  onOpen: () => void;
  onShowInChat?: () => void;
}) {
  const { node } = row;
  const title = nodeTitle(node);
  const line = rowLine(row, now);
  const mono = node.kind === "shell" || node.kind === "monitor";
  return (
    <li className={cn("flex min-w-0 items-center", phone ? "h-11" : "h-7")}>
      <button
        type="button"
        onClick={onOpen}
        aria-label={`${title}, ${line.text}`}
        className="hover:bg-accent/60 focus-visible:ring-ring flex h-full min-w-0 flex-1 items-center gap-[7px] rounded-[11px] pr-1.5 pl-2.5 text-left text-[12px] whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-inset"
      >
        <RowDot row={row} />
        <KindIcon kind={node.kind} className="-mx-0.5" />
        <span
          className={cn(
            "max-w-[45%] min-w-0 shrink truncate md:max-w-[60%]",
            mono ? "font-mono text-[11.5px]" : "font-medium",
          )}
        >
          {title}
        </span>
        <span
          className={cn(
            "min-w-0 flex-1 shrink-[99] truncate text-[11.5px]",
            line.tone === "warn"
              ? "text-attention-foreground"
              : line.tone === "fail"
                ? "text-destructive"
                : "text-muted-foreground",
          )}
        >
          {line.text}
        </span>
        {node.rollup && <RollupChips rollup={beyondItself(node, node.rollup)} />}
        {row.state !== "failed" && (
          <Elapsed since={rowSince(row)} className="text-muted-foreground shrink-0 font-mono text-[10.5px]" />
        )}
      </button>
      {onShowInChat && (
        <IconButton
          label="Show in chat"
          onClick={onShowInChat}
          className={cn("text-muted-foreground rounded-[11px]", phone ? "size-11" : "size-7 md:size-7")}
        >
          <LocateIcon className="size-3.5" />
        </IconButton>
      )}
    </li>
  );
}
