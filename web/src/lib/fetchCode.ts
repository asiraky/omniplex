// What a dynamic import() runs through in a build, in place of Vite's preload
// helper (see vite.config.ts). Chrome remembers a failed import() for the life
// of the page, even one that failed only on a file it depends on, so once one
// fails no retry can work. Here the files are downloaded first, into the HTTP
// cache, and imported only when all of them are in: a download that fails can
// be asked for again.

/**
 * Why code did not load. "offline": the connection, so asking again can work.
 * "gone": the server does not have it, most often because a new version was
 * deployed since the page loaded, and only a reload helps.
 */
export type CodeFailure = "offline" | "gone";

export class CodeError extends Error {
  constructor(url: string, readonly failure: CodeFailure, cause?: unknown) {
    super(`Could not load ${url}`, { cause });
  }
}

/** How long every download can stand still before it counts as a dead connection. */
export const STALL_MS = 20_000;

// Every file asked for, whether here or still on its way. A failed one is taken out.
const asked = new Map<string, Promise<void>>();
// When any byte last arrived. Shared, so a file queued behind others on a slow
// link is not taken for a stalled one.
let progressed = 0;

async function download(url: string) {
  const stall = new AbortController();
  const watch = setInterval(() => {
    if (Date.now() - progressed >= STALL_MS) stall.abort();
  }, 1000);
  let failure: CodeFailure = "offline";
  try {
    progressed = Date.now();
    const res = await fetch(url, { signal: stall.signal });
    // Not there, or not allowed: the server's answer, and it will not change.
    if (res.status >= 400 && res.status < 500) failure = "gone";
    if (!res.ok) throw new Error(`${res.status}`);
    const body = res.body!.getReader();
    while (!(await body.read()).done) progressed = Date.now();
  } catch (e) {
    throw new CodeError(url, failure, e);
  } finally {
    clearInterval(watch);
  }
}

const applyStylesheet = (href: string) =>
  new Promise<void>((resolve, reject) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    link.onload = () => resolve();
    link.onerror = () => {
      link.remove();
      reject(new CodeError(href, "offline"));
    };
    document.head.append(link);
  });

function ensureFetched(file: string): Promise<void> {
  const url = `/${file}`;
  let wait = asked.get(url);
  if (!wait) {
    // What the page itself was served with is already here.
    if (document.querySelector(`[href="${url}"],[src="${url}"]`)) return Promise.resolve();
    wait = download(url).then(() => (url.endsWith(".css") ? applyStylesheet(url) : undefined));
    asked.set(url, wait);
    wait.catch(() => asked.delete(url));
  }
  return wait;
}

/** Imports a module once it and every file it needs have arrived. */
export async function fetchCode<T>(importModule: () => Promise<T>, files: string[] = []): Promise<T> {
  await Promise.all(files.map(ensureFetched));
  return importModule();
}
