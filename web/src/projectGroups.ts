/**
 * Narrowing the sidebar to a set of projects, and carving what is left into
 * groups when grouping is on and there is more than one project to see.
 *
 * Pure: the sidebar hands in whatever list it is currently rendering,
 * including the delete flow's frozen ordering and its departing row, and gets
 * a shorter list or a set of groups back. Grouping never reorders within a
 * group, so a row still folds away exactly where it stood.
 *
 * The rules:
 * - The filter names what is *hidden*, not what is shown, so a project added
 *   on another device arrives visible rather than pre-hidden.
 * - Rows inside a group keep the list's order, which is the user's own
 *   (`threadOrder`): a drag inside a group is the only thing that moves one.
 * - Groups go newest project first, by when the project was made — not by the
 *   order their threads happen to appear in, and not by the registry's own
 *   order, which follows the last edit. The user drags threads, not groups:
 *   moving a thread to the top of its project, or saving a project's
 *   settings, must not carry the whole project up past the others. A thread
 *   whose project cannot be resolved comes after every real project, in
 *   first-appearance order: there is no project to place it by.
 * - A group with no threads does not exist. Nothing else has to remember to
 *   suppress its header, because there is no group to have one.
 * - One group is not a grouping. Whether that is because one project was
 *   selected or because three were and only one has any threads is not a
 *   distinction worth drawing: what matters is what is on screen. Grouping
 *   switched off (a per-device choice) gives one flat list in the user's
 *   order, with each row naming its project.
 * - A thread whose project cannot be resolved falls back to its cwd, exactly
 *   as the row already does. Threads cannot be created without a project and
 *   a project owning threads cannot be deleted, so this is the pre-project
 *   shape rather than a state the UI can reach — it costs one line to keep it
 *   from disappearing, and no menu entry.
 */

import type { Project, ThreadMeta } from "~/protocol";

/** One project's worth of the sidebar, in the order the list already had. */
export interface ProjectGroup {
  /** Stable across renders: the project id, or the cwd standing in for one. */
  key: string;
  name: string;
  threads: ThreadMeta[];
}

/** What a thread with no resolvable project is filed under — the last two
    path segments of its cwd, which is what its row shows anyway. */
function cwdName(thread: ThreadMeta): string {
  return thread.cwd.split("/").slice(-2).join("/");
}

/** Whether the project filter means anything: one project is nothing to
    choose between, so the menu offers no checkboxes, and a project hidden
    earlier must not stay hidden with no way to see or undo it. */
export function canFilterProjects(projects: Project[]): boolean {
  return projects.length > 1;
}

export function visibleByProject(
  threads: ThreadMeta[],
  projects: Project[],
  hidden: Set<string>,
): ThreadMeta[] {
  if (hidden.size === 0 || !canFilterProjects(projects)) return threads;
  // A hidden id for a project that no longer exists hides nothing: otherwise
  // deleting a hidden project would strand threads behind a checkbox that is
  // no longer in the menu.
  const live = new Set(projects.map((p) => p.id));
  const off = new Set([...hidden].filter((id) => live.has(id)));
  if (off.size === 0) return threads;
  return threads.filter((s) => !(s.projectId && off.has(s.projectId)));
}

/**
 * The threads, carved by project: newest project first, rows in the list's
 * own order.
 *
 * Returns one group per project that actually has threads here, or is named
 * in `alsoProjects` (a project with agents, which has rows of its own to show
 * even with no threads). A caller with a single group in hand has nothing to
 * group and should render the threads flat — `groups.length > 1` is the whole
 * test, and it is the same test whether the filter narrowed the list or the
 * threads simply were not there.
 */
export function groupThreads(
  threads: ThreadMeta[],
  projects: Project[],
  alsoProjects: ReadonlySet<string> = new Set(),
): ProjectGroup[] {
  const byId = new Map(projects.map((p) => [p.id, p]));
  const groups = new Map<string, ProjectGroup>();

  for (const s of threads) {
    const project = s.projectId ? byId.get(s.projectId) : undefined;
    // Keyed on the whole checkout, named by its tail: two checkouts ending
    // in the same two segments are still two different things.
    const key = project ? project.id : `cwd:${s.cwd}`;
    const existing = groups.get(key);
    if (existing) existing.threads.push(s);
    else groups.set(key, { key, name: project ? project.name : cwdName(s), threads: [s] });
  }

  // Creation time decides the order of every real project; a Map keeps
  // insertion order, so what is left over keeps the order it first appeared.
  const byAge = [...projects].sort(
    (a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const ordered: ProjectGroup[] = [];
  for (const p of byAge) {
    const g = groups.get(p.id) ?? (alsoProjects.has(p.id) ? { key: p.id, name: p.name, threads: [] } : undefined);
    if (!g) continue;
    ordered.push(g);
    groups.delete(p.id);
  }
  return [...ordered, ...groups.values()];
}
