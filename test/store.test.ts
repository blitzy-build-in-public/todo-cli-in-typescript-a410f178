import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { canonicalPath, load, resolveStorePath, save } from "../src/store.js";
import type { TodoData } from "../src/commands.js";

const DATA: TodoData = {
  nextId: 3,
  tasks: [
    { id: 1, title: "Buy milk", done: true, createdAt: "2026-01-01T00:00:00.000Z" },
    { id: 2, title: "Call Sam", done: false, createdAt: "2026-01-01T00:00:00.000Z" },
  ],
};

const TEMP_NAME = /^\.todo-.*\.tmp$/i;

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "todo-test-"));
  file = path.join(dir, "todos.json");
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Returns what `fn` throws, so tests can assert exact messages and error properties rather than substrings. */
function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err: unknown) {
    return err;
  }
  throw new Error("expected the call to throw");
}

function writeRaw(text: string): void {
  fs.writeFileSync(file, text);
}

/** A valid task object with fields replaced; a field set to `undefined` is omitted when serialised. */
function taskJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: 1, title: "t", done: false, createdAt: "2026-01-01T00:00:00.000Z", ...overrides };
}

function fileText(nextId: unknown, tasks: unknown): string {
  return JSON.stringify({ nextId, tasks });
}

describe("resolveStorePath", () => {
  it("uses an absolute TODO_FILE", () => {
    const cwd = path.join(dir, "elsewhere");
    expect(resolveStorePath({ TODO_FILE: path.join(dir, "abs.json") }, cwd)).toBe(path.resolve(dir, "abs.json"));
  });

  it("resolves a relative TODO_FILE against cwd", () => {
    expect(resolveStorePath({ TODO_FILE: path.join("data", "tasks.json") }, dir)).toBe(
      path.resolve(dir, "data", "tasks.json"),
    );
  });

  it("defaults to todos.json in cwd when TODO_FILE is unset or empty", () => {
    for (const env of [{}, { TODO_FILE: undefined }, { TODO_FILE: "" }]) {
      expect(resolveStorePath(env, dir)).toBe(path.join(dir, "todos.json"));
    }
  });
});

describe("load", () => {
  it("loads a missing file in an existing directory as an empty list", () => {
    expect(load(file)).toEqual({ nextId: 1, tasks: [] });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("throws ENOENT for a file in a missing directory", () => {
    const error = thrown(() => load(path.join(dir, "missing", "todos.json")));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ code: "ENOENT" });
    expect(fs.existsSync(path.join(dir, "missing"))).toBe(false);
  });

  // The parser's wording is V8-specific, so only the prefix and a non-empty reason are asserted.
  it.each(["{not json", ""])("reports invalid JSON with the parser message: %j", (text) => {
    writeRaw(text);
    const error = thrown(() => load(file));
    const prefix = `cannot read ${path.resolve(file)}: `;
    expect(error).toBeInstanceOf(Error);
    const message = error instanceof Error ? error.message : "";
    expect(message.startsWith(prefix)).toBe(true);
    expect(message.slice(prefix.length)).not.toBe("");
  });

  it.each([
    ["a top-level array", "[]", "expected an object"],
    ["null", "null", "expected an object"],
    ["a number", "42", "expected an object"],
    ["a missing nextId", '{"tasks":[]}', "nextId must be a positive integer"],
    ["a string nextId", '{"nextId":"1","tasks":[]}', "nextId must be a positive integer"],
    ["a zero nextId", '{"nextId":0,"tasks":[]}', "nextId must be a positive integer"],
    ["a fractional nextId", '{"nextId":1.5,"tasks":[]}', "nextId must be a positive integer"],
    ["an unsafe nextId", '{"nextId":9007199254740992,"tasks":[]}', "nextId must be a positive integer"],
    ["missing tasks", '{"nextId":1}', "tasks must be an array"],
    ["an object as tasks", '{"nextId":1,"tasks":{}}', "tasks must be an array"],
    ["a null task", fileText(2, [null]), "invalid task at index 0"],
    ["an array task", fileText(2, [[]]), "invalid task at index 0"],
    ["a string id", fileText(2, [taskJson({ id: "1" })]), "invalid task at index 0"],
    ["a zero id", fileText(2, [taskJson({ id: 0 })]), "invalid task at index 0"],
    ["a numeric title", fileText(2, [taskJson({ title: 5 })]), "invalid task at index 0"],
    ["a string done", fileText(2, [taskJson({ done: "no" })]), "invalid task at index 0"],
    ["a missing createdAt", fileText(2, [taskJson({ createdAt: undefined })]), "invalid task at index 0"],
    ["an invalid second task", fileText(3, [taskJson(), taskJson({ id: 2, title: null })]), "invalid task at index 1"],
    ["a duplicate id", fileText(3, [taskJson(), taskJson()]), "invalid task id 1"],
    ["an id not below nextId", fileText(2, [taskJson({ id: 2 })]), "invalid task id 2"],
    // Rule 5 runs on each element right after rule 4, so the duplicate is reported before the later null task.
    ["a duplicate before an invalid task", fileText(3, [taskJson(), taskJson(), null]), "invalid task id 1"],
  ])("reports a wrong shape: %s", (_label, text, reason) => {
    writeRaw(text);
    const error = thrown(() => load(file));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: `cannot read ${path.resolve(file)}: ${reason}` });
  });

  it.each(["2026-12-16T21:31:00.000Z", "+012026-01-01T00:00:00.000Z"])(
    "accepts canonical createdAt values: %s",
    (createdAt) => {
      writeRaw(fileText(2, [taskJson({ createdAt })]));
      expect(load(file).tasks[0]?.createdAt).toBe(createdAt);
    },
  );

  it.each([
    "yesterday",
    "2026-12-16T21:31:00Z",
    "2026-12-16T21:31:00.000+01:00",
    "2026-02-30T00:00:00.000Z",
    // Matches the timestamp pattern but parses to an invalid date, on which toISOString() would throw RangeError.
    "2026-13-01T00:00:00.000Z",
  ])("rejects non-canonical createdAt values: %s", (createdAt) => {
    writeRaw(fileText(2, [taskJson({ createdAt })]));
    const error = thrown(() => load(file));
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(RangeError);
    expect(error).toMatchObject({ message: `cannot read ${path.resolve(file)}: invalid task at index 0` });
  });

  it("drops unknown properties", () => {
    writeRaw(JSON.stringify({ nextId: 2, extra: true, tasks: [taskJson({ tag: "home" })] }));
    const known: TodoData = {
      nextId: 2,
      tasks: [{ id: 1, title: "t", done: false, createdAt: "2026-01-01T00:00:00.000Z" }],
    };
    const loaded = load(file);
    expect(loaded).toStrictEqual(known);
    save(file, loaded);
    expect(fs.readFileSync(file, "utf8")).toBe(JSON.stringify(known, null, 2) + "\n");
  });
});

