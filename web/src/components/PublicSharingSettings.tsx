import { CheckIcon, ExternalLinkIcon } from "lucide-react";
import { useCallback, useEffect, useState, type ReactNode } from "react";

import { SettingsPane } from "~/components/SettingsPane";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { Separator } from "~/components/ui/separator";
import {
  connectPublicSharing,
  disconnectPublicSharing,
  getPublicSharing,
  testPublicSharing,
  type PublicSharing,
} from "~/lib/publicSharing";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

type Busy = "" | "connect" | "test" | "disconnect";

/**
 * Where share links are hosted. Not connected, this machine serves them and
 * they open only on the tailnet. Connected, each share is uploaded to a bucket
 * and Worker on the user's own Cloudflare account, so a link opens for anyone
 * on any device, with this machine off. The pasted token sets that up and is
 * not kept, which is why deleting it all again asks for one.
 */
export function PublicSharingSettings({ onBack }: { onBack?: () => void }) {
  const [info, setInfo] = useState<PublicSharing | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Busy>("");
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setInfo(await getPublicSharing());
    } catch (e) {
      setLoadError(message(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  /** One thing at a time; every control waits while anything is in flight. */
  const run = async (what: Busy, work: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy("");
    }
  };

  let body: ReactNode;
  if (loadError) {
    body = (
      <div className="flex items-center gap-2">
        <p role="alert" className="text-attention-foreground min-w-0 flex-1 text-[12px] break-words">
          {loadError}
        </p>
        <Button variant="outline" onClick={() => void load()}>
          Retry
        </Button>
      </div>
    );
  } else if (!info) {
    body = <p className="text-muted-foreground text-[13px]">Loading…</p>;
  } else if (!info.connected) {
    body = (
      <ConnectForm
        tokenUrl={info.tokenUrl}
        busy={busy}
        onConnect={(token, domain) =>
          run("connect", async () => setInfo(await connectPublicSharing(token, domain)))
        }
      />
    );
  } else {
    body = (
      <Connected
        info={info}
        busy={busy}
        run={run}
        onDisconnect={(token) =>
          run("disconnect", async () => setInfo(await disconnectPublicSharing(token)))
        }
      />
    );
  }

  return (
    <SettingsPane title="Public sharing" onBack={onBack} error={error}>
      {/* The search's anchor is there while loading too, so a pick lands
          before the server has answered. */}
      <div data-setting="public-sharing" className="space-y-5">
        {body}
      </div>
    </SettingsPane>
  );
}

function ConnectForm({
  tokenUrl,
  busy,
  onConnect,
}: {
  tokenUrl: string;
  busy: Busy;
  onConnect: (token: string, domain: string) => Promise<void>;
}) {
  const [token, setToken] = useState("");
  const [domain, setDomain] = useState("");
  const connecting = busy === "connect";

  return (
    <>
      <div className="text-muted-foreground space-y-2 text-[13px] leading-relaxed">
        <p>
          Share links open only on your tailnet for now: on devices signed in to your Tailscale
          network. Connect Cloudflare and they open for anyone you send them to, on any device,
          even with this computer off.
        </p>
        <p>
          Shares are hosted on your own Cloudflare account, in a storage bucket behind a small
          Worker that Omniplex sets up. Cloudflare's free tier is enough.
        </p>
      </div>

      <div className="space-y-2">
        <h3 className="text-[13px] font-medium">1. Create a Cloudflare token</h3>
        <p className="text-muted-foreground text-[12px]">
          Opens Cloudflare with the permissions filled in. Pick the account, create the token and
          copy it.
        </p>
        <Button asChild variant="outline">
          {/* A new tab in a browser; the desktop app sends these to the system browser. */}
          <a href={tokenUrl} target="_blank" rel="noreferrer">
            <ExternalLinkIcon />
            Create a Cloudflare token
          </a>
        </Button>
      </div>

      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (token.trim() && !connecting) void onConnect(token.trim(), domain.trim());
        }}
      >
        <h3 className="text-[13px] font-medium">2. Paste it here</h3>
        <div className="space-y-1.5">
          <Label htmlFor="settings-cloudflare-token">API token</Label>
          <Input
            id="settings-cloudflare-token"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={token}
            disabled={connecting}
            onChange={(e) => setToken(e.target.value)}
            className="font-mono md:text-[12px]"
          />
          <p className="text-muted-foreground text-[11px]">
            Used once to set things up, then thrown away.
          </p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="settings-public-sharing-domain">Custom domain (optional)</Label>
          <Input
            id="settings-public-sharing-domain"
            inputMode="url"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder="share.example.com"
            value={domain}
            disabled={connecting}
            onChange={(e) => setDomain(e.target.value)}
            className="font-mono md:text-[12px]"
          />
          <p className="text-muted-foreground text-[11px]">
            Must be a domain on the same Cloudflare account. Leave it empty for a free workers.dev
            address.
          </p>
        </div>
        <div className="space-y-1.5">
          <Button type="submit" disabled={connecting || !token.trim()}>
            {connecting ? "Setting up…" : "Connect Cloudflare"}
          </Button>
          {connecting && (
            <p role="status" className="text-muted-foreground text-[11px]">
              Creating the bucket and the Worker. This takes 10 to 20 seconds.
            </p>
          )}
        </div>
      </form>
    </>
  );
}

