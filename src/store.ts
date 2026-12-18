import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, unlinkSync,
  writeFileSync } from "node:fs";
import * as path from "node:path";
import type { Task, TodoData } from "./commands.js";

const TIMESTAMP = /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isPositiveInteger = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const corrupt = (file: string, reason: string): Error => new Error(`cannot read ${path.resolve(file)}: ${reason}`);

function isTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !TIMESTAMP.test(value)) return false;
  const ms = Date.parse(value);
  // Finite check first: toISOString() throws RangeError on an invalid date such as 2026-13-01T00:00:00.000Z.
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

function attempt<T>(step: () => T): T | undefined {
  try { return step(); } catch { return undefined; }
}

function linkEnd(p: string, hops = 0): [string | undefined, string] {
  const link = hops < 40 ? attempt(() => readlinkSync(Buffer.from(p, "latin1"), "latin1")) : undefined;
  if (link !== undefined) return linkEnd(path.isAbsolute(link) ? link : path.dirname(p) + path.sep + link, hops + 1);
  return [attempt(() => realpathSync.native(Buffer.from(path.dirname(p), "latin1"), "latin1")), path.basename(p)];
}

function validate(file: string, value: unknown): TodoData {
  if (!isRecord(value)) throw corrupt(file, "expected an object");
  const { nextId, tasks } = value;
  if (!isPositiveInteger(nextId)) throw corrupt(file, "nextId must be a positive integer");
  if (!Array.isArray(tasks)) throw corrupt(file, "tasks must be an array");
  const seen = new Set<number>();
  const copy = tasks.map((task: unknown, i): Task => {
    const { id, title, done, createdAt } = isRecord(task) ? task : {};
    if (!isPositiveInteger(id) || typeof title !== "string" || typeof done !== "boolean" || !isTimestamp(createdAt)) {
      throw corrupt(file, `invalid task at index ${i}`);
    }
    if (seen.has(id) || id >= nextId) throw corrupt(file, `invalid task id ${id}`);
    seen.add(id);
    return { id, title, done, createdAt };
  });
  return { nextId, tasks: copy };
}

/** Returns `TODO_FILE` resolved against `cwd` when it is a non-empty string, otherwise `todos.json` in `cwd`. */
export function resolveStorePath(env: Readonly<Record<string, string | undefined>>, cwd: string): string {
  const value = env.TODO_FILE;
  return typeof value === "string" && value.length > 0 ? path.resolve(cwd, value) : path.join(cwd, "todos.json");
}

/** Loads and validates the task file into a fresh copy holding only the known fields. A missing file in an existing
 * directory loads as an empty list and creates nothing. Throws Node's `fs` error for any other read failure, a missing
 * directory included, and `cannot read <path>: <reason>` for invalid UTF-8, invalid JSON or a wrong shape. */
export function load(file: string): TodoData {
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch (err: unknown) {
    const missing = err instanceof Error && "code" in err && err.code === "ENOENT";
    if (missing && attempt(() => statSync(path.dirname(file)))?.isDirectory() === true) return { nextId: 1, tasks: [] };
    throw err;
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch (err: unknown) {
    throw corrupt(file, err instanceof Error ? err.message : String(err));
  }
  return validate(file, value);
}

/** Saves `data` as two-space-indented JSON plus a newline to a temporary `.todo-<suffix>.tmp` beside the real file
 * `file` names (`file` itself when missing or a dangling link), then renames it over that file, keeping any link to it;
 * that file is never written in place. `suffix` (default: 12 random hex digits) must return `[A-Za-z0-9_-]+`. Throws
 * `invalid temporary file suffix <suffix>` or `temporary file name collides with <path>` before creating anything, and
 * Node's `fs` error as is, with no cleanup if creating the temporary file fails, else after its best-effort removal. */
export function save(file: string, data: TodoData, suffix: () => string = () => randomBytes(6).toString("hex")): void {
  const tasks = data.tasks.map(({ id, title, done, createdAt }): Task => ({ id, title, done, createdAt }));
  const text = JSON.stringify({ nextId: data.nextId, tasks }, null, 2) + "\n";
  const id = suffix();
  if (typeof id !== "string" || !/^[\w-]+$/.test(id)) throw new Error(`invalid temporary file suffix ${String(id)}`);
  // Beside the real target, so a symlink to it is kept and the rename stays on one filesystem, avoiding EXDEV.
  const target = canonicalPath(file);
  const tmp = path.join(path.dirname(target), ".todo-" + id + ".tmp");
  // Equal basenames in one directory name one file, also under case-insensitive filesystems and Windows normalisation,
  // as does a dangling link ending in this real directory, its text read as latin1 to keep the bytes. On Windows only,
  // `::$DATA` streams and the candidate's 8.3 short names alias it too. Unchecked, such a target is written in place.
  const win = path.sep === "\\";
  const [dir, end] = linkEnd(Buffer.from(target).toString("latin1"));
  const ends = [file, target, dir === attempt(() => realpathSync.native(path.dirname(target), "latin1")) ? end : file];
  const names = ends.map((p) => path.basename(p).replace(win ? /(?:[. ]|::\$data)+$/i : /[. ]+$/, "").toLowerCase());
  if (names.some((n) => n === path.basename(tmp).toLowerCase() || (win && /^to(do-.|[\da-f]{4})~\d+\.tmp$/.test(n)))) {
    throw new Error(`temporary file name collides with ${path.resolve(file)}`);
  }
  // Exclusive; owner-only where POSIX mode bits apply. If it fails nothing was acquired, so a same-named file is kept.
  const fd = openSync(tmp, "wx", 0o600);
  let open = true;
  try {
    writeFileSync(fd, text);
    // Explicit, because writeFileSync's flush option is bypassed for UTF-8 string data.
    fsyncSync(fd);
    open = false;
    closeSync(fd);
    renameSync(tmp, target);
  } catch (err: unknown) {
    if (open) attempt(() => closeSync(fd));
    attempt(() => unlinkSync(tmp));
    throw err;
  }
}

/** Returns `realpathSync.native(p)`, or `path.resolve(p)` on any failure of that lookup, such as a missing path or a
 * denied permission. Throws only the fallback's error, as for a relative `p` when no working directory is available. */
export function canonicalPath(p: string): string {
  return attempt(() => realpathSync.native(p)) ?? path.resolve(p);
}
