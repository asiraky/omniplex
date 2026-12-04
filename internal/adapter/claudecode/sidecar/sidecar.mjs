// The Claude harness bridge.
//
// This is the only place in the project that talks to Anthropic's Agent SDK.
// It is deliberately dumb: it relays SDK messages to the host and relays the
// host's permission decisions back. It holds no canonical-event knowledge, so
// upgrading the SDK is `npm update` rather than a rewrite.
//
// Wire format: JSON-RPC 2.0, one object per line, over stdin/stdout.
//
//   host -> here (notifications):  prompt (text + image paths), interrupt
//   host -> here (request):        setModel, setEffort, setPermissionMode, supportedCommands, stopTask,
//                                  mcpStatus, reconnectMcp
//   here -> host (notifications):  message, models, fatal, permissionCancelled {id}
//                                  (message carries every SDK message, prompt_suggestion included)
//   here -> host (request):        permission  -> {behavior, updatedInput?, message?}
//
// permissionCancelled withdraws a permission request the SDK aborted before
// the host answered; the host stops waiting and sends no answer.

// Imported first, and deliberately so: it installs stdout discipline before
// any other module is evaluated. See guard.mjs.
import { writeFrame } from "./guard.mjs";

import { query } from "@anthropic-ai/claude-agent-sdk";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";

const send = writeFrame;
const notify = (method, params) => send({ jsonrpc: "2.0", method, params });
const respond = (id, result) => send({ jsonrpc: "2.0", id, result });
const respondError = (id, message) => send({ jsonrpc: "2.0", id, error: { code: -32000, message } });

// ---------------------------------------------------------------------------
// lifecycle
//
// The host owns this process. When the host's end of the pipe closes — which
// includes the host being SIGKILLed, where no handler of ours would run — our
// stdin reaches EOF and we exit, taking the harness process with us. Without
// this, killing the host orphans both this process and the several-hundred-MB
// harness it spawned.
// ---------------------------------------------------------------------------
let shuttingDown = false;
const die = (code) => {
  if (shuttingDown) return;
  shuttingDown = true;
  process.exit(code);
};
process.stdin.on("end", () => die(0));
process.stdin.on("close", () => die(0));
process.on("SIGTERM", () => die(0));
process.on("SIGINT", () => die(0));
process.on("uncaughtException", (err) => {
  notify("fatal", { message: `uncaught: ${err?.stack ?? String(err)}` });
  die(1);
});
process.on("unhandledRejection", (err) => {
  notify("fatal", { message: `unhandled rejection: ${err?.stack ?? String(err)}` });
  die(1);
});

// ---------------------------------------------------------------------------
// config, supplied by the host on argv as a single JSON blob
// ---------------------------------------------------------------------------
const config = JSON.parse(process.argv[2] ?? "{}");

// MCP servers. argv carries each server without its credentials (it is
// world-readable); header and env values arrive in one variable, which is read
// here and dropped before anything is spawned. The SDK would put its
// mcpServers option on Claude Code's own argv (--mcp-config), so the merged
// set never goes there: it is handed over with setMcpServers, which travels on
// the control pipe. mcpServers is the whole set this session has, secrets
// included; reconnectMcp swaps one entry and hands the set over again.
const MCP_SECRETS = "OMNIPLEX_MCP_SECRETS";
const mcpSecrets = (() => {
  const raw = process.env[MCP_SECRETS];
  delete process.env[MCP_SECRETS];
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
})();
const withSecrets = (name, server) => {
  const secret = mcpSecrets[name] ?? {};
  if (server.url) {
    return secret.headers ? { ...server, headers: secret.headers } : server;
  }
  return secret.env ? { ...server, env: secret.env } : server;
};
let mcpServers = Object.fromEntries(
  Object.entries(config.mcpServers ?? {}).map(([name, server]) => [name, withSecrets(name, server)]),
);

// The environment Claude Code gets is the one the host gave this process, and
// nothing else. Bun — as a script runtime and inside a compiled bundle —
// loads the .env files of its cwd into process.env, and the cwd is the user's
// project: left alone, every session would carry the project's dotenv values
// and hand them to everything it spawns, where they beat the files of any
// other checkout. The host names the variables it set (names only: argv is
// world-readable, values are not for it) and the rest is dropped. Bun never
// overwrites a variable that was already set, so the named values are intact.
const hostEnv = Array.isArray(config.envKeys)
  ? Object.fromEntries(
      config.envKeys
        .filter((key) => key !== MCP_SECRETS && process.env[key] !== undefined)
        .map((key) => [key, process.env[key]]),
    )
  : undefined;

