import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, openSync, readlinkSync, readSync, realpathSync, renameSync,
  statSync, unlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import type { Task, TodoData } from "./commands.js";

const timestampPattern = /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const maxBytes = 16 * 1024 * 1024;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isPositiveInteger = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const corrupt = (file: string, reason: string): Error => new Error(`cannot read ${path.resolve(file)}: ${reason}`);
const attempt = <T>(step: () => T): T | undefined => { try { return step(); } catch { return undefined; } };
// Finite check first: toISOString() throws RangeError on an invalid date such as 2026-13-01T00:00:00.000Z.
const isTimestamp = (v: unknown): v is string => typeof v === "string" && timestampPattern.test(v)
  && Number.isFinite(Date.parse(v)) && new Date(Date.parse(v)).toISOString() === v;

function linkEnd(p: string, hops = 0): [string, string] {
  const link = hops < 40 ? attempt(() => readlinkSync(Buffer.from(p, "latin1"), "latin1")) : undefined;
  if (link === undefined) return [path.dirname(p), Buffer.from(path.basename(p), "latin1").toString()];
  // Not normalised, so a ".." after a symlinked parent is left for the filesystem to resolve.
  return linkEnd(path.isAbsolute(link) ? link : path.format({ ...path.parse(p), base: link }), hops + 1);
}

function validate(file: string, value: unknown): TodoData {
  if (!isRecord(value)) throw corrupt(file, "expected an object");
  const { nextId, tasks } = value;
  if (!isPositiveInteger(nextId)) throw corrupt(file, "nextId must be a positive integer");
  if (!Array.isArray(tasks)) throw corrupt(file, "tasks must be an array");
  const seen = new Set<number>();
  return { nextId, tasks: tasks.map((task: unknown, i): Task => {
    const { id, title, done, createdAt } = isRecord(task) ? task : {};
    const typed = isPositiveInteger(id) && typeof title === "string" && typeof done === "boolean";
    if (!typed || !isTimestamp(createdAt)) throw corrupt(file, `invalid task at index ${i}`);
    if (seen.has(id) || id >= nextId) throw corrupt(file, `invalid task id ${id}`);
    seen.add(id);
    return { id, title, done, createdAt };
  }) };
}

/** Returns `TODO_FILE` resolved against `cwd` when it is a non-empty string, otherwise `todos.json` in `cwd`. */
export function resolveStorePath(env: Readonly<Record<string, string | undefined>>, cwd: string): string {
  const value = env.TODO_FILE;
  return typeof value === "string" && value.length > 0 ? path.resolve(cwd, value) : path.join(cwd, "todos.json");
}

/** Loads and validates the task file into a fresh copy holding only the known fields. A missing file in an existing
 * directory loads as an empty list and creates nothing. Throws Node's `fs` error for any other open, read or close
 * failure, a missing directory or a directory at `file` included, and `cannot read <path>: <reason>` for any other
 * non-regular file, more than 16777216 bytes (16 MiB), invalid UTF-8, invalid JSON or a wrong shape. */
export function load(file: string): TodoData {
  const bytes = Buffer.allocUnsafe(maxBytes + 1);
  let fd = -1, size = 0;
  try {
    // Non-blocking (where defined), so a FIFO opens without waiting for a writer and is refused before any read.
    fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    if (!fstatSync(fd).isFile() && !fstatSync(fd).isDirectory()) throw corrupt(file, "not a regular file");
    for (let n = 1; n > 0 && size <= maxBytes; size += n) n = readSync(fd, bytes, size, bytes.length - size, null);
  } catch (err: unknown) {
    if (fd >= 0) attempt(() => closeSync(fd));
    const missing = err instanceof Error && "code" in err && err.code === "ENOENT";
    if (missing && attempt(() => statSync(path.dirname(file)))?.isDirectory() === true) return { nextId: 1, tasks: [] };
    throw err;
  }
  closeSync(fd);
  if (size > maxBytes) throw corrupt(file, `larger than ${maxBytes} bytes`);
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size)));
  } catch (err: unknown) { throw corrupt(file, err instanceof Error ? err.message : String(err)); }
  return validate(file, value);
}

/** Saves `data` as two-space-indented JSON and a newline to `.todo-<suffix>.tmp` beside `file`, then renames it over
 * `file`, never written in place; a symlink there is replaced, not followed. `suffix` (default 12 random hex digits)
 * must return `[A-Za-z0-9_-]+`. Before creating anything, throws what `suffix` throws (default random source included),
 * `... larger than 16777216 bytes`, `invalid temporary file suffix`, `temporary file name collides` or, off Windows,
 * `... writable by others ...`; else Node's `fs` error, after best-effort removal of any temporary file it made. */
export function save(file: string, data: TodoData, suffix: () => string = () => randomBytes(6).toString("hex")): void {
  const tasks = data.tasks.map(({ id, title, done, createdAt }): Task => ({ id, title, done, createdAt }));
  const text = JSON.stringify({ nextId: data.nextId, tasks }, null, 2) + "\n", size = Buffer.byteLength(text);
  if (size > maxBytes) throw new Error(`cannot save ${path.resolve(file)}: larger than ${maxBytes} bytes`);
  const id = suffix();
  if (typeof id !== "string" || !/^[\w-]+$/.test(id)) throw new Error(`invalid temporary file suffix ${String(id)}`);
  // Beside `file`, so the rename stays on one filesystem, avoiding EXDEV, and replaces `file` itself, a link included.
  const tmp = path.join(path.dirname(file), ".todo-" + id + ".tmp");
  // A fresh candidate that an absent `file`, or the dangling link it is, names would be written in place, so equal
  // normalized leaves are refused when their directories share an identity or the link end's cannot be stat'ed, and
  // on Windows, conservatively, possible 8.3 aliases. Others could swap ours in a world-writable non-sticky directory.
  const win = path.sep === "\\";
  const parent = statSync(path.dirname(file), { bigint: true });
  const [dir, leaf] = linkEnd(Buffer.from(file).toString("latin1"));
  const there = attempt(() => statSync(Buffer.from(dir, "latin1"), { bigint: true }));
  const here = there === undefined || (there.dev === parent.dev && there.ino === parent.ino);
  const norm = (p: string) => p.toLowerCase().replace(win ? /\p{DI}+|(?:[. ]|::\$data)+$/gu : /\p{DI}+|[. ]+$/gu, "");
  const alias = new RegExp(`^(?=[^.]{8}\\.)(?:todo-${id.charAt(0)}~[1-4]|t(?:o[\\da-f]{0,4})?~[1-9]\\d*)\\.tmp$`, "i");
  const short = win && here && !attempt(() => statSync(file)) && alias.test(norm(leaf));
  if (short || (here ? [file, leaf] : [file]).some((p) => norm(path.basename(p)) === norm(path.basename(tmp)))) {
    throw new Error(`temporary file name collides with ${path.resolve(file)}`);
  } else if (!win && (parent.mode & 0o1002n) === 0o2n) {
    throw new Error(`temporary file directory ${path.resolve(tmp, "..")} is writable by others without the sticky bit`);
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
    renameSync(tmp, file);
  } catch (err: unknown) {
    if (open) attempt(() => closeSync(fd));
    attempt(() => unlinkSync(tmp));
    throw err;
  }
}

/** Returns `realpathSync.native(p)`, or `path.resolve(p)` if that lookup fails; throws only the fallback's error. */
export function canonicalPath(p: string): string { return attempt(() => realpathSync.native(p)) ?? path.resolve(p); }
