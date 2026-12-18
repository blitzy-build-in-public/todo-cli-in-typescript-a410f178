import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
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

/** The checkout's real path, which no fixture directory may lie inside. */
const CHECKOUT = fs.realpathSync.native(fileURLToPath(new URL("..", import.meta.url)));

/**
 * Throws unless `os.tmpdir()` is absolute and the directory `mkdtempSync` allocates fixtures in lies outside the
 * checkout, so no test writes into the repository. That directory is the parent of the joined `todo-test-` prefix,
 * not `os.tmpdir()` itself: `path.join` collapses `..` before symlinks resolve, so `<checkout>/link/..` is checked as
 * `<checkout>`. Filesystem identity, not path text, decides containment: no ancestor of that directory's real path may
 * share the checkout's device and inode, so a symlink, bind mount or case variant cannot hide the checkout. A missing
 * directory fails with the native `realpathSync` error. It runs once in `beforeAll`, so a refusal skips every test
 * before `beforeEach` allocates anything or `afterEach` runs.
 */
function assertExternalTempBase(): void {
  const base = os.tmpdir();
  if (!path.isAbsolute(base)) {
    throw new Error(`temp base is not an absolute path: ${base}`);
  }
  const real = fs.realpathSync.native(path.dirname(path.join(base, "todo-test-")));
  const checkout = fs.statSync(CHECKOUT, { bigint: true });
  // A real path holds no symlink or "..", so its lexical ancestors are its real ancestors.
  for (let ancestor = real; ; ancestor = path.dirname(ancestor)) {
    const id = fs.statSync(ancestor, { bigint: true });
    if (id.dev === checkout.dev && id.ino === checkout.ino) {
      throw new Error(`temp base ${base} (real path ${real}) is inside the checkout ${CHECKOUT}`);
    }
    if (path.dirname(ancestor) === ancestor) {
      return;
    }
  }
}

