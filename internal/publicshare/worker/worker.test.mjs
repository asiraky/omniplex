// Run with: npm run test:share
import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "./worker.js";

const SECRET = "s3cret-for-tests";
const ID = "AAAAAAAAAAAAAAAAAAAAAA";
const OTHER = "BBBBBBBBBBBBBBBBBBBBBB";
const DEAD = "This link has expired or is not valid.";
const HOUR = 3600_000;

// fakeBucket is the slice of R2 the Worker uses, with the semantics it relies
// on: get honours If-None-Match (returning a body-less object) and a single
// bytes range, list pages by cursor.
function fakeBucket({ pageSize = 1000 } = {}) {
  const store = new Map();
  let etags = 0;
  const meta = (key, v) => ({
    key,
    size: v.bytes.byteLength,
    httpEtag: `"${v.etag}"`,
    writeHttpMetadata(h) {
      if (v.contentType) h.set("Content-Type", v.contentType);
    },
  });
  return {
    store,
    deletes: [],
    async put(key, value, opts = {}) {
      const bytes = value instanceof ReadableStream
        ? new Uint8Array(await new Response(value).arrayBuffer())
        : typeof value === "string"
          ? new TextEncoder().encode(value)
          : new Uint8Array(value);
      store.set(key, { bytes, contentType: opts.httpMetadata?.contentType, etag: `e${++etags}` });
    },
    async head(key) {
      const v = store.get(key);
      return v ? meta(key, v) : null;
    },
    async get(key, opts = {}) {
      const v = store.get(key);
      if (!v) return null;
      const o = meta(key, v);
      const inm = opts.onlyIf instanceof Headers ? opts.onlyIf.get("If-None-Match") : null;
      if (inm && inm === o.httpEtag) return o;
      let bytes = v.bytes;
      const r = opts.range instanceof Headers ? opts.range.get("Range") : null;
      if (r) {
        const [, a, b] = /^bytes=(\d*)-(\d*)$/.exec(r);
        if (a === "") {
          o.range = { suffix: Number(b) };
          bytes = bytes.subarray(bytes.length - Number(b));
        } else {
          const offset = Number(a);
          if (offset >= bytes.length) throw new Error("get: The requested range is not satisfiable (10039)");
          const end = b === "" ? bytes.length : Math.min(Number(b) + 1, bytes.length);
          o.range = { offset, length: end - offset };
          bytes = bytes.subarray(offset, end);
        }
      }
      o.body = new Response(bytes).body;
      o.json = async () => JSON.parse(new TextDecoder().decode(v.bytes));
      return o;
    },
    async delete(keys) {
      for (const k of [].concat(keys)) store.delete(k);
      this.deletes.push([].concat(keys));
    },
    async list({ prefix = "", cursor } = {}) {
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? keys.findIndex((k) => k > cursor) : 0;
      const page = start < 0 ? [] : keys.slice(start, start + pageSize);
      const truncated = start >= 0 && start + pageSize < keys.length;
      return {
        objects: page.map((key) => ({ key })),
        truncated,
        cursor: truncated ? page[page.length - 1] : undefined,
      };
    },
  };
}

function setup(opts) {
  const env = { BUCKET: fakeBucket(opts), UPLOAD_SECRET: SECRET };
  const call = (method, path, { headers = {}, body, auth = SECRET } = {}) => {
    const h = new Headers(headers);
    if (auth !== null) h.set("Authorization", `Bearer ${auth}`);
    return worker.fetch(new Request(`https://share.example${path}`, { method, headers: h, body }), env);
  };
  const get = (path, headers = {}) => call("GET", path, { headers, auth: null });
  const upload = (id, rev, path, body, type) =>
    call("PUT", `/_admin/shares/${id}/r${rev}/${path}`, {
      body,
      headers: type ? { "Content-Type": type } : {},
    });
  const manifest = (id, m) =>
    call("PUT", `/_admin/shares/${id}/manifest`, {
      body: JSON.stringify({ v: 1, rev: 1, entry: "index.html", expiresAt: Date.now() + HOUR, ...m }),
    });
  return { env, call, get, upload, manifest };
}

async function publishSite(s, id = ID, rev = 1, entry = "index.html") {
  assert.equal((await s.upload(id, rev, "index.html", "<h1>hi</h1>", "text/html; charset=utf-8")).status, 204);
  assert.equal((await s.upload(id, rev, "img/dot.png", new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), "image/png")).status, 204);
  assert.equal((await s.upload(id, rev, "docs/index.html", "<p>docs</p>", "text/html")).status, 204);
  assert.equal((await s.manifest(id, { rev, entry })).status, 204);
}

