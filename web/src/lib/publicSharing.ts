// Public sharing: share links hosted on the user's own Cloudflare account, so
// they open for anyone rather than only on the tailnet. Settings connects it
// with a pasted API token; the server keeps only the Worker's URL and the
// secret it uploads with, never the token.

export interface PublicSharing {
  connected: boolean;
  /** The Worker's address links start with, when connected. */
  url: string;
  /** The custom domain it is on; "" for the free workers.dev address. */
  domain: string;
  /** Cloudflare's token page with the permissions set up already. */
  tokenUrl: string;
  /** Connected, but something is not right yet: the new Worker not
      answering, say. Only ever on a connect's reply. */
  warning?: string;
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { credentials: "same-origin", ...init });
  // Every one of these answers JSON. Anything else (a proxy's page, the dev
  // server's SPA fallback) is a failed request, whatever its status.
  const body = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok || body === null) throw new Error(body?.error || `Request failed (${res.status})`);
  return body;
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

const PATH = "/api/public-sharing";

export function getPublicSharing(): Promise<PublicSharing> {
  return call(PATH);
}

/** Sets up the bucket and Worker on the token's account and saves what links
    need. Takes a while: Cloudflare is asked several things in turn. */
export function connectPublicSharing(token: string, domain: string): Promise<PublicSharing> {
  return call(PATH, json("POST", { token, domain }));
}

/** Forgets the connection. With a token, the Worker, its domain, the bucket
    and every public link go first; without one they stay on Cloudflare, and
    links already made keep working until they expire. */
export function disconnectPublicSharing(token = ""): Promise<PublicSharing> {
  return call(PATH, json("DELETE", token ? { token } : {}));
}

/** Asks the Worker whether it answers and takes the upload secret. */
export async function testPublicSharing(): Promise<void> {
  await call<{ ok: boolean }>(`${PATH}/test`, { method: "POST" });
}
