import { randomBytes } from "node:crypto";
import {
  closeSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import * as path from "node:path";
import type { Task, TodoData } from "./commands.js";

const TIMESTAMP = /^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isPositiveInteger = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

function isTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !TIMESTAMP.test(value)) return false;
  const ms = Date.parse(value);
  // Finite check first: toISOString() throws RangeError on an invalid date such as 2026-13-01T00:00:00.000Z.
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

function attempt<T>(step: () => T): T | undefined {
  try {
    return step();
  } catch {
    return undefined;
  }
}

function corrupt(file: string, reason: string): Error {
  return new Error(`cannot read ${path.resolve(file)}: ${reason}`);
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
  return env.TODO_FILE ? path.resolve(cwd, env.TODO_FILE) : path.join(cwd, "todos.json");
}

/**
 * Loads and validates the task file into a fresh copy holding only the known fields. A missing file in an existing
 * directory loads as an empty list and creates nothing. Throws Node's `fs` error for any other read failure, a missing
 * directory included, and `cannot read <path>: <reason>` for invalid JSON or a wrong shape.
 */
export function load(file: string): TodoData {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err: unknown) {
    const missing = err instanceof Error && "code" in err && err.code === "ENOENT";
    if (missing && attempt(() => statSync(path.dirname(file)))?.isDirectory() === true) return { nextId: 1, tasks: [] };
    throw err;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err: unknown) {
    throw corrupt(file, err instanceof Error ? err.message : String(err));
  }
  return validate(file, value);
}

/**
 * Saves `data` as two-space-indented JSON plus a newline in a temporary `.todo-<suffix>.tmp` beside `file`, then
 * renames it over the target, which is never written in place. `suffix` defaults to 12 random hex characters. Throws
 * `temporary file name collides with <path>` before writing anything, or Node's `fs` error after a best-effort removal
 * of the temporary file it created.
 */
export function save(file: string, data: TodoData, suffix: () => string = () => randomBytes(6).toString("hex")): void {
  const text = JSON.stringify(data, null, 2) + "\n";
  // Beside the target, so the rename stays on one filesystem; a rename across filesystems fails with EXDEV.
  const tmp = path.join(path.dirname(file), ".todo-" + suffix() + ".tmp");
  // Equal basenames in one directory name the same file, also under case-insensitive filesystems and Windows name
  // normalisation. Without this check an absent target named like the candidate would be acquired and written in place.
  if (path.basename(tmp).toLowerCase() === path.basename(file).replace(/[. ]+$/, "").toLowerCase()) {
    throw new Error(`temporary file name collides with ${path.resolve(file)}`);
  }
  // Exclusive, owner-only creation. If it fails nothing was acquired, so an existing file of this name is left alone.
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

/** Returns the real path of `p`, or `p` resolved to an absolute path when it has none, as when it does not exist. */
export function canonicalPath(p: string): string {
  return attempt(() => realpathSync.native(p)) ?? path.resolve(p);
}