// A Claude Code installed through npm is a script, and the SDK runs a script
// under the runtime this process is on. Under Bun that is a second Bun in the
// project cwd, which would load the same dotenv files all over again, so it
// gets the empty env file the host gave this one. Only for a script: the SDK
// puts executableArgs in front of a native binary's own arguments too.
const claudeIsScript = [".js", ".mjs", ".tsx", ".ts", ".jsx"].some((ext) => config.claudePath?.endsWith(ext));
const harnessRuntime = {
  ...(hostEnv ? { env: hostEnv } : {}),
  ...(process.versions.bun && claudeIsScript ? { executableArgs: ["--env-file=/dev/null"] } : {}),
};

// ---------------------------------------------------------------------------
// prompts: the host sends them one at a time; the SDK consumes an async
// iterable, so this is a queue with a waiter.
// ---------------------------------------------------------------------------
const queued = [];
const waiters = [];
const pushPrompt = (turn) => (waiters.length ? waiters.shift()(turn) : queued.push(turn));
const nextPrompt = () =>
  new Promise((resolve) => (queued.length ? resolve(queued.shift()) : waiters.push(resolve)));

// The host sends attachment paths, not bytes; each file becomes a base64
// content block here, at the last possible moment — an image block for a
// picture, a document block for a PDF. A file that cannot be read becomes a
// note in its place rather than failing the turn: losing a screenshot is
// recoverable, losing the question that came with it is not.
async function attachmentBlocks(attachments) {
  const blocks = [];
  for (const file of attachments ?? []) {
    const kind = file.mediaType === "application/pdf" ? "document" : "image";
    try {
      const data = await readFile(file.path);
      blocks.push({
        type: kind,
        source: { type: "base64", media_type: file.mediaType, data: data.toString("base64") },
      });
    } catch (e) {
      // Say so in the message rather than inventing an event: the model is
      // told a file was meant to be here, and the transcript the host
      // renders is untouched.
      blocks.push({ type: "text", text: `[an attached ${kind} could not be read: ${e?.message ?? e}]` });
    }
  }
  return blocks;
}

async function* prompts() {
  while (!shuttingDown) {
    const { text, images, uuid } = await nextPrompt();
    // Attachments lead: the model is being asked about them, and the question
    // that follows reads as a caption rather than a preamble. An
    // attachment-only message carries no empty text block, which the API
    // rejects.
    const content = [...(await attachmentBlocks(images))];
    if (text || content.length === 0) content.push({ type: "text", text });
    // The host's id rides on the message and comes back on the replay the
    // CLI emits when it actually reads it (--replay-user-messages below).
    // That is how a prompt sent mid-turn is matched to its queue entry.
    yield {
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
      ...(uuid ? { uuid } : {}),
    };
  }
}

// ---------------------------------------------------------------------------
// permissions: each canUseTool call becomes an outbound request; the host's
// response resolves it. The SDK's AbortSignal fires if the turn is cancelled,
// so a request the host never answers cannot hang the process forever. The
// host is told, or it would keep the prompt up for a question nobody is
// asking any more.
// ---------------------------------------------------------------------------
const pending = new Map();
let requestSeq = 0;

// toolUseId is the gated tool_use block's id, the same id the host gave the
// tool call when its content block streamed, so the approval lands on that call.
const canUseTool = (toolName, input, { signal, suggestions, toolUseID }) =>
  new Promise((resolve) => {
    // Already aborted: nobody is waiting on the answer, so don't ask.
    if (signal?.aborted) {
      resolve({ behavior: "deny", message: "Cancelled" });
      return;
    }
    const id = ++requestSeq;
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      pending.delete(id);
      resolve(value);
    };

    pending.set(id, settle);
    signal?.addEventListener?.(
      "abort",
      () => {
        if (settled) return; // the host answered first
        settle({ behavior: "deny", message: "Cancelled" });
        notify("permissionCancelled", { id });
      },
      { once: true },
    );

    send({
      jsonrpc: "2.0",
      id,
      method: "permission",
      params: { toolName, toolUseId: toolUseID, input, suggestions: suggestions ?? [] },
    });
  });

