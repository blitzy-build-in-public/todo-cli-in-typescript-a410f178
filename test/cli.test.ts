import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { main, USAGE, type CliIo } from "../src/cli.js";
import { load } from "../src/store.js";

// Compact, with no trailing newline: a save writes two-space indentation and a newline, so any rewrite changes
// these bytes.
const SEED =
  "{\"nextId\":3,\"tasks\":[{\"id\":1,\"title\":\"Buy milk\",\"done\":true,\"createdAt\":\"2026-01-01T00:00:00.000Z\"}," +
  "{\"id\":2,\"title\":\"Call Sam\",\"done\":false,\"createdAt\":\"2026-01-01T00:00:00.000Z\"}]}";
const NOW = "2026-01-01T00:00:00.000Z";

interface Result { code: number; stdout: string; stderr: string }

let dir: string;
let file: string;

const CHECKOUT = fs.realpathSync.native(fileURLToPath(new URL("..", import.meta.url)));

/** Throws unless `os.tmpdir()` is absolute and names a directory outside the checkout, so no test writes there. */
function checkTempBase(): void {
  const base = os.tmpdir();
  // path.join collapses ".." before any symlink is followed, so check the directory mkdtemp will actually use.
  const parent = path.dirname(path.join(base, "todo-test-"));
  if (!path.isAbsolute(base) || !path.isAbsolute(parent)) throw new Error(`temp directory is not absolute: ${base}`);
  // Filesystem identity, not path text, decides containment: case rules differ per volume, so folding case would
  // equate distinct directories on a case-sensitive one, and symlinks or aliases could hide the checkout.
  const checkout = fs.statSync(CHECKOUT, { bigint: true });
  // A real path holds no symlink or "..", so its lexical ancestors are its real ancestors.
  for (let ancestor = fs.realpathSync.native(parent); ; ancestor = path.dirname(ancestor)) {
    const id = fs.statSync(ancestor, { bigint: true });
    if (id.dev === checkout.dev && id.ino === checkout.ino) {
      throw new Error(`temp directory is inside the checkout ${CHECKOUT}: ${base}`);
    }
    if (path.dirname(ancestor) === ancestor) return;
  }
}

// Once per file: a failing beforeAll skips every test, so no beforeEach allocates and no afterEach sees an unset dir.
beforeAll(checkTempBase);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "todo-test-"));
  file = path.join(dir, "tasks.json");
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function run(args: readonly string[], env: CliIo["env"] = { TODO_FILE: file }, overrides: Partial<CliIo> = {}): Result {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    env,
    cwd: () => dir,
    stdout: (text) => { out.push(text); },
    stderr: (text) => { err.push(text); },
    now: () => new Date(NOW),
    ...overrides,
  };
  const code = main(args, io);
  return { code, stdout: out.join(""), stderr: err.join("") };
}

const bytes = (p: string): Buffer => fs.readFileSync(p);

function readable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Asserts a failed run whose stderr is exactly one LF-terminated line, `prefix` and a non-empty remainder, with no CR
 * and no stack-frame line.
 */
function expectErrorLine(r: Result, prefix: string): void {
  expect(r.code).toBe(1);
  expect(r.stdout).toBe("");
  expect(r.stderr.slice(0, prefix.length)).toBe(prefix);
  expect(r.stderr.slice(prefix.length).trim()).not.toBe("");
  expect(r.stderr.endsWith("\n")).toBe(true);
  expect(r.stderr.split("\n")).toHaveLength(2);
  expect(r.stderr).not.toContain("\r");
  // Only a line that begins with a frame is one; the same text inside a path or message is not.
  expect(r.stderr).not.toMatch(/(?:^|\n) {4}at /);
}

// Node's fs messages begin with the libuv code; the OS prose after it differs between systems and is not asserted.
const expectNativeError = (r: Result, code: string): void => expectErrorLine(r, `Error: ${code}:`);

