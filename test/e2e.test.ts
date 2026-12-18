import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const repo = fileURLToPath(new URL("..", import.meta.url));
const testTimeoutMs = 30_000;
const stepTimeoutMs = 10_000;

// Fixtures must never land in the checkout, and a relative base would reach the child, which runs in
// <root>/work, as a TODO_FILE it resolves against that directory. Filesystem identity, not path text,
// decides containment, so symlinks, "..", and case rules cannot hide the checkout. The verified realpath
// is returned for allocation and cleanup, so an alias that changes after the check cannot redirect them.
function externalTempParent(): string {
  const base = os.tmpdir();
  // The directory a "todo-test-" prefix names: path.join collapses ".." before any symlink is followed.
  const parent = path.dirname(path.join(base, "todo-test-"));
  if (!path.isAbsolute(parent)) throw new Error(`temporary directory must be absolute: ${base}`);
  const repoId = fs.statSync(repo, { bigint: true });
  const canonical = fs.realpathSync.native(parent);
  // A realpath holds no symlink or "..", so its lexical ancestors are its real ancestors.
  for (let dir = canonical; ; dir = path.dirname(dir)) {
    const id = fs.statSync(dir, { bigint: true });
    if (id.dev === repoId.dev && id.ino === repoId.ino) {
      throw new Error(`temporary directory ${base} is inside the repository ${repo}`);
    }
    if (path.dirname(dir) === dir) return canonical;
  }
}

const steps: ReadonlyArray<readonly [args: readonly string[], stdout: string]> = [
  [["add", "Buy milk"], "Added task 1: Buy milk\n"],
  [["add", "Call Sam"], "Added task 2: Call Sam\n"],
  [["done", "1"], "Completed task 1\n"],
  [["list"], "[x] 1 Buy milk\n[ ] 2 Call Sam\n"],
  [["remove", "2"], "Removed task 2\n"],
  [["list"], "[x] 1 Buy milk\n"],
];

describe("compiled CLI", () => {
  let root: string | undefined;
  let work: string;
  let dataFile: string;

  beforeAll(() => {
    if (!fs.existsSync(cli)) throw new Error("dist/cli.js not found: run npm run build");
  });

  beforeEach(() => {
    root = undefined;
    root = fs.mkdtempSync(path.join(externalTempParent(), "todo-test-"));
    work = path.join(root, "work");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(work);
    fs.mkdirSync(dataDir);
    // Deliberately not the default <work>/todos.json, so the final checks prove TODO_FILE was honoured.
    dataFile = path.join(dataDir, "tasks.json");
  });

  afterEach(() => {
    if (root !== undefined) fs.rmSync(root, { recursive: true, force: true });
  });

  it("runs add, done, list and remove end to end", () => {
    // spawnSync blocks the event loop, so Vitest's timer cannot interrupt a step. The test enforces its own
    // 30 s budget instead: it starts no step once the budget is spent and gives each child at most the
    // remaining budget, never more than 10 s. SIGKILL cannot be ignored, so an overdue child ends and
    // spawnSync returns (on Windows Node terminates the process regardless of the signal).
    const deadline = performance.now() + testTimeoutMs;
    for (const [args, stdout] of steps) {
      const label = args.join(" ");
      // Whole milliseconds, at least 1: spawnSync rejects a fractional timeout and reads 0 as none.
      const remainingMs = Math.floor(deadline - performance.now());
      expect(remainingMs, `ms left before ${label}`).toBeGreaterThan(0);
      // No shell, so "Buy milk" reaches the CLI as one argument on every OS.
      const result = spawnSync(process.execPath, [cli, ...args], {
        cwd: work,
        env: { ...process.env, TODO_FILE: dataFile },
        encoding: "utf8",
        timeout: Math.min(stepTimeoutMs, remainingMs),
        killSignal: "SIGKILL",
      });
      expect(result.error, label).toBeUndefined();
      expect(result.status, label).toBe(0);
      expect(result.stderr, label).toBe("");
      expect(result.stdout, label).toBe(stdout);
    }
    expect(fs.existsSync(dataFile)).toBe(true);
    expect(fs.existsSync(path.join(work, "todos.json"))).toBe(false);
  }, testTimeoutMs);
});