// ---------------------------------------------------------------------------
// model listing
//
// A second, much smaller job this bridge does: ask the SDK which models the
// installed Claude Code offers, print them, and exit. It runs as its own
// short-lived process so the host never has to hold a session open to find
// out — and so a hung query cannot take a live session down with it.
// The `usage` op is the same shape: it starts a conversation, asks the one
// control question, prints the answer, and exits. The prompt generator never
// yields, so no turn is ever run and no transcript turn is created.
// ---------------------------------------------------------------------------
// readUsage asks the SDK for the account's usage limits. The method name is
// explicitly experimental and unstable, so it is resolved by shape: the
// current long name, a plain `getUsage`, or anything ending in the get_usage
// control subtype. Null means this CLI cannot answer.
const usageMethod = (q) =>
  ["usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET", "getUsage"].map(
    (name) => q?.[name],
  ).find((fn) => typeof fn === "function");

const readUsage = async (q) => {
  const fn = usageMethod(q);
  if (!fn) return null;
  return await fn.call(q);
};

// ---------------------------------------------------------------------------
// lifecycle one-shot ops
// ---------------------------------------------------------------------------
const queryOptions = (config) => ({
  cwd: config.cwd || process.cwd(),
  ...harnessRuntime,
  ...(config.claudePath ? { pathToClaudeCodeExecutable: config.claudePath } : {}),
});

if (config.op === "models" || config.op === "usage") {
  const listing = query({
    // The SDK needs a prompt stream; this one never yields, because the
    // control request below is the only thing we want from the query.
    prompt: (async function* () {
      await new Promise(() => {});
    })(),
    options: queryOptions(config),
  });
  // Exit only once the frame has actually left the pipe: process.exit would
  // otherwise truncate a buffered write and the host would see nothing.
  const finish = (code) => process.stdout.write("", () => die(code));
  try {
    if (config.op === "models") {
      notify("models", { models: await listing.supportedModels() });
    } else {
      notify("usage", { usage: await readUsage(listing) });
    }
    // Ending the generator asks the CLI to shut down. Not awaited: the answer
    // is already on the wire, and a slow teardown must not delay it.
    listing.return(undefined).catch(() => {});
    finish(0);
  } catch (err) {
    notify("fatal", { message: err?.stack ?? String(err) });
    finish(1);
  }
  // finish() only *schedules* the exit, for after the write drains. Without
  // this the module body would run on and start a second Claude Code — a
  // whole session process spawned by a listing, racing the exit that is about
  // to kill it.
  await new Promise(() => {});
}

// ---------------------------------------------------------------------------
// the session
// ---------------------------------------------------------------------------
const session = query({
  prompt: prompts(),
  options: {
    cwd: config.cwd,
    // The host's instructions, as a plain-string custom prompt. Left unset the
    // SDK sends an empty custom prompt, not Claude Code's CLI preset, so a
    // string here adds to the same minimal base rather than replacing it.
    ...(config.instructions ? { systemPrompt: config.instructions } : {}),
    // A private thread: no transcript under ~/.claude/projects.
    ...(config.ephemeral ? { persistSession: false } : {}),
    // The host's inline settings (an agent's PreCompact hook). Claude Code
    // layers them over the user's own settings; hooks add up, not replace.
    ...(config.settings ? { settings: config.settings } : {}),
    ...harnessRuntime,
    includePartialMessages: true,
    canUseTool,
    ...(config.model ? { model: config.model } : {}),
    ...(config.permissionMode ? { permissionMode: config.permissionMode } : {}),
    // The SDK's deliberate second opt-in for bypassPermissions. It permits the
    // mode (at start or via a later setPermissionMode) without enabling it;
    // the host's UI confirms with the human before ever selecting bypass.
    ...(config.allowDangerouslySkipPermissions ? { allowDangerouslySkipPermissions: true } : {}),
    ...(config.effort ? { effort: config.effort } : {}),
    // MCP servers are not passed here (see mcpServers above); their tools,
    // omniplex's own above all, are still pre-approved by name.
    ...(config.allowedTools?.length ? { allowedTools: config.allowedTools } : {}),
    // Claude Code tools the host removes (its session-only timers).
    ...(config.disallowedTools?.length ? { disallowedTools: config.disallowedTools } : {}),
    ...(config.additionalDirectories?.length ? { additionalDirectories: config.additionalDirectories } : {}),
    // Session-only plugins: omniplex's bundled skill, never installed into
    // the user's Claude config.
    ...(config.plugins?.length ? { plugins: config.plugins } : {}),
    // One prompt_suggestion message per turn, after its result. The relay
    // below already keeps reading past a result, so it reaches the host.
    ...(config.promptSuggestions ? { promptSuggestions: true } : {}),
    // Echo each user message back on the stream at the moment the CLI reads
    // it, with the uuid the host stamped on it. A prompt sent while a turn is
    // running is held by the CLI until its next model call; the echo is the
    // only signal of when that happened.
    extraArgs: { "replay-user-messages": null },
    // sessionId names a new conversation, resume continues an existing one.
    // The SDK takes both only for a fork: a rewind copies resume up to and
    // including resumeSessionAt into a new conversation named sessionId.
    ...(config.resume ? { resume: config.resume } : {}),
    ...(config.resume && config.resumeSessionAt ? { resumeSessionAt: config.resumeSessionAt } : {}),
    ...(config.resume && config.forkSession ? { forkSession: true } : {}),
    ...(config.sessionId && (!config.resume || config.forkSession) ? { sessionId: config.sessionId } : {}),
    // Use the Claude Code the host resolved. We never ship one.
    ...(config.claudePath ? { pathToClaudeCodeExecutable: config.claudePath } : {}),
  },
});