async function assertDead(res) {
  assert.equal(res.status, 404);
  assert.equal(await res.text(), DEAD);
  assert.match(res.headers.get("Content-Type"), /^text\/plain/);
  assert.equal(res.headers.get("X-Robots-Tag"), "noindex, nofollow");
}

test("admin refuses a missing or wrong secret and takes the right one", async () => {
  const s = setup();
  assert.equal((await s.call("GET", "/_admin/ping", { auth: null })).status, 401);
  assert.equal((await s.call("GET", "/_admin/ping", { auth: "wrong" })).status, 401);
  assert.equal((await s.call("GET", "/_admin/ping", { auth: SECRET + "x" })).status, 401);
  assert.equal((await s.call("PUT", `/_admin/shares/${ID}/r1/a.txt`, { auth: "wrong", body: "x" })).status, 401);
  assert.equal(s.env.BUCKET.store.size, 0);
  const ok = await s.call("GET", "/_admin/ping");
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true });
});

test("an unset secret lets nobody in", async () => {
  const s = setup();
  s.env.UPLOAD_SECRET = "";
  assert.equal((await s.call("GET", "/_admin/ping", { auth: "" })).status, 401);
});

test("admin rejects bad IDs, revisions and paths", async () => {
  const s = setup();
  const bad = [
    `/_admin/shares/short/r1/a.txt`,
    `/_admin/shares/${ID}x/r1/a.txt`,
    `/_admin/shares/${ID}/r0/a.txt`,
    `/_admin/shares/${ID}/rx/a.txt`,
    `/_admin/shares/${ID}/r1/.git/config`,
    `/_admin/shares/${ID}/r1/.env`,
    `/_admin/shares/${ID}/r1/a/..%2Fb`,
    `/_admin/shares/${ID}/r1/a%2Fb`,
    `/_admin/shares/${ID}/r1/a%5Cb`,
    `/_admin/shares/${ID}/r1/a%00b`,
    `/_admin/shares/${ID}/r1/a//b`,
    `/_admin/shares/${ID}/r1/a/`,
    `/_admin/shares/${ID}/r1/%E0%A4%A`,
  ];
  for (const p of bad) {
    assert.equal((await s.call("PUT", p, { body: "x" })).status, 400, p);
  }
  assert.equal(s.env.BUCKET.store.size, 0);
});

test("admin rejects bad manifests", async () => {
  const s = setup();
  const bad = [
    { v: 2 },
    { rev: 0 },
    { rev: 1.5 },
    { rev: "1" },
    { entry: "../x.html" },
    { entry: ".hidden/index.html" },
    { entry: "" },
    { entry: "a//b" },
    { entry: 3 },
    { expiresAt: "soon" },
  ];
  for (const m of bad) {
    assert.equal((await s.manifest(ID, m)).status, 400, JSON.stringify(m));
  }
  const notJSON = await s.call("PUT", `/_admin/shares/${ID}/manifest`, { body: "{" });
  assert.equal(notJSON.status, 400);
  assert.equal(s.env.BUCKET.store.size, 0);
});

test("a link is dead until its manifest is uploaded, then serves the files", async () => {
  const s = setup();
  await s.upload(ID, 1, "index.html", "<h1>hi</h1>", "text/html");
  await assertDead(await s.get(`/${ID}/index.html`));
  assert.equal((await s.manifest(ID, {})).status, 204);
  const res = await s.get(`/${ID}/index.html`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "<h1>hi</h1>");
});

test("uploads keep their content type; a missing one is served as octet-stream", async () => {
  const s = setup();
  await s.upload(ID, 1, "a%20b.css", "body{}", "text/css");
  // A string body would get an implicit text/plain; bytes get no type.
  await s.upload(ID, 1, "blob", new Uint8Array([63, 63]));
  await s.manifest(ID, {});
  const css = await s.get(`/${ID}/a%20b.css`);
  assert.equal(css.headers.get("Content-Type"), "text/css");
  assert.equal(await css.text(), "body{}");
  assert.equal((await s.get(`/${ID}/blob`)).headers.get("Content-Type"), "application/octet-stream");
});

test("the bare link redirects to the entry, escaped, keeping the query", async () => {
  const s = setup();
  await s.upload(ID, 1, "my%20report/page%231.html", "x", "text/html");
  await s.manifest(ID, { entry: "my report/page#1.html" });
  for (const p of [`/${ID}`, `/${ID}/`]) {
    const res = await s.get(p + "?a=1");
    assert.equal(res.status, 302, p);
    assert.equal(res.headers.get("Location"), `/${ID}/my%20report/page%231.html?a=1`);
  }
  const res = await s.get(`/${ID}/my%20report/page%231.html`);
  assert.equal(res.status, 200);
});

