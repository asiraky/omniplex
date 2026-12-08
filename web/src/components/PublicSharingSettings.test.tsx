// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { render } from "~/test/harness";

import { PublicSharingSettings } from "./PublicSharingSettings";

const TOKEN_URL = "https://dash.cloudflare.com/profile/api-tokens?x=1";
const off = { connected: false, url: "", domain: "", tokenUrl: TOKEN_URL };
const on = { connected: true, url: "https://omniplex-share.me.workers.dev", domain: "", tokenUrl: TOKEN_URL };

type Reply = { status?: number; body: unknown };

/** The /api/public-sharing routes, answering each method and path from
    `replies`, and recording every request with its JSON body. */
function server(start: unknown, replies: Record<string, Reply> = {}) {
  const requests: { method: string; path: string; body: unknown }[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    requests.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const r = method === "GET" ? { body: start } : replies[`${method} ${path}`];
    if (!r) return new Response(JSON.stringify({ error: `no route ${method} ${path}` }), { status: 404 });
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  });
  vi.stubGlobal("fetch", fetch);
  return requests.filter.bind(requests);
}

const writes = (filter: ReturnType<typeof server>) => filter((r) => r.method !== "GET");

afterEach(() => vi.unstubAllGlobals());

describe("connecting", () => {
  it("sends the token and domain, then shows where links live and any warning", async () => {
    const reqs = server(off, {
      "POST /api/public-sharing": {
        body: { ...on, domain: "share.example.com", url: "https://share.example.com", warning: "Links may take a minute to start working." },
      },
    });
    render(<PublicSharingSettings />);

    expect((await screen.findByRole("link", { name: /Create a Cloudflare token/ })).getAttribute("href")).toBe(TOKEN_URL);
    const connect = screen.getByRole("button", { name: "Connect Cloudflare" }) as HTMLButtonElement;
    expect(connect.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: " cf-token\n" } });
    fireEvent.change(screen.getByLabelText("Custom domain (optional)"), { target: { value: "share.example.com " } });
    fireEvent.click(connect);

    expect(await screen.findByText("Connected to Cloudflare")).toBeTruthy();
    expect(writes(reqs)).toEqual([
      { method: "POST", path: "/api/public-sharing", body: { token: "cf-token", domain: "share.example.com" } },
    ]);
    expect(screen.getByText("https://share.example.com")).toBeTruthy();
    expect(screen.getByText("Links may take a minute to start working.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the form and shows Cloudflare's reason when connecting fails", async () => {
    server(off, {
      "POST /api/public-sharing": { status: 400, body: { error: "The token cannot edit Workers on this account." } },
    });
    render(<PublicSharingSettings />);
    fireEvent.change(await screen.findByLabelText("API token"), { target: { value: "bad" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect Cloudflare" }));

    expect((await screen.findByRole("alert")).textContent).toBe("The token cannot edit Workers on this account.");
    expect((screen.getByLabelText("API token") as HTMLInputElement).value).toBe("bad");
    expect(screen.queryByText("Connected to Cloudflare")).toBeNull();
  });

  it("says it is setting up while Cloudflare works", async () => {
    let answer!: (r: Response) => void;
    server(off);
    const base = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) =>
      init?.method === "POST" ? new Promise<Response>((r) => (answer = r)) : base(input, init),
    );
    render(<PublicSharingSettings />);
    fireEvent.change(await screen.findByLabelText("API token"), { target: { value: "t" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect Cloudflare" }));

    expect(((await screen.findByRole("button", { name: "Setting up…" })) as HTMLButtonElement).disabled).toBe(true);
    answer(new Response(JSON.stringify(on)));
    expect(await screen.findByText("Connected to Cloudflare")).toBeTruthy();
  });
});

describe("connected", () => {
  it("tests the Worker and shows either answer", async () => {
    server(on, { "POST /api/public-sharing/test": { body: { ok: true } } });
    render(<PublicSharingSettings />);
    fireEvent.click(await screen.findByRole("button", { name: "Test" }));
    expect((await screen.findByRole("status")).textContent).toMatch(/^Working/);

    server(on, { "POST /api/public-sharing/test": { status: 502, body: { error: "The Worker refused the secret." } } });
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("The Worker refused the secret."));
    // A failed test is its own result, not an error for the whole pane.
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("disconnects without a token, leaving Cloudflare alone", async () => {
    const reqs = server(on, { "DELETE /api/public-sharing": { body: off } });
    render(<PublicSharingSettings />);
    expect(await screen.findByText(/keep working until they expire/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));

    expect(await screen.findByRole("button", { name: "Connect Cloudflare" })).toBeTruthy();
    expect(writes(reqs)).toEqual([{ method: "DELETE", path: "/api/public-sharing", body: {} }]);
  });

  it("asks for a token to delete the Worker and bucket, and sends it", async () => {
    const reqs = server(on, { "DELETE /api/public-sharing": { body: off } });
    render(<PublicSharingSettings />);
    fireEvent.click(await screen.findByRole("checkbox", { name: "Also delete the Worker and bucket on Cloudflare" }));

    const go = screen.getByRole("button", { name: "Delete and disconnect" }) as HTMLButtonElement;
    expect(go.disabled).toBe(true);
    expect(screen.getByText(/Every public link stops working now/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "cf-again " } });
    fireEvent.click(go);

    expect(await screen.findByRole("button", { name: "Connect Cloudflare" })).toBeTruthy();
    expect(writes(reqs)).toEqual([{ method: "DELETE", path: "/api/public-sharing", body: { token: "cf-again" } }]);
  });

  it("stays connected and says why when deleting on Cloudflare fails", async () => {
    server(on, { "DELETE /api/public-sharing": { status: 502, body: { error: "Cloudflare: bucket not empty" } } });
    render(<PublicSharingSettings />);
    fireEvent.click(await screen.findByRole("checkbox", { name: "Also delete the Worker and bucket on Cloudflare" }));
    fireEvent.change(screen.getByLabelText("API token"), { target: { value: "t" } });
    fireEvent.click(screen.getByRole("button", { name: "Delete and disconnect" }));

    expect((await screen.findByRole("alert")).textContent).toBe("Cloudflare: bucket not empty");
    expect(screen.getByText("Connected to Cloudflare")).toBeTruthy();
  });
});