// Written right behind the SDK's initialize request and before any prompt can
// be, so the CLI has the servers before it reads the first turn. A server
// that fails to connect shows in mcpStatus; it does not end the session.
if (Object.keys(mcpServers).length > 0) {
  session.setMcpServers(mcpServers).catch((e) => process.stderr.write(`setMcpServers: ${e?.message ?? e}\n`));
}

// mcpReport is what the host gets for each server: no config, which carries
// the headers.
const mcpReport = (statuses) =>
  (statuses ?? []).map((s) => ({ name: s.name, status: s.status, ...(s.error ? { error: s.error } : {}) }));

// reconnectMcp takes one server's current definition (a fresh token in its
// headers). A changed definition is swapped in, which the CLI reconnects by
// itself; an unchanged one is reconnected explicitly.
const canonical = (v) =>
  Array.isArray(v)
    ? v.map(canonical)
    : v && typeof v === "object"
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]))
      : v;
const reconnectMcp = async ({ name, server }) => {
  const changed = JSON.stringify(canonical(mcpServers[name])) !== JSON.stringify(canonical(server));
  if (changed) {
    mcpServers = { ...mcpServers, [name]: server };
    const result = await session.setMcpServers(mcpServers);
    if (result?.errors?.[name]) throw new Error(result.errors[name]);
    return;
  }
  await session.reconnectMcpServer(name);
};