test("folders serve index.html, and a folder without its slash redirects to it", async () => {
  const s = setup();
  await publishSite(s);
  const res = await s.get(`/${ID}/docs/`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "<p>docs</p>");
  const redir = await s.get(`/${ID}/docs?x=1`);
  assert.equal(redir.status, 302);
  assert.equal(redir.headers.get("Location"), `/${ID}/docs/?x=1`);
  await assertDead(await s.get(`/${ID}/img/`));
  await assertDead(await s.get(`/${ID}/missing.html`));
});

test("an expired link is the same 404 as one that never existed", async () => {
  const s = setup();
  await publishSite(s);
  await s.manifest(ID, { expiresAt: Date.now() - 1 });
  const expired = await s.get(`/${ID}/index.html`);
  const never = await s.get(`/${OTHER}/index.html`);
  await assertDead(expired);
  await assertDead(never);
  assert.deepEqual([...expired.headers], [...never.headers]);
  await assertDead(await s.get(`/${ID}/`));
});

test("the 404 covers the root, other methods, bad IDs and hidden paths", async () => {
  const s = setup();
  await publishSite(s);
  await s.upload(ID, 1, "ok.txt", "x", "text/plain");
  // A hidden file can't be uploaded, so plant one directly to prove it is
  // never served.
  await s.env.BUCKET.put(`shares/${ID}/r1/.env`, "SECRET=1");
  await assertDead(await s.get("/"));
  await assertDead(await s.get("/nope"));
  await assertDead(await s.get(`/${ID}x/index.html`));
  await assertDead(await s.get(`/${ID}/.env`));
  await assertDead(await s.get(`/${ID}/a%2F..%2F.env`));
  await assertDead(await s.call("POST", `/${ID}/index.html`, { auth: null }));
  await assertDead(await s.call("DELETE", `/${ID}/index.html`, { auth: null }));
});

test("robots.txt disallows everything", async () => {
  const s = setup();
  const res = await s.get("/robots.txt");
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "User-agent: *\nDisallow: /\n");
});

test("every response carries noindex, nosniff and no-referrer", async () => {
  const s = setup();
  await publishSite(s);
  const responses = [
    await s.get(`/${ID}/index.html`),
    await s.get(`/${ID}/`),
    await s.get(`/${OTHER}/`),
    await s.get("/robots.txt"),
    await s.call("GET", "/_admin/ping"),
    await s.call("GET", "/_admin/ping", { auth: "no" }),
    await s.call("PUT", `/_admin/shares/bad/r1/x`),
  ];
  for (const res of responses) {
    assert.equal(res.headers.get("X-Robots-Tag"), "noindex, nofollow", String(res.status));
    assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(res.headers.get("Referrer-Policy"), "no-referrer");
  }
});

test("active content is sandboxed; images and text are not", async () => {
  const s = setup();
  await publishSite(s);
  await s.upload(ID, 1, "pic.svg", "<svg/>", "image/svg+xml");
  await s.upload(ID, 1, "feed.xml", "<x/>", "application/atom+xml");
  await s.upload(ID, 1, "notes.txt", "hi", "text/plain");
  for (const p of ["index.html", "pic.svg", "feed.xml"]) {
    const res = await s.get(`/${ID}/${p}`);
    assert.equal(
      res.headers.get("Content-Security-Policy"),
      "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads",
      p,
    );
  }
  for (const p of ["img/dot.png", "notes.txt"]) {
    const res = await s.get(`/${ID}/${p}`);
    assert.equal(res.headers.get("Content-Security-Policy"), null, p);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
    assert.equal(res.headers.get("Cache-Control"), "private, no-cache");
  }
});

test("a matching If-None-Match gets a 304", async () => {
  const s = setup();
  await publishSite(s);
  const first = await s.get(`/${ID}/img/dot.png`);
  const etag = first.headers.get("ETag");
  assert.ok(etag);
  const again = await s.get(`/${ID}/img/dot.png`, { "If-None-Match": etag });
  assert.equal(again.status, 304);
  assert.equal(again.headers.get("ETag"), etag);
  assert.equal(await again.text(), "");
  const stale = await s.get(`/${ID}/img/dot.png`, { "If-None-Match": '"other"' });
  assert.equal(stale.status, 200);
});

