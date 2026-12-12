import {
  CheckIcon,
  CodeIcon,
  CopyIcon,
  DownloadIcon,
  EllipsisIcon,
  EyeIcon,
  ExternalLinkIcon,
  FolderIcon,
  GlobeIcon,
  Share2Icon,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { ChunkFallback } from "~/components/ChunkFallback";
import { onDemand } from "~/components/onDemand";
import { useArtefactText } from "~/components/artefacts/artefactText";
import { TypeBadge } from "~/components/artefacts/ArtefactTile";
import { usePreview } from "~/components/artefacts/usePreview";
import {
  CodeView,
  CsvView,
  FallbackView,
  Failure,
  ImageView,
  JsonView,
  Loading,
  MarkdownView,
  MediaView,
  PdfView,
} from "~/components/artefacts/viewers";
import { IconButton } from "~/components/IconButton";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import {
  delimiterFor,
  hasSourceView,
  getShare,
  HttpError,
  loadViewMode,
  rawUrl,
  readsText,
  retoken,
  saveViewMode,
  share,
  unshare,
  viewerFor,
  type Artefact,
  type ShareLink,
  type ShareState,
  type ViewerKind,
  type ViewMode,
} from "~/lib/artefacts";
import { useCopy } from "~/lib/clipboard";
import { useOpenSettings } from "~/lib/openSettings";
import { formatAge } from "~/lib/usageFormat";
import { cn } from "~/lib/utils";
import { useNow } from "~/useNow";

// The browser chrome, its console and its device frames are only wanted once
// an HTML artefact is on screen.
const MiniBrowser = onDemand(
  () => import("~/components/artefacts/MiniBrowser").then((m) => m.default),
  (load) => <ChunkFallback {...load} what="the preview" className="h-full p-6 text-sm" />,
);

/** Preview or source for this kind of file, remembered per kind. */
function useViewMode(kind: ViewerKind): [ViewMode, (mode: ViewMode) => void] {
  const [chosen, setChosen] = useState<{ kind: ViewerKind; mode: ViewMode }>(() => ({ kind, mode: loadViewMode(kind) }));
  const mode = chosen.kind === kind ? chosen.mode : loadViewMode(kind);
  const set = useCallback(
    (next: ViewMode) => {
      saveViewMode(kind, next);
      setChosen({ kind, mode: next });
    },
    [kind],
  );
  return [hasSourceView(kind) ? mode : "preview", set];
}

/**
 * One artefact in the panel: the file as it is on disk now, the ways out of
 * the app (download, a new tab, a share link), and where it lives.
 */
export function ArtefactSurface({ threadId, artefact: a }: { threadId: string; artefact: Artefact }) {
  const kind: ViewerKind = viewerFor(a.entry, a.mediaType);
  const [mode, setMode] = useViewMode(kind);
  const raw = rawUrl(threadId, a.id, a.entry, { rev: a.modifiedAt });
  const download = rawUrl(threadId, a.id, a.entry, { rev: a.modifiedAt, download: true });
  const text = useArtefactText(raw, readsText(kind, mode));
  const preview = usePreview(threadId, a.id, kind === "html");
  // Where the mini browser is, so a new tab opens the page being looked at.
  // Keyed on the revision: when the agent shows the page again, the browser
  // starts over on it.
  const [location, setLocation] = useState<{ key: string; url: string } | null>(null);
  const locationKey = `${a.id}@${a.modifiedAt}`;
  const { copied: pathCopied, copy: copyPath } = useCopy();

  // Flipping preview and source keeps the reader roughly where they were, by
  // proportion: the two are different heights, but a third of the way down
  // one is near a third of the way down the other.
  const scrollRef = useRef<HTMLDivElement>(null);
  const pendingScroll = useRef<number | null>(null);
  const changeMode = (next: ViewMode) => {
    const el = scrollRef.current;
    if (el) {
      const room = el.scrollHeight - el.clientHeight;
      pendingScroll.current = room > 0 ? el.scrollTop / room : 0;
    }
    setMode(next);
  };
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (pendingScroll.current === null || !el || text.status === "loading") return;
    el.scrollTop = pendingScroll.current * (el.scrollHeight - el.clientHeight);
    pendingScroll.current = null;
  }, [mode, text.status]);

  const openUrl =
    kind === "html"
      ? preview.preview
        ? location?.key === locationKey
          ? retoken(location.url, preview.preview.url)
          : preview.preview.url
        : undefined
      : raw;

  const body = (() => {
    if (kind === "html" && mode === "preview") {
      if (preview.error) return <Failure message={preview.error} onRetry={preview.retry} />;
      if (!preview.preview) return <Loading label="Preparing the preview…" />;
      return (
        <MiniBrowser
          key={locationKey}
          title={a.name}
          preview={preview.preview}
          refreshPreview={preview.refresh}
          onLocationChange={(url) => setLocation({ key: locationKey, url })}
        />
      );
    }
    if (kind === "image" || (kind === "svg" && mode === "preview")) return <ImageView src={raw} name={a.name} />;
    if (kind === "audio" || kind === "video") return <MediaView src={raw} kind={kind} />;
    if (kind === "pdf") return <PdfView src={raw} downloadUrl={download} name={a.name} size={a.size} />;
    if (kind === "fallback") {
      return <FallbackView name={a.name} mediaType={a.mediaType} size={a.size} src={raw} downloadUrl={download} />;
    }
    // Everything left reads the file as text.
    if (text.status === "error") return <Failure message={text.error} onRetry={text.retry} />;
    if (text.status !== "ready") return <Loading label={`Reading ${a.entry}…`} />;
    if (mode === "source") return <CodeView text={text.text} truncated={text.truncated} />;
    if (kind === "markdown") return <MarkdownView text={text.text} truncated={text.truncated} />;
    if (kind === "csv") return <CsvView text={text.text} delimiter={delimiterFor(a.entry, a.mediaType)} truncated={text.truncated} />;
    if (kind === "json") return <JsonView text={text.text} truncated={text.truncated} />;
    return <CodeView text={text.text} truncated={text.truncated} />;
  })();

  // Frames and players size to the surface; everything else scrolls in it.
  const fills = (kind === "html" && mode === "preview") || (kind === "csv" && mode === "preview") || kind === "video" || kind === "pdf";

  return (
    <div className="@container flex h-full min-h-0 flex-col">
      {/* One row, so a phone spends its height on the file. The rarer ways
          out, and where the file lives, sit behind the ⋯. */}
      <header className="flex min-w-0 items-center gap-1 border-b py-1 pr-1 pl-2">
        <TypeBadge name={a.entry || a.name} mediaType={a.mediaType} className="hidden size-8 @xs:grid" />
        <Title artefact={a} />
        {hasSourceView(kind) && (
          <div role="radiogroup" aria-label="View" className="bg-muted flex shrink-0 rounded-md p-0.5">
            {(["preview", "source"] as const).map((m) => (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={mode === m}
                aria-label={m === "preview" ? "Preview" : "Source"}
                onClick={() => mode !== m && changeMode(m)}
                className={cn(
                  "focus-visible:ring-ring flex h-9 min-w-9 items-center justify-center gap-1.5 rounded px-2 text-[12px] outline-none focus-visible:ring-2 md:h-7",
                  mode === m ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {m === "preview" ? <EyeIcon className="size-3.5" /> : <CodeIcon className="size-3.5" />}
                <span className="hidden @lg:inline">{m === "preview" ? "Preview" : "Source"}</span>
              </button>
            ))}
          </div>
        )}
        <SharePopover key={a.id} threadId={threadId} artefact={a} />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton label="More" className="size-10 md:size-8">
              <EllipsisIcon />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-[min(20rem,calc(100vw-1rem))]">
            <DropdownMenuLabel className="text-muted-foreground font-mono text-[11px] font-normal break-all">
              {a.path}
            </DropdownMenuLabel>
            <DropdownMenuItem
              className="min-h-11 md:min-h-0"
              onSelect={(e) => {
                // Stay open long enough to say it worked.
                e.preventDefault();
                void copyPath(a.path);
              }}
            >
              {pathCopied ? <CheckIcon /> : <FolderIcon />} {pathCopied ? "Copied" : "Copy path"}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem asChild className="min-h-11 md:min-h-0">
              <a href={download} download={a.files > 1 ? a.entry : a.name}>
                <DownloadIcon /> Download
              </a>
            </DropdownMenuItem>
            <DropdownMenuItem asChild disabled={!openUrl} className="min-h-11 md:min-h-0">
              <a href={openUrl} target="_blank" rel="noopener noreferrer">
                <ExternalLinkIcon /> Open in a new tab
              </a>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>

      <div
        ref={scrollRef}
        className={cn("min-h-0 flex-1", fills ? "overflow-hidden" : "scroll-thin overflow-auto overscroll-contain")}
      >
        {body}
      </div>
    </div>
  );
}

/** The name, and when and why it was last shown. */
function Title({ artefact: a }: { artefact: Artefact }) {
  const now = useNow();
  const detail = [
    formatAge(a.shownAt, now),
    a.source === "upload" ? "uploaded" : "",
    a.files > 1 ? `${a.files} files` : "",
    a.note ?? "",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="flex min-h-10 min-w-0 flex-1 flex-col justify-center px-1 md:min-h-8">
      <span className="truncate text-[13px] leading-tight font-medium" title={a.path}>
        {a.name}
      </span>
      <span className="text-muted-foreground truncate text-[11px] leading-tight" title={a.note}>
        {detail}
      </span>
    </div>
  );
}

/** The system share sheet, where there is one: on a phone that is Messages,
    Slack and the rest, which beats a copied link. */
function canShareNatively(): boolean {
  return typeof navigator !== "undefined" && typeof navigator.share === "function";
}

/**
 * A link to a copy of the artefact taken when it was shared. The file stays
 * in the project and the agent can go on changing it; the link shows those
 * changes only once someone updates it. Nothing is shared until someone asks,
 * so opening the popover only asks whether a link exists.
 *
 * Who can open it depends on Public sharing. Connected, the copy is uploaded
 * to the user's Cloudflare and anyone with the link can open it. Not, this
 * machine serves it and it opens only on the tailnet, which the popover says
 * rather than promising "anyone".
 *
 * Copy and Share use the link already on screen, so they run inside the tap:
 * Safari refuses both the clipboard and the share sheet once a network round
 * trip has come between the tap and the call. That is why making the link and
 * copying it are two taps.
 */
function SharePopover({ threadId, artefact: a }: { threadId: string; artefact: Artefact }) {
  const [open, setOpen] = useState(false);
  // undefined: not asked yet.
  const [state, setState] = useState<ShareState | undefined>(undefined);
  const [busy, setBusy] = useState<"" | "share" | "stop">("");
  const [error, setError] = useState("");
  const openSettings = useOpenSettings();

  useEffect(() => {
    if (!open) return;
    let stale = false;
    getShare(threadId, a.id).then(
      (s) => !stale && setState(s),
      (e: unknown) => !stale && setError(errorMessage(e)),
    );
    return () => {
      stale = true;
    };
  }, [open, threadId, a.id]);

  const now = useNow();
  const link = state?.link;
  const live = link && link.expiresAt > now ? link : null;
  const connected = !!state?.publicSharing;

  const run = async (what: "share" | "stop") => {
    setBusy(what);
    setError("");
    try {
      // Tell the server which kind of link the buttons promised, so a
      // connect or disconnect since the popover asked cannot make the other.
      setState(await (what === "share" ? share(threadId, a.id, connected) : unshare(threadId, a.id)));
    } catch (e) {
      setError(errorMessage(e));
      // Public sharing changed under the popover: ask again so the labels say
      // what Create link or Update link would now make.
      if (e instanceof HttpError && e.status === 409) {
        await getShare(threadId, a.id).then(setState, () => {});
      }
    } finally {
      setBusy("");
    }
  };

  const setUp = () => {
    setOpen(false);
    openSettings?.({ kind: "publicSharing" });
  };

  // Uploading a folder of images on a home connection takes a while, and
  // "Creating…" for half a minute reads as stuck.
  const sharing = connected ? "Uploading…" : live ? "Updating…" : "Creating…";

  const setUpLink = openSettings ? (
    <Button variant="link" className="h-11 justify-start self-start px-0 text-[12px] md:h-auto" onClick={setUp}>
      <GlobeIcon /> Set up public links
    </Button>
  ) : (
    <p className="text-muted-foreground text-[11.5px] leading-snug">
      To send links that open anywhere, set up Settings → Public sharing.
    </p>
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <IconButton label="Share" className="size-10 md:size-8">
          <Share2Icon />
        </IconButton>
      </PopoverTrigger>
      <PopoverContent align="end" className="flex w-[min(20rem,calc(100vw-1rem))] flex-col gap-3 p-3">
        {state === undefined ? (
          !error && <p className="text-muted-foreground text-[12px]">Checking…</p>
        ) : !live ? (
          <>
            <div>
              <p className="text-[13px] font-medium">{connected ? "Share a link" : "Share on your tailnet"}</p>
              <p className="text-muted-foreground text-[11.5px] leading-snug">
                {connected
                  ? "Anyone with the link sees a copy of this as it is now, for 7 days. Changes after that stay here until you update the link."
                  : "The link opens only on devices signed in to your Tailscale network. It shows a copy of this as it is now, for 7 days."}
              </p>
            </div>
            <Button disabled={busy !== ""} onClick={() => void run("share")}>
              <Share2Icon /> {busy === "share" ? sharing : "Create link"}
            </Button>
            {!connected && setUpLink}
          </>
        ) : (
          <SharedLink
            artefact={a}
            link={live}
            connected={connected}
            now={now}
            busy={busy}
            sharing={sharing}
            onRun={(what) => void run(what)}
            setError={setError}
            setUpLink={setUpLink}
          />
        )}
        {error && (
          <p role="alert" className="text-destructive text-[11.5px] break-words">
            {error}
          </p>
        )}
      </PopoverContent>
    </Popover>
  );
}

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The share popover with a live link: who can open it, the link to copy or
    send, and Update link, which with Public sharing connected makes a tailnet
    link public. */
function SharedLink({
  artefact: a,
  link: live,
  connected,
  now,
  busy,
  sharing,
  onRun,
  setError,
  setUpLink,
}: {
  artefact: Artefact;
  link: ShareLink;
  connected: boolean;
  now: number;
  busy: "" | "share" | "stop";
  sharing: string;
  onRun: (what: "share" | "stop") => void;
  setError: (error: string) => void;
  setUpLink: ReactNode;
}) {
  const { copied, copy } = useCopy();
  // Only as good as the last time the file was shown: an edit the agent has
  // not shown yet is not known here, which is why Update link is always there.
  const changed = a.modifiedAt > live.sharedAt;
  // A tailnet link made before Public sharing was connected: Update link
  // uploads it, and that is the thing to do here.
  const makePublic = !live.public && connected;

  const withLink = async (use: (url: string) => Promise<unknown>) => {
    setError("");
    try {
      await use(live.url);
    } catch (e) {
      // Dismissing the share sheet is not an error worth showing.
      if (e instanceof Error && e.name !== "AbortError") setError(e.message);
    }
  };

  return (
    <>
      <div>
        <p className="text-[13px] font-medium">{live.public ? "Shared" : "Shared on your tailnet"}</p>
        <p className="text-muted-foreground text-[11.5px] leading-snug">
          {live.public
            ? "Anyone with the link can open it. "
            : "Only devices signed in to your Tailscale network can open it. "}
          The link shows it as it was {formatAge(live.sharedAt, now)}
          {changed ? ", and it has changed since" : ""}. It works for {timeLeft(live.expiresAt, now)}.
          {makePublic && " Make it public to send it to anyone; the link will change."}
        </p>
      </div>
      <input
        readOnly
        value={live.url}
        aria-label="Share link"
        onFocus={(e) => e.currentTarget.select()}
        className="bg-muted/50 w-full rounded-md border px-2 py-1.5 font-mono text-[16px] md:text-[11px]"
      />
      <div className="flex gap-2">
        <Button
          className="flex-1"
          variant={canShareNatively() || makePublic ? "outline" : "default"}
          onClick={() => void withLink(copy)}
        >
          {copied ? <CheckIcon /> : <CopyIcon />}
          {copied ? "Copied" : "Copy link"}
        </Button>
        {canShareNatively() && (
          <Button
            className="flex-1"
            variant={makePublic ? "outline" : "default"}
            onClick={() => void withLink((url) => navigator.share({ title: a.name, url }))}
          >
            <Share2Icon /> Share…
          </Button>
        )}
      </div>
      <div className="flex gap-2">
        <Button
          className="flex-1"
          variant={changed || makePublic ? "default" : "outline"}
          disabled={busy !== ""}
          onClick={() => onRun("share")}
        >
          {makePublic && busy !== "share" && <GlobeIcon />}
          {busy === "share" ? sharing : makePublic ? "Make public" : "Update link"}
        </Button>
        <Button className="flex-1" variant="ghost" disabled={busy !== ""} onClick={() => onRun("stop")}>
          {busy === "stop" ? "Stopping…" : "Stop sharing"}
        </Button>
      </div>
      {!live.public && !connected && setUpLink}
    </>
  );
}

function timeLeft(expiresAt: number, now: number): string {
  const hours = Math.max(1, Math.round((expiresAt - now) / 3_600_000));
  if (hours < 48) return `${hours} more ${hours === 1 ? "hour" : "hours"}`;
  return `${Math.round(hours / 24)} more days`;
}

export default ArtefactSurface;
