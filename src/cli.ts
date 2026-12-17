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

/**
 * Runs one invocation on the user arguments (`process.argv.slice(2)`) and returns the exit code: 0 for success, usage
 * or an already-done task, 1 for any error. The store loads before the command runs, so a storage failure outranks an
 * argument error. Failures go to `io.stderr` as one `Error: <message>` line and are never thrown.
 */
export function main(argv: readonly string[], io: CliIo = processIo()): number {
  const name = argv[0];
  if (name === undefined || name === "--help") {
    io.stdout(USAGE);
    return 0;
  }
  if (!isCommandName(name)) {
    io.stderr(`Error: unknown command "${name}"\n${USAGE}`);
    return 1;
  }
  let result: CommandResult;
  try {
    const file = resolveStorePath(io.env, io.cwd());
    result = commands[name](load(file), argv.slice(1), io.now().toISOString());
    if (result.ok && result.changed) save(file, result.data);
  } catch (err: unknown) {
    result = { ok: false, error: err instanceof Error ? err.message : String(err) };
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