function Connected({
  info,
  busy,
  run,
  onDisconnect,
}: {
  info: PublicSharing;
  busy: Busy;
  run: (what: Busy, work: () => Promise<void>) => Promise<void>;
  onDisconnect: (token: string) => Promise<void>;
}) {
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [wipe, setWipe] = useState(false);
  const [token, setToken] = useState("");

  // The test's own failure is its result, not an error for the whole pane.
  const runTest = () =>
    run("test", async () => {
      setTest(null);
      try {
        await testPublicSharing();
        setTest({ ok: true, text: "Working. The Worker answered and accepts uploads." });
      } catch (e) {
        setTest({ ok: false, text: message(e) });
      }
    });

  const canDisconnect = busy === "" && (!wipe || token.trim() !== "");

  return (
    <>
      <div className="space-y-2">
        <p className="flex items-center gap-1.5 text-[13px] font-medium">
          <CheckIcon className="text-success size-4 shrink-0" />
          Connected to Cloudflare
        </p>
        <p className="text-muted-foreground text-[12px]">
          New share links open for anyone with the link, for 7 days.
        </p>
        <div className="space-y-1">
          <p className="text-muted-foreground text-[11.5px]">Links start with</p>
          <p className="font-mono text-[12px] break-all">{info.url}</p>
        </div>
        {info.domain && (
          <div className="space-y-1">
            <p className="text-muted-foreground text-[11.5px]">Custom domain</p>
            <p className="font-mono text-[12px] break-all">{info.domain}</p>
          </div>
        )}
        {info.warning && (
          <p role="status" className="text-attention-foreground text-[12px] break-words">
            {info.warning}
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <Button variant="outline" disabled={busy !== ""} onClick={() => void runTest()}>
          {busy === "test" ? "Testing…" : "Test"}
        </Button>
        {test && (
          <p
            role="status"
            className={
              test.ok
                ? "text-muted-foreground text-[12px]"
                : "text-attention-foreground text-[12px] break-words"
            }
          >
            {test.text}
          </p>
        )}
      </div>

      <Separator />

      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (canDisconnect) void onDisconnect(wipe ? token.trim() : "");
        }}
      >
        <div>
          <h3 className="text-[13px] font-medium">Disconnect</h3>
          <p className="text-muted-foreground text-[12px]">
            New share links go back to opening only on your tailnet.
            {wipe
              ? " Every public link stops working now."
              : " Public links already made keep working until they expire."}
          </p>
        </div>
        <div className="flex items-start gap-2">
          <Checkbox
            id="settings-public-sharing-wipe"
            checked={wipe}
            disabled={busy !== ""}
            onCheckedChange={(v) => setWipe(v === true)}
            className="mt-0.5"
          />
          <Label htmlFor="settings-public-sharing-wipe" className="cursor-pointer text-[13px] font-normal leading-snug">
            Also delete the Worker and bucket on Cloudflare
          </Label>
        </div>
        {wipe && (
          <div className="space-y-1.5">
            <Label htmlFor="settings-public-sharing-wipe-token">API token</Label>
            <Input
              id="settings-public-sharing-wipe-token"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={token}
              disabled={busy !== ""}
              onChange={(e) => setToken(e.target.value)}
              className="font-mono md:text-[12px]"
            />
            <p className="text-muted-foreground text-[11px]">
              The token from setup was not kept, so deleting needs one again.{" "}
              <a
                href={info.tokenUrl}
                target="_blank"
                rel="noreferrer"
                className="text-primary underline underline-offset-4"
              >
                Create a token
              </a>
            </p>
          </div>
        )}
        <Button type="submit" variant="outline" disabled={!canDisconnect}>
          {busy === "disconnect"
            ? wipe
              ? "Deleting…"
              : "Disconnecting…"
            : wipe
              ? "Delete and disconnect"
              : "Disconnect"}
        </Button>
      </form>
    </>
  );
}
