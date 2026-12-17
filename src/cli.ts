#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { commands, type CommandResult } from "./commands.js";
import { canonicalPath, load, resolveStorePath, save } from "./store.js";

/** Process-facing I/O for `main`: environment, working directory, standard streams and clock. */
export interface CliIo {
  env: Readonly<Record<string, string | undefined>>;
  cwd(): string;
  stdout(text: string): void;
  stderr(text: string): void;
  now(): Date;
}

const processIo = (): CliIo => ({
  env: process.env, cwd: () => process.cwd(), now: () => new Date(),
  stdout: (text) => { process.stdout.write(text); }, stderr: (text) => { process.stderr.write(text); },
});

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

/**
 * Runs one invocation on the user arguments (`process.argv.slice(2)`) and returns the exit code: 0 for success, usage
 * or an already-done task, 1 for an unknown command or a failure. An unknown command writes its error, with line breaks
 * (CR and LF) in the name shown as `\r` and `\n`, then `USAGE` to `io.stderr`. A known command loads the store before
 * it runs, so a storage failure outranks an argument error. Command, storage and working-directory failures go to
 * `io.stderr` as `Error: <message>`, without a stack, and `main` returns 1. Throws from the `io` stream and clock
 * callbacks, and an invalid clock date, propagate unhandled; a failed success write comes after any save.
 */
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
  const now = io.now().toISOString();
  let result: CommandResult;
  try {
    const file = resolveStorePath(io.env, io.cwd());
    result = commands[name](load(file), argv.slice(1), now);
    if (result.ok && result.changed) save(file, result.data);
  } catch (err: unknown) {
    result = { ok: false, error: errorText(err) };
  }
  if (result.ok) io.stdout(`${result.output}\n`);
  else io.stderr(`Error: ${result.error}\n`);
  return result.ok ? 0 : 1;
}

// Both paths are canonicalised: an npm bin link reaches this file through a symlink (on Windows, a shim through a
// junction), and Node resolves the main module through it while process.argv[1] keeps the link (nodejs/node#57616).
const entry = process.argv[1];
if (entry !== undefined && canonicalPath(entry) === canonicalPath(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