describe("save and load", () => {
  it("round-trips data through a temporary directory", () => {
    save(file, DATA);
    expect(load(file)).toEqual(DATA);
  });

  it("leaves no temporary file after a successful save", () => {
    save(file, DATA);
    expect(fs.readdirSync(dir)).toEqual(["todos.json"]);
  });

  it("replaces an existing file with two-space indentation and a trailing newline", () => {
    writeRaw('{"nextId":1,"tasks":[]}');
    save(file, DATA);
    expect(fs.readFileSync(file, "utf8")).toBe(JSON.stringify(DATA, null, 2) + "\n");
    expect(fs.readdirSync(dir)).toEqual(["todos.json"]);
  });

  // Windows has no POSIX mode bits, so there is nothing to assert there.
  it.skipIf(process.platform === "win32")("creates the saved file with owner-only permissions", () => {
    save(file, DATA);
    expect(fs.statSync(file).mode & 0o077).toBe(0);
  });

  it("round-trips the largest safe ids", () => {
    const data: TodoData = {
      nextId: 9007199254740991,
      tasks: [{ id: 9007199254740990, title: "Last", done: false, createdAt: "2026-01-01T00:00:00.000Z" }],
    };
    save(file, data);
    expect(load(file)).toEqual(data);
  });
});

describe("save failures", () => {
  it("failed save removes its temporary file", () => {
    const target = path.join(dir, "target");
    const inner = path.join(target, "inner.txt");
    fs.mkdirSync(target);
    fs.writeFileSync(inner, "inner");
    const error = thrown(() => save(target, DATA));
    expect(error).toBeInstanceOf(Error);
    // The code differs per OS (EISDIR, EPERM), but the syscall proves the failure came after acquisition.
    expect(error).toMatchObject({ syscall: "rename" });
    expect(fs.readdirSync(dir).filter((n) => TEMP_NAME.test(n))).toEqual([]);
    expect(fs.statSync(target).isDirectory()).toBe(true);
    expect(fs.readFileSync(inner, "utf8")).toBe("inner");
  });

  it("an existing temporary candidate is never removed", () => {
    const candidate = path.join(dir, ".todo-0123456789ab.tmp");
    fs.writeFileSync(candidate, "keep");
    const error = thrown(() => save(file, DATA, () => "0123456789ab"));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ code: "EEXIST" });
    expect(fs.readFileSync(candidate, "utf8")).toBe("keep");
    expect(fs.existsSync(file)).toBe(false);
  });

  it("a candidate that names the target is refused", () => {
    for (const name of [".todo-0123456789ab.tmp", ".TODO-0123456789AB.TMP"]) {
      const target = path.join(dir, name);
      const error = thrown(() => save(target, DATA, () => "0123456789ab"));
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ message: `temporary file name collides with ${path.resolve(target)}` });
      expect(fs.readdirSync(dir)).toEqual([]);
    }
  });
});

// Symlinks are not created here because they need extra privileges on Windows.
describe("canonicalPath", () => {
  it("resolves an existing path to its real path", () => {
    expect(canonicalPath(dir)).toBe(fs.realpathSync.native(dir));
  });

  it("falls back to path.resolve for a missing path", () => {
    expect(canonicalPath(path.join(dir, "missing.js"))).toBe(path.resolve(dir, "missing.js"));
  });
});