const failure = (stderr: string): Result => ({ code: 1, stdout: "", stderr });
const success = (stdout: string): Result => ({ code: 0, stdout, stderr: "" });

describe("error and edge cases", () => {
  it("add rejects an empty or whitespace-only title", () => {
    fs.writeFileSync(file, SEED);
    const before = bytes(file);
    for (const args of [["add"], ["add", "   "]]) {
      expect(run(args)).toEqual(failure("Error: title is required\n"));
      expect(bytes(file).equals(before)).toBe(true);
    }
  });

  const invalidIds: [string, string[]][] = [
    ["no id", []],
    ["abc", ["abc"]],
    ["1.5", ["1.5"]],
    ["0", ["0"]],
    ["-1", ["-1"]],
    ["01", ["01"]],
    ["1 2", ["1", "2"]],
  ];
  it.each(invalidIds)("done and remove reject an invalid id: %s", (_label, ids) => {
    fs.writeFileSync(file, SEED);
    const before = bytes(file);
    for (const command of ["done", "remove"]) {
      expect(run([command, ...ids])).toEqual(failure("Error: id must be a positive integer\n"));
      expect(bytes(file).equals(before)).toBe(true);
    }
  });

  it("done and remove reject an unknown id", () => {
    fs.writeFileSync(file, SEED);
    const before = bytes(file);
    for (const command of ["done", "remove"]) {
      expect(run([command, "99"])).toEqual(failure("Error: no task with id 99\n"));
      expect(bytes(file).equals(before)).toBe(true);
    }
  });

  it("done on a completed task reports it and changes nothing", () => {
    fs.writeFileSync(file, SEED);
    const before = bytes(file);
    expect(run(["done", "1"])).toEqual(success("Task 1 is already done\n"));
    expect(bytes(file).equals(before)).toBe(true);
  });

  it("unknown command prints the error and usage", () => {
    fs.writeFileSync(file, SEED);
    const before = bytes(file);
    expect(run(["frobnicate"])).toEqual(failure("Error: unknown command \"frobnicate\"\n" + USAGE));
    expect(bytes(file).equals(before)).toBe(true);
  });

  it("list on a missing file prints \"No tasks.\" and does not create it", () => {
    expect(run(["list"])).toEqual(success("No tasks.\n"));
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("done on a missing file does not create it", () => {
    expect(run(["done", "1"])).toEqual(failure("Error: no task with id 1\n"));
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("corrupt file is reported and never overwritten: invalid JSON", () => {
    fs.writeFileSync(file, "{not json");
    const before = bytes(file);
    for (const args of [["add", "x"], ["list"]]) {
      // The reason is V8's parser message, whose wording is not part of the contract.
      expectErrorLine(run(args), `Error: cannot read ${path.resolve(file)}: `);
      expect(bytes(file).equals(before)).toBe(true);
    }
  });

  it("corrupt file is reported and never overwritten: wrong shape", () => {
    fs.writeFileSync(file, "{\"nextId\":\"1\",\"tasks\":[]}");
    const before = bytes(file);
    const expected = failure(`Error: cannot read ${path.resolve(file)}: nextId must be a positive integer\n`);
    for (const args of [["add", "x"], ["list"]]) {
      expect(run(args)).toEqual(expected);
      expect(bytes(file).equals(before)).toBe(true);
    }
  });

  it("missing directory is an I/O failure", () => {
    const missing = path.join(dir, "missing");
    for (const args of [["list"], ["add", "x"]]) {
      expectNativeError(run(args, { TODO_FILE: path.join(missing, "todos.json") }), "ENOENT");
    }
    expect(fs.existsSync(missing)).toBe(false);
  });

  it("directory as task file is an I/O failure", () => {
    const target = path.join(dir, "dir.json");
    fs.mkdirSync(target);
    for (const args of [["list"], ["add", "x"]]) {
      expectNativeError(run(args, { TODO_FILE: target }), "EISDIR");
    }
    expect(fs.statSync(target).isDirectory()).toBe(true);
    expect(fs.readdirSync(target)).toEqual([]);
  });

  it("permission denied is an I/O failure", (ctx) => {
    fs.writeFileSync(file, SEED);
    const before = bytes(file);
    const mode = fs.statSync(file).mode & 0o777;
    let r: Result | undefined;
    try {
      fs.chmodSync(file, 0o000);
      if (!readable(file)) r = run(["list"]);
    } finally {
      fs.chmodSync(file, mode);
    }
    if (r === undefined) {
      // Mode bits cannot deny this read (Windows, root, or an ACL bypass); the missing-directory and
      // directory-as-file tests still prove the I/O failure path here. Vitest 2.1 runs no afterEach hook for a
      // test that calls ctx.skip(), so the test removes its own directory first.
      fs.rmSync(dir, { recursive: true, force: true });
      ctx.skip();
      return;
    }
    expectNativeError(r, "EACCES");
    expect(bytes(file).equals(before)).toBe(true);
  });

  it("storage failure is reported before argument errors", () => {
    fs.writeFileSync(file, "{not json");
    const before = bytes(file);
    for (const args of [["add", ""], ["done", "abc"]]) {
      expectErrorLine(run(args), `Error: cannot read ${path.resolve(file)}: `);
      expect(bytes(file).equals(before)).toBe(true);
    }
    const missing = path.join(dir, "missing");
    expectNativeError(run(["add", ""], { TODO_FILE: path.join(missing, "todos.json") }), "ENOENT");
    expect(fs.existsSync(missing)).toBe(false);
  });

  it("add fails when ids are exhausted", () => {
    fs.writeFileSync(file, "{\"nextId\":9007199254740991,\"tasks\":[]}");
    const before = bytes(file);
    expect(run(["add", "x"])).toEqual(failure("Error: no more task ids available\n"));
    expect(bytes(file).equals(before)).toBe(true);
  });
});

describe("help and dispatch", () => {
  it("--help, --help add and no command print usage", () => {
    for (const args of [["--help"], ["--help", "add"], []]) {
      expect(run(args)).toEqual(success(USAGE));
    }
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("usage lists the four commands", () => {
    expect(USAGE).toBe([
      "Usage: todo <command> [arguments]",
      "",
      "Commands:",
      "  add <title...>  Add a task",
      "  list            List tasks",
      "  done <id>       Mark a task as done",
      "  remove <id>     Remove a task",
      "",
      "Options:",
      "  --help          Show this help",
      "",
      "Tasks are stored in todos.json in the current directory unless TODO_FILE is set to a non-empty path.",
      "",
    ].join("\n"));
  });

  it("-h, help and inherited names are unknown commands", () => {
    for (const name of ["-h", "help", "constructor", "ADD"]) {
      expect(run([name])).toEqual(failure(`Error: unknown command "${name}"\n` + USAGE));
    }
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("an unknown name shows its line breaks as escapes, keeping the error on one line", () => {
    // Every store access starts with io.cwd(), so a throwing cwd turns any access into a different result.
    const cwd = (): string => { throw new Error("the store must not be accessed"); };
    const names: [string, string][] = [
      ["frob\r\nnicate", "frob\\r\\nnicate"],
      ["a\rb\nc", "a\\rb\\nc"],
      ["tab\there\u001b", "tab\there\u001b"],
    ];
    for (const [name, shown] of names) {
      expect(run([name], undefined, { cwd })).toEqual(failure(`Error: unknown command "${shown}"\n` + USAGE));
    }
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("operands after the command word are never options", () => {
    expect(run(["add", "--help"])).toEqual(success("Added task 1: --help\n"));
    expect(load(file).tasks[0]?.title).toBe("--help");
  });
});

describe("success output", () => {
  it("add prints the added task", () => {
    expect(run(["add", "Buy", "milk"])).toEqual(success("Added task 1: Buy milk\n"));
  });

  it("list prints one line per task", () => {
    fs.writeFileSync(file, SEED);
    const before = bytes(file);
    expect(run(["list"])).toEqual(success("[x] 1 Buy milk\n[ ] 2 Call Sam\n"));
    expect(bytes(file).equals(before)).toBe(true);
  });

  it("done prints the completed task", () => {
    fs.writeFileSync(file, SEED);
    expect(run(["done", "2"])).toEqual(success("Completed task 2\n"));
    expect(load(file).tasks.find((t) => t.id === 2)?.done).toBe(true);
  });

  it("remove prints the removed task", () => {
    fs.writeFileSync(file, SEED);
    expect(run(["remove", "2"])).toEqual(success("Removed task 2\n"));
    expect(load(file)).toEqual({
      nextId: 3,
      tasks: [{ id: 1, title: "Buy milk", done: true, createdAt: "2026-01-01T00:00:00.000Z" }],
    });
  });
});

describe("defaults and injection", () => {
  it("uses todos.json in the working directory when TODO_FILE is unset", () => {
    expect(run(["add", "x"], {})).toEqual(success("Added task 1: x\n"));
    expect(load(path.join(dir, "todos.json")).tasks.map((t) => t.title)).toEqual(["x"]);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("records the injected clock as createdAt", () => {
    expect(run(["add", "x"]).code).toBe(0);
    expect(load(file).tasks[0]?.createdAt).toBe(NOW);
  });

  it("keeps a multi-line title on one list line", () => {
    // The add confirmation prints the title as stored; only list lines render line breaks as spaces.
    expect(run(["add", "Buy\nmilk"])).toEqual(success("Added task 1: Buy\nmilk\n"));
    expect(load(file).tasks[0]?.title).toBe("Buy\nmilk");
    expect(run(["list"])).toEqual(success("[ ] 1 Buy milk\n"));
  });
});

describe("error translation", () => {
  const thrown: [string, () => unknown, string][] = [
    ["an Error", () => new Error("uv_cwd"), "uv_cwd"],
    ["a string", () => "boom", "boom"],
    ["a null-prototype object", () => Object.create(null) as unknown, "unknown error"],
  ];
  it.each(thrown)("a working-directory failure that throws %s becomes one diagnostic", (_label, make, text) => {
    expect(run(["add", "x"], undefined, { cwd: () => { throw make(); } })).toEqual(failure(`Error: ${text}\n`));
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("a failing clock is not reported as a command or storage failure", () => {
    expect(() => run(["list"], undefined, { now: () => new Date(Number.NaN) })).toThrow(RangeError);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe("import contract", () => {
  it("a non-matching entry argument never dispatches", async () => {
    const savedArgv = process.argv;
    const savedTodoFile = process.env.TODO_FILE;
    const savedExitCode = process.exitCode;
    const target = path.join(dir, "tasks.json");
    const out = vi.spyOn(process.stdout, "write");
    const err = vi.spyOn(process.stderr, "write");
    try {
      process.argv = [process.execPath, path.join(dir, "other.js"), "add", "x"];
      process.env.TODO_FILE = target;
      // A fresh evaluation runs the module's entry guard again under the argv set above.
      vi.resetModules();
      await import("../src/cli.js");
      // A dispatched `add x` would have created the target and printed a confirmation.
      expect(fs.existsSync(target)).toBe(false);
      expect(out).not.toHaveBeenCalled();
      expect(err).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(savedExitCode);
    } finally {
      process.argv = savedArgv;
      if (savedTodoFile === undefined) delete process.env.TODO_FILE;
      else process.env.TODO_FILE = savedTodoFile;
      process.exitCode = savedExitCode;
      out.mockRestore();
      err.mockRestore();
    }
  });
});
