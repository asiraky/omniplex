// The share host: serves Omniplex share snapshots from R2 to anyone with the
// link, and takes uploads and deletes from Omniplex over the admin protocol in
// ../publicshare.go. Go embeds this file and uploads it as is, so it stays one
// dependency-free module.
//
// Bindings: BUCKET (R2), UPLOAD_SECRET (the admin secret).

const ID = /^[A-Za-z0-9_-]{22}$/;
const REV = /^r([1-9][0-9]{0,8})$/;

// Every way a link can fail looks the same, so a 404 tells a stranger nothing
// about whether an ID ever existed.
const DEAD = "This link has expired or is not valid.";

const SANDBOX = "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    let res;
    try {
      res = url.pathname.startsWith("/_admin/")
        ? await admin(request, env, url)
        : await serve(request, env, url);
    } catch (err) {
      console.error(err);
      res = text(500, "Internal error");
    }
    if (request.method === "HEAD" && res.body) {
      await res.body.cancel();
      res = new Response(null, { status: res.status, headers: res.headers });
    }
    // Links are unguessable, but one pasted somewhere public must still not
    // end up in a search index or leak through a Referer.
    const h = res.headers;
    h.set("X-Robots-Tag", "noindex, nofollow");
    h.set("X-Content-Type-Options", "nosniff");
    h.set("Referrer-Policy", "no-referrer");
    return res;
  },
};

// ---- admin ----

async function admin(request, env, url) {
  if (!authorised(request, env)) return text(401, "Unauthorized");
  const parts = url.pathname.slice("/_admin/".length).split("/");
  const method = request.method;

  if (parts.length === 1 && parts[0] === "ping") {
    return method === "GET" ? json({ ok: true }) : text(405, "Method not allowed");
  }
  if (parts[0] !== "shares") return text(404, "Not found");

  if (parts.length === 1) {
    if (method !== "DELETE") return text(405, "Method not allowed");
    await deletePrefix(env.BUCKET, "shares/");
    return empty();
  }

  const id = parts[1];
  if (!ID.test(id)) return text(400, "Bad share ID");
  const base = `shares/${id}/`;

  if (parts.length === 2) {
    if (method !== "DELETE") return text(405, "Method not allowed");
    // The manifest goes first so the link is dead even if deleting the files
    // fails part way.
    await env.BUCKET.delete(base + "manifest.json");
    await deletePrefix(env.BUCKET, base);
    return empty();
  }

  if (parts.length === 3 && parts[2] === "manifest") {
    if (method !== "PUT") return text(405, "Method not allowed");
    let m;
    try {
      m = JSON.parse(await request.text());
    } catch {
      return text(400, "Manifest is not JSON");
    }
    const manifest = validManifest(m);
    if (!manifest) return text(400, "Bad manifest");
    await env.BUCKET.put(base + "manifest.json", JSON.stringify(manifest), {
      httpMetadata: { contentType: "application/json" },
    });
    return empty();
  }

  const rev = REV.exec(parts[2] ?? "");
  if (!rev) return text(400, "Bad revision");
  const revBase = `${base}r${rev[1]}/`;

  if (parts.length === 3) {
    if (method !== "DELETE") return text(405, "Method not allowed");
    await deletePrefix(env.BUCKET, revBase);
    return empty();
  }

  if (method !== "PUT") return text(405, "Method not allowed");
  const path = safePath(parts.slice(3), true);
  if (!path) return text(400, "Bad path");
  // R2 needs a stream of known length; a chunked upload has none, so buffer it.
  const body = request.headers.has("Content-Length") ? request.body : await request.arrayBuffer();
  await env.BUCKET.put(revBase + path, body ?? "", {
    httpMetadata: {
      contentType: request.headers.get("Content-Type") || "application/octet-stream",
    },
  });
  return empty();
}