beforeAll(() => {
  assertExternalTempBase();
});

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

  it.each<[value: unknown]>([
    [1],
    [true],
    [{}],
    [["x.json"]],
  ])("defaults to todos.json in cwd when TODO_FILE is the non-string %j", (value) => {
    const env = { TODO_FILE: value } as unknown as Record<string, string>;
    expect(resolveStorePath(env, dir)).toBe(path.join(dir, "todos.json"));
  });

  it("reads TODO_FILE once", () => {
    let reads = 0;
    const env = {
      get TODO_FILE(): string {
        reads += 1;
        return reads === 1 ? "first.json" : "second.json";
      },
    };
    expect(resolveStorePath(env, dir)).toBe(path.resolve(dir, "first.json"));
    expect(reads).toBe(1);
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
    ["a missing nextId", JSON.stringify({ tasks: [] }), "nextId must be a positive integer"],
    ["a string nextId", fileText("1", []), "nextId must be a positive integer"],
    ["a zero nextId", fileText(0, []), "nextId must be a positive integer"],
    ["a fractional nextId", fileText(1.5, []), "nextId must be a positive integer"],
    ["an unsafe nextId", fileText(9007199254740992, []), "nextId must be a positive integer"],
    ["missing tasks", JSON.stringify({ nextId: 1 }), "tasks must be an array"],
    ["an object as tasks", fileText(1, {}), "tasks must be an array"],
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

  // Raw bytes, which lossy decoding would accept as U+FFFD. Only the prefix and a non-empty reason are asserted.
  it("reports malformed UTF-8 and leaves the file's bytes unchanged", () => {
    const [before = "", after = ""] = fileText(2, [taskJson({ title: "|" })]).split("|");
    const bytes = Buffer.concat([Buffer.from(before), Buffer.from([0xff, 0xfe]), Buffer.from(after)]);
    expect(JSON.parse(bytes.toString("utf8"))).toMatchObject({ tasks: [{ title: "\uFFFD\uFFFD" }] });
    fs.writeFileSync(file, bytes);
    const error = thrown(() => load(file));
    const prefix = `cannot read ${path.resolve(file)}: `;
    expect(error).toBeInstanceOf(Error);
    const message = error instanceof Error ? error.message : "";
    expect(message.startsWith(prefix)).toBe(true);
    expect(message.slice(prefix.length)).not.toBe("");
    expect(fs.readFileSync(file).equals(bytes)).toBe(true);
  });

  it("accepts a title holding an encoded U+FFFD", () => {
    writeRaw(fileText(2, [taskJson({ title: "a\uFFFDb" })]));
    expect(fs.readFileSync(file).includes(Buffer.from([0xef, 0xbf, 0xbd]))).toBe(true);
    expect(load(file).tasks[0]?.title).toBe("a\uFFFDb");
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
    writeRaw(fileText(1, []));
    save(file, DATA);
    expect(fs.readFileSync(file, "utf8")).toBe(JSON.stringify(DATA, null, 2) + "\n");
    expect(fs.readdirSync(dir)).toEqual(["todos.json"]);
  });

  // Windows has no POSIX mode bits, so there is nothing to assert there.
  it.skipIf(process.platform === "win32")("creates the saved file with owner-only permissions", () => {
    save(file, DATA);
    expect(fs.statSync(file).mode & 0o077).toBe(0);
  });

  // Windows symlinks need extra privileges, so the link fixtures run on Linux and macOS only.
  it.skipIf(process.platform === "win32")("saves through a symlink into the linked file and keeps the link", () => {
    const real = path.join(dir, "real.json");
    fs.writeFileSync(real, fileText(1, []));
    fs.symlinkSync("real.json", file);
    save(file, DATA);
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(file)).toBe("real.json");
    expect(fs.readFileSync(real, "utf8")).toBe(JSON.stringify(DATA, null, 2) + "\n");
    expect(fs.readdirSync(dir).sort()).toEqual(["real.json", "todos.json"]);
  });

  it("round-trips the largest safe ids", () => {
    const data: TodoData = {
      nextId: 9007199254740991,
      tasks: [{ id: 9007199254740990, title: "Last", done: false, createdAt: "2026-01-01T00:00:00.000Z" }],
    };
    save(file, data);
    expect(load(file)).toEqual(data);
  });

  it("writes keys as nextId, tasks and id, title, done, createdAt whatever order the caller built", () => {
    const reordered: TodoData = {
      tasks: DATA.tasks.map(({ id, title, done, createdAt }) => ({ createdAt, done, title, id })),
      nextId: DATA.nextId,
    };
    expect(JSON.stringify(reordered)).not.toBe(JSON.stringify(DATA));
    save(file, reordered);
    expect(fs.readFileSync(file, "utf8")).toBe(JSON.stringify(DATA, null, 2) + "\n");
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

  // Windows symlinks need extra privileges, so the link fixtures run on Linux and macOS only.
  it.skipIf(process.platform === "win32").each([
    ["a direct link", ["todos.json"]],
    ["a two-link chain", ["todos.json", "hop.json"]],
  ])("a dangling link ending at the candidate is refused: %s", (_label, links) => {
    const candidate = ".todo-0123456789ab.tmp";
    links.forEach((name, i) => fs.symlinkSync(links[i + 1] ?? candidate, path.join(dir, name)));
    const error = thrown(() => save(file, DATA, () => "0123456789ab"));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: `temporary file name collides with ${path.resolve(file)}` });
    expect(fs.readlinkSync(file)).toBe(links[1] ?? candidate);
    expect(fs.readdirSync(dir).sort()).toEqual([...links].sort());
  });

  // The Check compares the name `file` gives, so a live link named like the candidate is refused, not left to EEXIST.
  it.skipIf(process.platform === "win32")("a live link named like the candidate is refused", () => {
    const real = path.join(dir, "real.json");
    const link = path.join(dir, ".todo-0123456789ab.tmp");
    fs.writeFileSync(real, fileText(1, []));
    const before = fs.readFileSync(real);
    fs.symlinkSync("real.json", link);
    const error = thrown(() => save(link, DATA, () => "0123456789ab"));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: `temporary file name collides with ${path.resolve(link)}` });
    expect(fs.readlinkSync(link)).toBe("real.json");
    expect(fs.readFileSync(real).equals(before)).toBe(true);
    expect(fs.readdirSync(dir).sort()).toEqual([".todo-0123456789ab.tmp", "real.json"]);
  });

  // Linux only: other systems refuse non-UTF-8 names. Read lossily, the hop's name would miss the candidate.
  it.skipIf(process.platform !== "linux")("a dangling chain through a non-UTF-8 link name is refused", () => {
    const hop = Buffer.from([0x62, 0xff, 0x2e, 0x6a]);
    const hopPath = Buffer.concat([Buffer.from(dir + path.sep), hop]);
    fs.symlinkSync(hop, file);
    fs.symlinkSync(".todo-0123456789ab.tmp", hopPath);
    const error = thrown(() => save(file, DATA, () => "0123456789ab"));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: `temporary file name collides with ${path.resolve(file)}` });
    expect(fs.readlinkSync(file, "buffer").equals(hop)).toBe(true);
    expect(fs.readlinkSync(hopPath, "utf8")).toBe(".todo-0123456789ab.tmp");
    const names = fs.readdirSync(dir, { encoding: "buffer" }).map((n) => n.toString("hex"));
    expect(names.sort()).toEqual([hop.toString("hex"), Buffer.from("todos.json").toString("hex")].sort());
  });

  // A link ending in another directory does not alias the candidate, so it is replaced like any dangling link.
  it.skipIf(process.platform === "win32")("a dangling link ending at the candidate name elsewhere is replaced", () => {
    fs.mkdirSync(path.join(dir, "sub"));
    fs.symlinkSync(path.join("sub", ".todo-0123456789ab.tmp"), file);
    save(file, DATA, () => "0123456789ab");
    expect(fs.lstatSync(file).isFile()).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe(JSON.stringify(DATA, null, 2) + "\n");
    expect(fs.readdirSync(path.join(dir, "sub"))).toEqual([]);
    expect(fs.readdirSync(dir).sort()).toEqual(["sub", "todos.json"]);
  });

  it.each<unknown>(["/../../escape", "sub/x", "a\\b", "a:b", "", "..", undefined])(
    "an unsafe suffix is refused before anything is created: %j",
    (id) => {
      const nested = path.join(dir, "sub", "todos.json");
      fs.mkdirSync(path.dirname(nested));
      const error = thrown(() => save(nested, DATA, () => id as string));
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ message: `invalid temporary file suffix ${String(id)}` });
      expect(fs.readdirSync(dir)).toEqual(["sub"]);
      expect(fs.readdirSync(path.dirname(nested))).toEqual([]);
    },
  );

  // The unnamed-stream form and the candidate's 8.3 short names, also after four collisions, alias it on Windows.
  it.skipIf(process.platform !== "win32").each([".todo-0123456789ab.tmp::$DATA", "TODO-0~1.TMP", "TOAB12~5.TMP"])(
    "a Windows alias of the candidate is refused: %s",
    (name) => {
      const target = path.join(dir, name);
      const error = thrown(() => save(target, DATA, () => "0123456789ab"));
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ message: `temporary file name collides with ${path.resolve(target)}` });
      expect(fs.readdirSync(dir)).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32").each([".todo-0123456789ab.tmp::$DATA", "TODO-0~1.TMP"])(
    "a Windows alias name is an ordinary file name elsewhere: %s",
    (name) => {
      const target = path.join(dir, name);
      save(target, DATA, () => "0123456789ab");
      expect(load(target)).toEqual(DATA);
      expect(fs.readdirSync(dir)).toEqual([name]);
    },
  );

  // Outside the candidate's 8.3 family, so it is a distinct file on every OS.
  it("an existing file with an 8.3-style name is replaced", () => {
    const target = path.join(dir, "report~1.tmp");
    fs.writeFileSync(target, fileText(1, []));
    save(target, DATA, () => "0123456789ab");
    expect(load(target)).toEqual(DATA);
    expect(fs.readdirSync(dir)).toEqual(["report~1.tmp"]);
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
