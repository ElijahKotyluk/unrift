/**
 * What unrift itself wrote, so watch mode can tell its own writes from the
 * user's. Each path is stamped by mtime, size and content right as it's
 * written: a change after that, even during the same run, changes the stamp.
 *
 * A worker sends its stamps with its results (see take in run.ts), the
 * watcher is in the main thread.
 */

import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

/**
 * The path with links resolved. Gone, by the nearest folder that's still
 * there: a snapshot folder unrift removed with its last file, say.
 */
function realPath(path: string): string {
  try {
    // The native one, it's called for most paths watch mode looks at
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);

    return parent === path ? path : join(realPath(parent), basename(path));
  }
}

/** Path to its stamp, kept across runs. Only an unchanged path matches. */
const written = new Map<string, string>();
/** Stamped since the last take, for a worker to send. */
let pending: Array<[string, string]> = [];

function stamp(path: string): string {
  try {
    const st = statSync(path);

    // A file system that keeps times to the second could give a same-size
    // edit the same mtime, its content tells them apart
    const hash = st.isFile()
      ? createHash("sha256").update(readFileSync(path)).digest("hex")
      : "";

    return `${st.mtimeMs}:${st.size}:${hash}`;
  } catch {
    return "missing";
  }
}

function set(path: string) {
  const now = stamp(path);
  // By its real path too: in a test dir that's a link, a watcher on the
  // folder it leads to reports it by that
  const real = realPath(path);

  for (const at of real === path ? [path] : [path, real]) {
    written.set(at, now);
    pending.push([at, now]);
  }
}

/** Call right after writing or removing `path`. */
export function noteWrite(path: string): void {
  const full = resolve(path);

  set(full);
  // Creating or removing a file also shows up as a change to its folder
  set(dirname(full));
}

/** The stamps since the last take. */
export function takeWrites(): Array<[string, string]> {
  const taken = pending;

  pending = [];

  return taken;
}

/** Stamps another thread took. */
export function addWrites(entries: Array<[string, string]>): void {
  for (const [path, value] of entries) written.set(path, value);
}

/**
 * Its stamp with its content, for a file unrift wrote, by the path it wrote
 * or its real one. Watch mode tells a same-size edit in the same second by
 * that too.
 */
export function stampIfWritten(path: string): string | undefined {
  const given = resolve(path);

  if (written.has(given)) return stamp(given);
  // Nothing written, no path to look up
  if (written.size === 0) return undefined;

  // An inline snapshot is written by the test's real path, a watcher on a
  // linked test dir reports the link
  const real = realPath(given);

  return real !== given && written.has(real) ? stamp(real) : undefined;
}

/** Whether `path` is as unrift left it. */
export function isOwnWrite(path: string): boolean {
  // By the path given, or its real one: a write is noted by the path it
  // was made at, a watcher on a linked folder reports the link
  const given = resolve(path);
  const full = written.has(given) ? given : realPath(given);
  const own = written.get(full);

  if (own === undefined) return false;

  const now = stamp(full);

  if (own === "missing" && now !== "missing") {
    forgetRemoved(full);

    return false;
  }

  return own === now;
}

/**
 * A path unrift removed that's there again was put back by someone else, so
 * is what it removed under it. Deleted again, that's theirs too. A late
 * change event can't make this wrong: had unrift made it again, its stamp
 * would no longer be "missing".
 */
function forgetRemoved(path: string) {
  for (const [p, value] of written) {
    if (value === "missing" && (p === path || p.startsWith(path + sep))) {
      written.delete(p);
    }
  }
}
