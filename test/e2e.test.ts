import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const repo = fileURLToPath(new URL("..", import.meta.url));
const testTimeoutMs = 30_000;

// Fixtures must never land in the checkout, and a relative base would reach the child, which runs in
// <root>/work, as a TODO_FILE it resolves against that directory. Filesystem identity, not path text,
// decides containment, so symlinks, "..", and case rules cannot hide the checkout.
function assertExternalTempBase(): void {
  const base = os.tmpdir();
  // The directory mkdtempSync allocates in: path.join collapses ".." before any symlink is followed.
  const parent = path.dirname(path.join(base, "todo-test-"));
  if (!path.isAbsolute(parent)) throw new Error(`temporary directory must be absolute: ${base}`);
  const repoId = fs.statSync(repo, { bigint: true });
  // A realpath holds no symlink or "..", so its lexical ancestors are its real ancestors.
  for (let dir = fs.realpathSync.native(parent); ; dir = path.dirname(dir)) {
    const id = fs.statSync(dir, { bigint: true });
    if (id.dev === repoId.dev && id.ino === repoId.ino) {
      throw new Error(`temporary directory ${base} is inside the repository ${repo}`);
    }
    if (path.dirname(dir) === dir) return;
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
    assertExternalTempBase();
    root = fs.mkdtempSync(path.join(os.tmpdir(), "todo-test-"));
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
    // spawnSync blocks the event loop, so the runner's timer cannot fire during the steps: the budget is
    // checked after each child, and an in-flight child stays bounded by its own timeout.
    const started = performance.now();
    for (const [args, stdout] of steps) {
      // No shell, so "Buy milk" reaches the CLI as one argument on every OS.
      const result = spawnSync(process.execPath, [cli, ...args], {
        cwd: work,
        env: { ...process.env, TODO_FILE: dataFile },
        encoding: "utf8",
        timeout: 10_000,
      });
      const label = args.join(" ");
      expect(result.error, label).toBeUndefined();
      expect(result.status, label).toBe(0);
      expect(result.stderr, label).toBe("");
      expect(result.stdout, label).toBe(stdout);
      expect(performance.now() - started, `elapsed ms after ${label}`).toBeLessThanOrEqual(testTimeoutMs);
    }
    expect(fs.existsSync(dataFile)).toBe(true);
    expect(fs.existsSync(path.join(work, "todos.json"))).toBe(false);
  }, testTimeoutMs);
});