test("a range gets a 206 with the right Content-Range", async () => {
  const s = setup();
  await publishSite(s);
  const mid = await s.get(`/${ID}/img/dot.png`, { Range: "bytes=2-4" });
  assert.equal(mid.status, 206);
  assert.equal(mid.headers.get("Content-Range"), "bytes 2-4/10");
  assert.equal(mid.headers.get("Content-Length"), "3");
  assert.deepEqual([...new Uint8Array(await mid.arrayBuffer())], [3, 4, 5]);

  const open = await s.get(`/${ID}/img/dot.png`, { Range: "bytes=7-" });
  assert.equal(open.headers.get("Content-Range"), "bytes 7-9/10");

  const tail = await s.get(`/${ID}/img/dot.png`, { Range: "bytes=-2" });
  assert.equal(tail.status, 206);
  assert.equal(tail.headers.get("Content-Range"), "bytes 8-9/10");
  assert.deepEqual([...new Uint8Array(await tail.arrayBuffer())], [9, 10]);

  const past = await s.get(`/${ID}/img/dot.png`, { Range: "bytes=50-" });
  assert.equal(past.status, 416);
  assert.equal(past.headers.get("Content-Range"), "bytes */10");
});

test("HEAD gets the headers without a body", async () => {
  const s = setup();
  await publishSite(s);
  const res = await s.call("HEAD", `/${ID}/img/dot.png`, { auth: null });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Length"), "10");
  assert.equal(res.headers.get("Content-Type"), "image/png");
  assert.equal(res.body, null);
  const gone = await s.call("HEAD", `/${OTHER}/x`, { auth: null });
  assert.equal(gone.status, 404);
  assert.equal(gone.body, null);
});

test("an update serves the new revision and deleting the old one leaves it intact", async () => {
  const s = setup();
  await publishSite(s, ID, 1);
  await s.upload(ID, 2, "index.html", "<h1>v2</h1>", "text/html");
  await s.upload(ID, 10, "index.html", "<h1>r10</h1>", "text/html");
  await s.manifest(ID, { rev: 2 });
  assert.equal(await (await s.get(`/${ID}/index.html`)).text(), "<h1>v2</h1>");
  assert.equal((await s.call("DELETE", `/_admin/shares/${ID}/r1`)).status, 204);
  const keys = [...s.env.BUCKET.store.keys()].sort();
  // r1 must not take r10 with it.
  assert.deepEqual(keys, [
    `shares/${ID}/manifest.json`,
    `shares/${ID}/r10/index.html`,
    `shares/${ID}/r2/index.html`,
  ]);
  assert.equal(await (await s.get(`/${ID}/index.html`)).text(), "<h1>v2</h1>");
});

test("revoking kills the link and deletes every file, across list pages", async () => {
  const s = setup({ pageSize: 3 });
  await publishSite(s, ID);
  await publishSite(s, OTHER);
  for (let i = 0; i < 7; i++) await s.upload(ID, 1, `f${i}.txt`, "x", "text/plain");
  assert.equal((await s.call("DELETE", `/_admin/shares/${ID}`)).status, 204);
  await assertDead(await s.get(`/${ID}/index.html`));
  await assertDead(await s.get(`/${ID}/`));
  assert.ok([...s.env.BUCKET.store.keys()].every((k) => !k.startsWith(`shares/${ID}/`)));
  // The manifest went first, alone, so the link died before any file did.
  assert.deepEqual(s.env.BUCKET.deletes[0], [`shares/${ID}/manifest.json`]);
  assert.ok(s.env.BUCKET.deletes.length > 2);
  // Another share is untouched.
  assert.equal((await s.get(`/${OTHER}/index.html`)).status, 200);
  // Revoking one that never existed is fine.
  assert.equal((await s.call("DELETE", `/_admin/shares/${ID}`)).status, 204);
});

test("deleting every share empties shares/ only", async () => {
  const s = setup({ pageSize: 2 });
  await publishSite(s, ID);
  await publishSite(s, OTHER);
  await s.env.BUCKET.put("elsewhere/keep", "x");
  assert.equal((await s.call("DELETE", "/_admin/shares")).status, 204);
  assert.deepEqual([...s.env.BUCKET.store.keys()], ["elsewhere/keep"]);
  await assertDead(await s.get(`/${OTHER}/index.html`));
});

test("admin routes take only their own methods", async () => {
  const s = setup();
  assert.equal((await s.call("POST", "/_admin/ping")).status, 405);
  assert.equal((await s.call("GET", "/_admin/shares")).status, 405);
  assert.equal((await s.call("GET", `/_admin/shares/${ID}`)).status, 405);
  assert.equal((await s.call("GET", `/_admin/shares/${ID}/manifest`)).status, 405);
  assert.equal((await s.call("PUT", `/_admin/shares/${ID}/r1`)).status, 405);
  assert.equal((await s.call("GET", `/_admin/shares/${ID}/r1/a.txt`)).status, 405);
  assert.equal((await s.call("GET", "/_admin/other")).status, 404);
});