// ---------------------------------------------------------------------------
// host -> here
// ---------------------------------------------------------------------------
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;

  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    notify("fatal", { message: "host sent an unparseable frame" });
    return;
  }

  // A response to one of our permission requests.
  if (frame.id !== undefined && frame.method === undefined) {
    const settle = pending.get(frame.id);
    if (!settle) return; // already aborted or answered; not an error
    if (frame.error) {
      settle({ behavior: "deny", message: frame.error.message ?? "Denied" });
      return;
    }
    settle(frame.result);
    return;
  }

  switch (frame.method) {
    case "prompt":
      pushPrompt({ text: frame.params.text ?? "", images: frame.params.images ?? [], uuid: frame.params.uuid });
      break;
    case "interrupt":
      // Interrupt is a request: writing it to the SDK is not the same as the
      // SDK accepting it. The host closes its canonical turn from this reply,
      // because an interrupted streaming query does not reliably yield a
      // terminal result message of its own.
      session
        .interrupt()
        .then(() => {
          if (frame.id !== undefined) respond(frame.id, {});
        })
        .catch((e) => {
          if (frame.id !== undefined) respondError(frame.id, e?.message ?? String(e));
          else notify("fatal", { message: `interrupt failed: ${e?.message ?? e}` });
        });
      break;
    case "setModel":
      // A request, not a notification: a model the harness will not accept
      // must reach the human as an error, not be silently recorded as the
      // chosen one while the session keeps running the old model.
      session
        .setModel(frame.params.model || undefined)
        .then(() => {
          if (frame.id !== undefined) respond(frame.id, {});
        })
        .catch((e) => {
          if (frame.id !== undefined) respondError(frame.id, e?.message ?? String(e));
        });
      break;
    case "setEffort":
      // A request, like setModel: mid-session reasoning-effort change via
      // applyFlagSettings (effortLevel additionally accepts the session-scoped
      // "max" here). A refused level must reach the human as an error.
      session
        .applyFlagSettings({ effortLevel: frame.params.effort || undefined })
        .then(() => {
          if (frame.id !== undefined) respond(frame.id, {});
        })
        .catch((e) => {
          if (frame.id !== undefined) respondError(frame.id, e?.message ?? String(e));
        });
      break;
    case "setPermissionMode":
      // A request, not a notification: a refused mode (managed settings can
      // disable bypass and auto) must reach the human as an error, not vanish.
      session
        .setPermissionMode(frame.params.mode)
        .then(() => {
          if (frame.id !== undefined) respond(frame.id, {});
        })
        .catch((e) => {
          if (frame.id !== undefined) respondError(frame.id, e?.message ?? String(e));
        });
      break;
    case "stopTask":
      // A request, like setModel: a task id the harness does not know must
      // reach the human as an error. The outcome itself arrives as a
      // task_notification on the message stream, not in this reply.
      session
        .stopTask(frame.params.taskId)
        .then(() => {
          if (frame.id !== undefined) respond(frame.id, {});
        })
        .catch((e) => {
          if (frame.id !== undefined) respondError(frame.id, e?.message ?? String(e));
        });
      break;
    case "supportedCommands":
      session
        .supportedCommands()
        .then((commands) => {
          if (frame.id !== undefined) respond(frame.id, { commands });
        })
        .catch((e) => {
          if (frame.id !== undefined) respondError(frame.id, e?.message ?? String(e));
        });
      break;
    case "mcpStatus":
      session
        .mcpServerStatus()
        .then((statuses) => {
          if (frame.id !== undefined) respond(frame.id, { servers: mcpReport(statuses) });
        })
        .catch((e) => {
          if (frame.id !== undefined) respondError(frame.id, e?.message ?? String(e));
        });
      break;
    case "reconnectMcp":
      reconnectMcp(frame.params ?? {})
        .then(() => {
          if (frame.id !== undefined) respond(frame.id, {});
        })
        .catch((e) => {
          if (frame.id !== undefined) respondError(frame.id, e?.message ?? String(e));
        });
      break;
    case "getUsage":
      // The SDK's method name is explicitly unstable, so resolve it by shape:
      // whichever of the current and any future settled name exists.
      readUsage(session)
        .then((usage) => {
          if (frame.id !== undefined) respond(frame.id, usage ?? {});
        })
        .catch((e) => {
          if (frame.id !== undefined) respondError(frame.id, e?.message ?? String(e));
        });
      break;
    default:
      if (frame.id !== undefined) respondError(frame.id, `unknown method: ${frame.method}`);
  }
});

// ---------------------------------------------------------------------------
// here -> host: relay every SDK message verbatim. Mapping to canonical events
// happens in Go, so this file stays stable across protocol changes.
// ---------------------------------------------------------------------------
// The SDK's own occupancy accounting. The per-turn `usage` on a result message
// is a cost-accounting total summed across every request in the turn, so using
// it as a "how full is the window" gauge overcounts by roughly O(N²) in the
// number of tool calls. getContextUsage() is the harness's actual answer:
// tokens in use now, the window they are measured against, and the category
// breakdown. We ask for it once the turn settles and relay it as a synthetic
// message the host maps like any other. Errors are swallowed — an older CLI
// without the control method simply leaves the host on its fallback estimate.
const reportContextUsage = () => {
  if (typeof session.getContextUsage !== "function") return;
  Promise.resolve()
    .then(() => session.getContextUsage())
    .then((usage) => notify("message", { message: { type: "context_usage", usage } }))
    .catch(() => {});
};

// The account's usage limits — the structured data behind Claude Code's
// /usage. Asked once the turn settles so the host's quota cache merges a
// fresh snapshot after completed turns, without a user message or a throwaway
// turn. Errors are swallowed: an older CLI without the control method keeps
// whatever the host last cached.
const reportUsage = () => {
  Promise.resolve()
    .then(() => readUsage(session))
    .then((usage) => {
      if (usage) notify("rate_limits", { usage });
    })
    .catch(() => {});
};

reportUsage();

try {
  for await (const message of session) {
    notify("message", { message });
    if (message?.type === "result") {
      reportContextUsage();
      reportUsage();
    }
  }
  notify("fatal", { message: "session ended" });
  die(0);
} catch (err) {
  notify("fatal", { message: err?.stack ?? String(err) });
  die(1);
}