function authorised(request, env) {
  const secret = env.UPLOAD_SECRET;
  // An unset secret must not mean "Bearer " gets in.
  if (!secret) return false;
  const auth = request.headers.get("Authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return false;
  return sameBytes(auth.slice("Bearer ".length), secret);
}

// sameBytes compares without stopping at the first difference, so response
// time does not give the secret away a byte at a time. Only its length leaks.
function sameBytes(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  if (x.byteLength !== y.byteLength) return false;
  if (crypto.subtle?.timingSafeEqual) return crypto.subtle.timingSafeEqual(x, y);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function validManifest(m) {
  if (!m || typeof m !== "object") return null;
  if (m.v !== 1) return null;
  if (!Number.isInteger(m.rev) || m.rev < 1) return null;
  if (typeof m.entry !== "string") return null;
  const entry = safePath(m.entry.split("/"), false);
  if (!entry) return null;
  if (typeof m.expiresAt !== "number" || !Number.isFinite(m.expiresAt)) return null;
  return { v: 1, rev: m.rev, entry, expiresAt: m.expiresAt };
}

// safePath checks a path's segments and returns the R2 key suffix, or null.
// URL segments arrive escaped and are decoded one at a time, so an escaped
// slash cannot smuggle in a segment that was never checked. Hidden segments
// are refused because nothing Omniplex shares should be one, and refusing them
// means a stray .git or .env can never be served.
function safePath(segments, escaped) {
  const out = [];
  for (let s of segments) {
    if (escaped) {
      try {
        s = decodeURIComponent(s);
      } catch {
        return null;
      }
    }
    if (s === "" || s.startsWith(".") || /[/\\\0]/.test(s)) return null;
    out.push(s);
  }
  return out.length ? out.join("/") : null;
}

// deletePrefix deletes every key under prefix, a page at a time. A list page
// is at most 1000 keys, which is also the most one delete takes.
async function deletePrefix(bucket, prefix) {
  let cursor;
  do {
    const page = await bucket.list({ prefix, cursor });
    if (page.objects.length) await bucket.delete(page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

// ---- public ----

async function serve(request, env, url) {
  const method = request.method;
  if (method !== "GET" && method !== "HEAD") return dead();

  if (url.pathname === "/robots.txt") {
    return text(200, "User-agent: *\nDisallow: /\n");
  }

  const parts = url.pathname.slice(1).split("/");
  const id = parts[0];
  if (!ID.test(id)) return dead();

  const manifest = await liveManifest(env.BUCKET, id);
  if (!manifest) return dead();

  const rest = parts.slice(1);
  if (rest.length === 0 || (rest.length === 1 && rest[0] === "")) {
    const entry = manifest.entry.split("/").map(encodeURIComponent).join("/");
    return redirect(`/${id}/${entry}${url.search}`);
  }

  const folder = rest[rest.length - 1] === "";
  const path = safePath(folder ? [...rest.slice(0, -1), "index.html"] : rest, true);
  if (!path) return dead();
  const key = `shares/${id}/r${manifest.rev}/${path}`;

  const res = await file(request, env.BUCKET, key);
  if (res) return res;
  // A folder asked for without its trailing slash: send the browser to the
  // slash form, so the index page's relative URLs resolve inside the folder.
  if (!folder && (await env.BUCKET.head(key + "/index.html"))) {
    return redirect(`${url.pathname}/${url.search}`);
  }
  return dead();
}

async function liveManifest(bucket, id) {
  const obj = await bucket.get(`shares/${id}/manifest.json`);
  if (!obj) return null;
  let m;
  try {
    m = await obj.json();
  } catch {
    return null;
  }
  if (!validManifest(m) || Date.now() > m.expiresAt) return null;
  return m;
}

// file serves one stored object, or returns null when there is none. R2
// evaluates If-None-Match and Range itself; a failed precondition comes back
// as an object without a body.
async function file(request, bucket, key) {
  const ranged = request.method === "GET" && request.headers.has("Range");
  let obj;
  try {
    obj = await bucket.get(key, {
      onlyIf: request.headers,
      ...(ranged ? { range: request.headers } : {}),
    });
  } catch (err) {
    // R2 throws on a range it cannot satisfy.
    if (!ranged) throw err;
    const head = await bucket.head(key);
    if (!head) return null;
    return new Response(null, {
      status: 416,
      headers: { "Content-Range": `bytes */${head.size}` },
    });
  }
  if (!obj) return null;

  const h = new Headers();
  obj.writeHttpMetadata(h);
  if (!h.has("Content-Type")) h.set("Content-Type", "application/octet-stream");
  h.set("ETag", obj.httpEtag);
  // A link's files change when the share is updated; revalidating costs a 304.
  h.set("Cache-Control", "private, no-cache");
  h.set("Accept-Ranges", "bytes");
  // The page runs in an opaque origin (the sandbox below), so its fetches of
  // its own files are cross-origin. The link is the whole credential and no
  // cookie rides along, so any origin may read what the link already gives.
  h.set("Access-Control-Allow-Origin", "*");
  if (active(h.get("Content-Type"))) h.set("Content-Security-Policy", SANDBOX);

  if (!("body" in obj)) {
    const conditional = request.headers.has("If-None-Match") || request.headers.has("If-Modified-Since");
    return new Response(null, { status: conditional ? 304 : 412, headers: h });
  }

  let status = 200;
  let length = obj.size;
  if (ranged && obj.range) {
    const { offset, length: len } = resolveRange(obj.range, obj.size);
    status = 206;
    length = len;
    h.set("Content-Range", `bytes ${offset}-${offset + len - 1}/${obj.size}`);
  }
  // Set by hand so a HEAD, whose body is dropped, still reports the size.
  h.set("Content-Length", String(length));
  return new Response(obj.body, { status, headers: h });
}

// resolveRange turns what R2 reports it served (offset/length, or a suffix)
// into a concrete span.
function resolveRange(range, size) {
  if ("suffix" in range && range.suffix !== undefined) {
    const length = Math.min(range.suffix, size);
    return { offset: size - length, length };
  }
  const offset = range.offset ?? 0;
  return { offset, length: range.length ?? size - offset };
}

// active is what a browser would run script in if it opened it: HTML, SVG,
// XML. Same list as activeContent in internal/server/artefacts.go.
function active(contentType) {
  const mt = (contentType ?? "").split(";")[0].trim().toLowerCase();
  return (
    mt === "text/html" ||
    mt === "application/xhtml+xml" ||
    mt === "image/svg+xml" ||
    mt.endsWith("+xml") ||
    mt === "text/xml" ||
    mt === "application/xml"
  );
}

// ---- responses ----

function dead() {
  return new Response(DEAD, {
    status: 404,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function redirect(location) {
  return new Response(null, {
    status: 302,
    headers: { Location: location, "Cache-Control": "private, no-cache" },
  });
}

function text(status, body) {
  return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

function json(value) {
  return new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
}

function empty() {
  return new Response(null, { status: 204 });
}
