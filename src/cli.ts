#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { commands, type CommandResult } from "./commands.js";
import { canonicalPath, load, resolveStorePath, save } from "./store.js";

/** Process-facing I/O for `main`: environment, working directory, standard streams and clock. */
export interface CliIo { env: Readonly<Record<string, string | undefined>>; cwd(): string; stdout(text: string): void;
  stderr(text: string): void; now(): Date }

const processIo = (): CliIo => ({ env: process.env, cwd: () => process.cwd(), now: () => new Date(),
  stdout: (text) => { process.stdout.write(text); }, stderr: (text) => { process.stderr.write(text); } });

/** The usage text, ending in a newline: on stdout for `--help` or no command, on stderr after an unknown command. */
export const USAGE: string = `Usage: todo <command> [arguments]

Commands:
  add <title...>  Add a task
  list            List tasks
  done <id>       Mark a task as done
  remove <id>     Remove a task

Options:
  --help          Show this help

Tasks are stored in todos.json in the current directory unless TODO_FILE is set to a non-empty path.
`;

const isCommandName = (name: string): name is keyof typeof commands => Object.hasOwn(commands, name);
const showLineBreaks = (s: string): string => s.replace(/[\r\n]/g, (c) => (c === "\r" ? "\\r" : "\\n"));
function errorText(err: unknown): string {
  try { return err instanceof Error ? String(err.message) : String(err); } catch { return "unknown error"; }
}
const fail = (io: CliIo, text: string): number => { io.stderr(`Error: ${showLineBreaks(text)}\n`); return 1; };

/** Runs one invocation on the user arguments (`process.argv.slice(2)`) and returns the exit code: 0 for success, usage
 * or an already-done task, 1 otherwise. An unknown command writes its error, then `USAGE`, to `io.stderr`. A known
 * command reads the clock and loads the store first, so a storage failure outranks an argument error. A clock, command,
 * storage or working-directory failure writes one `Error: <message>` line to `io.stderr`, without a stack. Error lines
 * show CR and LF as `\r` and `\n`. Only `io` stream throws propagate; a failed success write follows any save. */
export function main(argv: readonly string[], io: CliIo = processIo()): number {
  const name = argv[0];
  if (name === undefined || name === "--help") {
    io.stdout(USAGE);
    return 0;
  }
  if (!isCommandName(name)) {
    io.stderr(`Error: unknown command "${showLineBreaks(name)}"\n${USAGE}`);
    return 1;
  }
  let now: string, result: CommandResult;
  try { now = io.now().toISOString(); } catch (err: unknown) { return fail(io, errorText(err)); }
  try {
    const file = resolveStorePath(io.env, io.cwd());
    result = commands[name](load(file), argv.slice(1), now);
    if (result.ok && result.changed) save(file, result.data);
  } catch (err: unknown) {
    return fail(io, errorText(err));
  }
  if (!result.ok) return fail(io, result.error);
  io.stdout(`${result.output}\n`);
  return 0;
}

// Both paths are canonicalised: an npm bin link reaches this file through a symlink (on Windows, a shim through a
// junction), and Node resolves the main module through it while process.argv[1] keeps the link (nodejs/node#57616).
// A canonicalisation that throws leaves the entry unverified, so nothing dispatches.
function isEntry(entry: string): boolean {
  try { return canonicalPath(entry) === canonicalPath(fileURLToPath(import.meta.url)); } catch { return false; }
}
const entry = process.argv[1];
if (entry !== undefined && isEntry(entry)) process.exitCode = main(process.argv.slice(2));
