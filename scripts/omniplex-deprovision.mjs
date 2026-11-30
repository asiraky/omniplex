#!/usr/bin/env node
/**
 * Deprovision hook for omniplex's own repository: the inverse of
 * scripts/omniplex-provision.mjs.
 *
 * Without it omniplex falls back to a bare `git worktree remove`, which does
 * not know a dev server may still be running out of the worktree, so the
 * teardown fails. This hook stops that server first, then removes the
 * worktree.
 *
 * Everything the provision hook handed out lives inside the worktree: the
 * port pair is recorded in .omniplex/worktree.env and the database is
 * .omniplex/dev.db. Nothing outside the worktree needs releasing. Stopping
 * the server gives the ports back, removing the directory deletes the
 * database, and the next provision's port probe finds the slot free again.
 *
 * The contract (see internal/thread/lifecycle.go):
 *   - cwd is the project root, and OMNIPLEX_CONTEXT_FILE holds the original
 *     request plus the provision result, whose `cwd` is the worktree
 *   - stdout and stderr stream into the thread transcript as they arrive
 *   - a non-zero exit leaves the thread in cleanup_failed with a retry button
 *
 * What it will not do:
 *   - delete the branch. The work on it outlives the thread.
 *   - touch anything that is not a worktree Git has registered for this
 *     repository, and never the project root or a directory above it.
 *   - find a process by name or path. The server is stopped only through
 *     scripts/dev-link --stop, which signals the one process group it
 *     recorded in .omniplex/dev.pid. The main checkout is probably running the
 *     server that hosts the thread this hook is cleaning up after.
 *
 * Idempotent: anything already gone is skipped, so a retry after a partial
 * teardown, or a second run after a full one, exits zero.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

const contextFile = process.env.OMNIPLEX_CONTEXT_FILE;
if (!contextFile) {
  console.error("omniplex-deprovision must be run by omniplex: OMNIPLEX_CONTEXT_FILE is unset");
  process.exit(2);
}

const ctx = JSON.parse(readFileSync(contextFile, "utf8"));
const projectRoot = resolve(ctx.projectRoot ?? process.cwd());

const git = (...args) => execFileSync("git", args, { cwd: projectRoot, encoding: "utf8" }).trim();
const step = (message) => console.log(`→ ${message}`);
const refuse = (message) => {
  console.error(`refusing: ${message}`);
  process.exit(1);
};
// Symlinks resolved where the path exists, so two spellings of one directory
// compare equal. A path that is gone is compared as written.
const canonical = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

// ---- 0. what was provisioned ----

const made = ctx.provisionResult?.cwd;
if (!made) {
  step("no provision result, so nothing was made; nothing to remove");
  process.exit(0);
}
const worktree = canonical(isAbsolute(made) ? made : join(projectRoot, made));
const root = canonical(projectRoot);

// ---- 1. is it safe to remove? ----

// `relative(worktree, root)` is empty when they are the same directory, and
// does not climb out with `..` when the root sits beneath the worktree.
const up = relative(worktree, root);
if (up === "" || (up !== ".." && !up.startsWith(`..${sep}`) && !isAbsolute(up))) {
  refuse(`${worktree} is the project root or a directory above it`);
}

// Porcelain output is one block per worktree, each starting `worktree <path>`.
// The first block is the main checkout, which is never ours to remove.
const registered = git("worktree", "list", "--porcelain")
  .split("\n")
  .filter((line) => line.startsWith("worktree "))
  .map((line) => canonical(line.slice("worktree ".length)));
if (registered[0] === worktree) {
  refuse(`${worktree} is this repository's main checkout`);
}

if (!existsSync(worktree)) {
  // Already deleted, by hand or by an earlier run that got this far. Git may
  // still hold an entry for it, and prune drops entries whose directory is gone.
  step(`${worktree} is already gone`);
  step("git worktree prune");
  git("worktree", "prune");
  step("released");
  process.exit(0);
}

if (!registered.includes(worktree)) {
  refuse(`${worktree} is not a worktree of ${projectRoot}, so it is not this hook's to delete`);
}

// ---- 2. the dev server ----

const pidFile = join(worktree, ".omniplex", "dev.pid");
const devLink = join(worktree, "scripts", "dev-link");
if (!existsSync(pidFile)) {
  step("no .omniplex/dev.pid, so no dev server to stop");
} else if (!existsSync(devLink)) {
  // Whatever wrote that pid file, it was not this branch's dev-link, and this
  // hook has no other way to stop a server it is willing to trust.
  refuse(`${pidFile} exists but ${devLink} does not, so the server cannot be stopped safely; stop it and retry`);
} else {
  step("scripts/dev-link --stop");
  execFileSync("sh", [devLink, "--stop"], { cwd: worktree, stdio: "inherit" });
}

// ---- 3. the worktree ----

// --force because a worktree in use always has untracked or modified files,
// and the thread is over: committing them was the caller's job. Given once,
// it still respects `git worktree lock`, which someone did on purpose.
step(`git worktree remove --force ${worktree}`);
git("worktree", "remove", "--force", worktree);
step("released; the branch is kept");
