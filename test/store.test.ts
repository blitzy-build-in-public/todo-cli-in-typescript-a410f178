import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, type TaskContext } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalPath, load, resolveStorePath, save } from "../src/store.js";
import type { TodoData } from "../src/commands.js";

// A pass-through copy of node:fs, so tests can spy on the calls save makes; unspied, every function is the real one.
vi.mock("node:fs", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:fs")>()) }));

/** Deep-freezes `data`. ES modules run in strict mode, so a save that mutates its input throws and fails the test. */
function frozen(data: TodoData): TodoData {
  data.tasks.forEach((t) => Object.freeze(t));
  Object.freeze(data.tasks);
  return Object.freeze(data);
}

// Frozen, so no save can alter the oracle that later expectations compare against.
const DATA: TodoData = frozen({
  nextId: 3,
  tasks: [
    { id: 1, title: "Buy milk", done: true, createdAt: "2026-01-01T00:00:00.000Z" },
    { id: 2, title: "Call Sam", done: false, createdAt: "2026-01-01T00:00:00.000Z" },
  ],
});

// The bytes a save of DATA must write, captured before any save runs, so no save can alter the expectation.
const DATA_TEXT = JSON.stringify(DATA, null, 2) + "\n";

const TEMP_NAME = /^\.todo-.*\.tmp$/i;

let dir: string;
let file: string;
// Set only once this test's mkdtempSync returns, so teardown never removes a directory a failed setup did not acquire.
let allocated: string | undefined;

/** The checkout's real path, which no fixture directory may lie inside. */
const CHECKOUT = fs.realpathSync.native(fileURLToPath(new URL("..", import.meta.url)));

/**
 * A Linux mount: its id, its filesystem as `major:minor`, the directory of that filesystem it exposes, where, the
 * filesystem's type, and the filesystem's options, such as an overlay's `upperdir=<path>`.
 */
interface Mount {
  id: string;
  device: string;
  root: string;
  mountPoint: string;
  type: string;
  options: string[];
}

/** A filesystem as `major:minor`, and a directory's path within it. */
interface Place {
  device: string;
  inner: string;
}

/** A directory's place, with the mount serving it. */
interface Served extends Place {
  mount: Mount;
}

/** True when `inner` equals `ancestor` or lies beneath it on a path-segment boundary; `/` contains every path. */
function beneath(inner: string, ancestor: string): boolean {
  return ancestor === "/" || inner === ancestor || inner.startsWith(`${ancestor}/`);
}

/**
 * Returns every mount `/proc/self/mountinfo` lists, covered mounts included, with the kernel's octal `\NNN` escapes
 * (`\040` for a space) decoded in its paths, type and options. A read error, and a mount line without the filesystem
 * fields, propagate.
 */
function linuxMounts(): Mount[] {
  const decode = (field: string): string =>
    field.replace(/\\([0-7]{3})/g, (_escape: string, code: string) => String.fromCharCode(parseInt(code, 8)));
  const mounts: Mount[] = [];
  for (const line of fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n")) {
    // Fields: mount id, parent id, major:minor, root, mount point, mount options, any optional fields, a lone "-",
    // then filesystem type, source and filesystem options. A "," inside an option is escaped, so a bare one separates.
    const fields = line.split(" ");
    const [id, , device, root, mountPoint] = fields;
    if (id !== undefined && device !== undefined && root !== undefined && mountPoint !== undefined) {
      const separator = fields.indexOf("-", 6);
      const type = separator === -1 ? undefined : fields[separator + 1];
      const options = separator === -1 ? undefined : fields[separator + 3];
      if (type === undefined || options === undefined) {
        throw new Error(`cannot read the filesystem fields of mount ${id} in /proc/self/mountinfo`);
      }
      mounts.push({
        id,
        device,
        root: decode(root),
        mountPoint: decode(mountPoint),
        type: decode(type),
        options: options.split(",").map(decode),
      });
    }
  }
  return mounts;
}

// Linux's generic O_PATH, which fs.constants does not export; every architecture Node ships Linux builds for (x64,
// arm64, armv7, ppc64le, s390x, riscv64, loong64) uses it. It needs only search permission, so a write-only temp
// directory still qualifies.
const O_PATH = 0o10000000;

/**
 * Returns the filesystem holding the Linux file or directory at the real path `real`, its path within that
 * filesystem, and the mount that serves the opened path, read from that mount rather than inferred from the path
 * text. An `O_PATH` open needs no read permission and writes nothing, not even an overlay copy-up. Throws when that
 * mount is not in `mounts` or `real` lies outside its mount point; an error reading `/proc` propagates.
 */
function placeOf(real: string, mounts: readonly Mount[]): Served {
  const fd = fs.openSync(real, O_PATH);
  let fdinfo: string;
  try {
    fdinfo = fs.readFileSync(`/proc/self/fdinfo/${fd}`, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  const id = /^mnt_id:\s*(\d+)$/m.exec(fdinfo)?.[1];
  const mount = mounts.find((m) => m.id === id);
  if (id === undefined || mount === undefined) {
    throw new Error(`cannot find the mount serving ${real} in /proc/self/mountinfo`);
  }
  const relative = path.posix.relative(mount.mountPoint, real);
  if (relative === ".." || relative.startsWith("../") || path.posix.isAbsolute(relative)) {
    throw new Error(`${real} lies outside its mount point ${mount.mountPoint}`);
  }
  return { device: mount.device, inner: path.posix.join(mount.root, relative), mount };
}

/** The device and inode of `directory`, which name one directory whatever path reaches it. */
function identity(directory: string): string {
  const id = fs.statSync(directory, { bigint: true });
  return `${id.dev}:${id.ino}`;
}

/** A checkout directory as the walk read it: its path, its device and inode, and its entries. */
interface CheckoutDirectory {
  directory: string;
  id: string;
  entries: fs.Dirent[];
}

/**
 * Yields the checkout root and every directory below it, `.git`, `node_modules` and `dist` included, each read as it
 * is reached. `Dirent.isDirectory()` is false for a symlink, so the walk never follows a link and cannot cycle. A
 * descendant removed during the walk, as a build elsewhere can do, is skipped. Any other error, and any error at the
 * root, propagates, so a walk that cannot complete refuses.
 */
function* checkoutDirectories(): Generator<CheckoutDirectory, void, undefined> {
  const pending = [CHECKOUT];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    let id: string;
    let entries: fs.Dirent[];
    try {
      id = identity(next);
      entries = fs.readdirSync(next, { withFileTypes: true });
    } catch (err: unknown) {
      const code = err instanceof Error && "code" in err ? err.code : undefined;
      if (next !== CHECKOUT && (code === "ENOENT" || code === "ENOTDIR")) {
        continue;
      }
      throw err;
    }
    yield { directory: next, id, entries };
    for (const entry of entries) {
      if (entry.isDirectory()) {
        pending.push(path.join(next, entry.name));
      }
    }
  }
}

/** What the non-writing checks compare a directory with, gathered once. */
interface CheckoutBounds {
  /** The device and inode of every directory reachable from the checkout root without following links. */
  identities: Set<string>;
  /** On Linux, every mount; elsewhere undefined. */
  mounts: Mount[] | undefined;
  /** On Linux, the place of the checkout and that of every mount inside it, covered mounts included. */
  places: Place[];
}

/** Gathers the checkout's bounds. An error walking the checkout or reading `/proc` propagates. */
function checkoutBounds(): CheckoutBounds {
  // A mount can expose any checkout directory as its root, so every one counts, not only the checkout root.
  const identities = new Set<string>();
  for (const { id } of checkoutDirectories()) {
    identities.add(id);
  }
  if (process.platform !== "linux") {
    return { identities, mounts: undefined, places: [] };
  }
  const mounts = linuxMounts();
  const places: Place[] = [placeOf(CHECKOUT, mounts)];
  for (const mount of mounts) {
    if (beneath(mount.mountPoint, CHECKOUT)) {
      places.push({ device: mount.device, inner: mount.root });
    }
  }
  return { identities, mounts, places };
}

/**
 * Applies the non-writing checks to the directory at the real path `real`, which lies inside the checkout when it or
 * an ancestor shares a device and inode with a checkout directory, or, on Linux, when its place lies within one of the
 * checkout's places. Returns that verdict and, on Linux, the directory's place and serving mount. Errors propagate.
 */
function containment(real: string, bounds: CheckoutBounds): { inside: boolean; served: Served | undefined } {
  // A mount can cover the checkout path a bind alias was taken from, hiding it from the walk, so on Linux a place may
  // lie neither within the checkout's place nor within that of any mount inside it, covered or not.
  const served = bounds.mounts === undefined ? undefined : placeOf(real, bounds.mounts);
  if (served !== undefined && bounds.places.some((p) => p.device === served.device && beneath(served.inner, p.inner))) {
    return { inside: true, served };
  }
  // A real path holds no symlink or "..", so its lexical ancestors are its real ancestors.
  for (let ancestor = real; ; ancestor = path.dirname(ancestor)) {
    if (bounds.identities.has(identity(ancestor))) {
      return { inside: true, served };
    }
    if (path.dirname(ancestor) === ancestor) {
      return { inside: false, served };
    }
  }
}

/**
 * Returns the directories an overlay mount writes into, as the text it was mounted with: the values of its
 * `upperdir=` and `workdir=` options, with overlayfs's own escaping removed, under which a backslash keeps the
 * character after it. A read-only overlay has neither.
 */
function overlayLayers(mount: Mount): { kind: string; given: string }[] {
  const layers: { kind: string; given: string }[] = [];
  for (const option of mount.options) {
    const [, kind, value] = /^(upper|work)dir=([\s\S]*)$/.exec(option) ?? [];
    if (kind !== undefined && value !== undefined) {
      layers.push({ kind, given: value.replace(/\\([\s\S]?)/g, "$1") });
    }
  }
  return layers;
}

/**
 * Returns the real path of `given`, or undefined when this process cannot see what it names: `given` is relative, or
 * resolving it fails with ENOENT or ENOTDIR, as for a path of another mount namespace or one a later mount hides. Any
 * other error propagates.
 */
function visibleRealPath(given: string): string | undefined {
  if (!path.posix.isAbsolute(given)) {
    return undefined;
  }
  try {
    return fs.realpathSync.native(given);
  } catch (err: unknown) {
    const code = err instanceof Error && "code" in err ? err.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return undefined;
    }
    throw err;
  }
}

/**
 * Returns the real path of the directory `mkdtempSync` allocates fixtures in, once it is shown to lie outside the
 * checkout, so no test writes into the repository. That directory is the parent of the joined `todo-test-` prefix,
 * not `os.tmpdir()` itself: `path.join` collapses `..` before symlinks resolve, so `<checkout>/link/..` is checked as
 * `<checkout>`. Filesystem identity, not path text, decides containment. On every OS, neither that directory's real
 * path nor any of its ancestors may share a device and inode with a directory reachable from the checkout root without
 * following links, so a symlink, junction, case variant or visible bind alias of the root or any directory inside it
 * is refused. On Linux, its place within its filesystem, read from the mount that serves it, may also not lie within
 * the checkout's place or that of any mount inside the checkout, covered mounts included, so a bind mount exposing
 * the checkout root or any directory inside it is refused even where another mount covers that directory's checkout
 * path. Where an overlay serves it, the deepest existing directory on the path its writes take below the overlay's
 * upper directory, and the overlay's work directory, each found from the option text the overlay was mounted with as
 * this process resolves that text now, are held to the same checks, as are those of any overlay serving them, so an
 * overlay writing into the checkout is refused, even where another mount covers that checkout directory, before
 * anything is written. An upper or work directory this process cannot see, as one of another mount namespace or one
 * a later mount covers, is judged by the deepest existing directory on the path its option text names, without
 * following an overlay serving that directory, and a relative one is refused. Off Linux, a directory hidden beneath
 * a mount inside the checkout is not enumerated, so an alias of it is not detected. Those checks write nothing. Once
 * they pass, a probe directory is created in the real path and the checkout is searched for an entry of its name, so
 * any other view whose writes land in a checkout directory under a device of its own, such as a FUSE or network
 * filesystem, is refused; the probe does not see a write landing in a checkout directory another mount covers. The
 * probe is removed whatever the outcome. A relative `os.tmpdir()` is refused, a missing directory fails with the
 * native `realpathSync` error, and an error reading `/proc`, creating the probe or reading the checkout tree
 * propagates, a checkout directory removed mid-walk aside, as does an error other than ENOENT or ENOTDIR resolving
 * an overlay directory, so a check that cannot complete refuses. It runs once in `beforeAll`, so a refusal skips
 * every test before `beforeEach` allocates anything or `afterEach` runs.
 */
function assertExternalTempBase(): string {
  const base = os.tmpdir();
  if (!path.isAbsolute(base)) {
    throw new Error(`temp base is not an absolute path: ${base}`);
  }
  const real = fs.realpathSync.native(path.dirname(path.join(base, "todo-test-")));
  const refusal = `temp base ${base} (real path ${real}) is inside the checkout ${CHECKOUT}`;
  const bounds = checkoutBounds();
  // Each existing directory the temp base's writes reach, the path below it they land at, and how a refusal names the
  // overlay layer that sends them there, starting with the base itself. A mount already followed for the same landing
  // path is skipped.
  const reached = [{ directory: real, below: "", reason: "" }];
  const followed = new Set<string>();
  for (let next = reached.pop(); next !== undefined; next = reached.pop()) {
    const { inside, served } = containment(next.directory, bounds);
    if (inside) {
      throw new Error(`${refusal}${next.reason}`);
    }
    if (served?.mount.type !== "overlay") {
      continue;
    }
    const key = `${served.mount.id}\n${next.directory}\n${next.below}`;
    if (followed.has(key)) {
      continue;
    }
    followed.add(key);
    for (const { kind, given } of overlayLayers(served.mount)) {
      // A relative layer names a place in the mounting process's working directory, which cannot be found from here.
      if (!path.posix.isAbsolute(given)) {
        throw new Error(
          `cannot confirm temp base ${base} (real path ${real}) is outside the checkout ${CHECKOUT}: the overlay ` +
            `${kind} directory ${given} is not an absolute path`,
        );
      }
      const layer = visibleRealPath(given);
      // overlayfs writes an entry at its own path below the upper directory, copying up any missing parent there, and
      // stages each copy-up in the work directory. The deepest existing part of that path is what can be checked. A
      // layer this process cannot see, as the host-side upper directory of a container's root overlay or one a later
      // mount covers, is judged by the deepest existing part of the path its given text names.
      const root = layer ?? given;
      const target = kind === "upper" ? path.posix.join(root, served.inner, next.below) : root;
      let existing = target;
      let resolved = visibleRealPath(existing);
      while (resolved === undefined) {
        existing = path.posix.dirname(existing);
        resolved = visibleRealPath(existing);
      }
      if (layer === undefined) {
        // Checked but not followed: the path the writes take below that part is unknown, so following an overlay
        // serving it would only lengthen the guessed path, round after round.
        if (containment(resolved, bounds).inside) {
          throw new Error(
            `${refusal}: its writes land below ${resolved} through the overlay ${kind} directory ${given}, ` +
              "which this process cannot see",
          );
        }
        continue;
      }
      reached.push({
        directory: resolved,
        below: path.posix.relative(existing, target),
        reason: `: its writes land in ${resolved} through the overlay ${kind} directory ${given}`,
      });
    }
  }
  // Writes through a view of another kind with a device of its own, such as a FUSE or network filesystem, can still
  // land in a checkout directory. Only a write shows where they land, and it is not seen where another mount covers
  // the checkout directory it lands in.
  const probe = fs.mkdtempSync(path.join(real, "todo-probe-"));
  try {
    const name = path.basename(probe);
    for (const { directory, entries } of checkoutDirectories()) {
      if (entries.some((entry) => entry.name === name)) {
        throw new Error(
          `temp base ${base} (real path ${real}) is inside the checkout ${CHECKOUT}: a directory created in it ` +
            `appeared as ${path.join(directory, name)}`,
        );
      }
    }
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
  }
  return real;
}

// The real path assertExternalTempBase verified, set once in beforeAll. Every fixture is allocated in it, so an
// os.tmpdir() alias repointed after the check cannot move a fixture, or the removal of one, into the checkout.
let tempParent: string | undefined;

beforeAll(() => {
  tempParent = assertExternalTempBase();
});

beforeEach(() => {
  allocated = undefined;
  if (tempParent === undefined) {
    throw new Error("the temp parent was not verified: assertExternalTempBase did not run in beforeAll");
  }
  dir = fs.mkdtempSync(path.join(tempParent, "todo-test-"));
  allocated = dir;
  file = path.join(dir, "todos.json");
});

afterEach(() => {
  if (allocated !== undefined) {
    fs.rmSync(allocated, { recursive: true, force: true });
  }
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

/**
 * Creates the symlink `at` pointing to `target`, or skips the test when the host cannot create one: `EPERM` on Windows
 * without the symlink privilege or Developer Mode, `ENOTSUP` or `ENOSYS` on a filesystem without links. Any other
 * error is rethrown, so a broken fixture still fails.
 */
function symlinkOrSkip(ctx: TaskContext, target: string | Buffer, at: string | Buffer, type?: fs.symlink.Type): void {
  try {
    fs.symlinkSync(target, at, type);
  } catch (err: unknown) {
    const code = err instanceof Error && "code" in err ? err.code : undefined;
    if (code === "EPERM" || code === "ENOTSUP" || code === "ENOSYS") {
      ctx.skip();
    }
    throw err;
  }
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
    ["a fractional id", fileText(2, [taskJson({ id: 1.5 })]), "invalid task at index 0"],
    ["an unsafe id", fileText(9007199254740991, [taskJson({ id: 9007199254740992 })]), "invalid task at index 0"],
    ["a numeric title", fileText(2, [taskJson({ title: 5 })]), "invalid task at index 0"],
    ["a string done", fileText(2, [taskJson({ done: "no" })]), "invalid task at index 0"],
    ["a missing createdAt", fileText(2, [taskJson({ createdAt: undefined })]), "invalid task at index 0"],
    ["an invalid second task", fileText(3, [taskJson(), taskJson({ id: 2, title: null })]), "invalid task at index 1"],
    ["a duplicate id", fileText(3, [taskJson(), taskJson()]), "invalid task id 1"],
    ["an id not below nextId", fileText(2, [taskJson({ id: 2 })]), "invalid task id 2"],
    // Rule 5 runs on each element right after rule 4, so the duplicate is reported before the later null task.
    ["a duplicate before an invalid task", fileText(3, [taskJson(), taskJson(), null]), "invalid task id 1"],
    // Rule 4 runs before rule 5 on one element, so a duplicate id with a wrong shape reports the shape.
    ["a duplicate with a wrong shape", fileText(3, [taskJson(), taskJson({ done: "no" })]), "invalid task at index 1"],
  ])("reports a wrong shape: %s", (_label, text, reason) => {
    writeRaw(text);
    const error = thrown(() => load(file));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: `cannot read ${path.resolve(file)}: ${reason}` });
  });

  it.each(["2026-12-16T21:31:00.000Z", "+012026-01-01T00:00:00.000Z", "-000001-01-01T00:00:00.000Z"])(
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
    "-000000-01-01T00:00:00.000Z",
  ])("rejects non-canonical createdAt values: %s", (createdAt) => {
    writeRaw(fileText(2, [taskJson({ createdAt })]));
    const error = thrown(() => load(file));
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(RangeError);
    expect(error).toMatchObject({ message: `cannot read ${path.resolve(file)}: invalid task at index 0` });
  });

  it("keeps the stored task order and accepts empty and whitespace-only titles", () => {
    const stored: TodoData = {
      nextId: 4,
      tasks: [
        { id: 3, title: "", done: false, createdAt: "2026-01-03T00:00:00.000Z" },
        { id: 1, title: "  \t", done: true, createdAt: "2026-01-01T00:00:00.000Z" },
        { id: 2, title: "Call Sam", done: false, createdAt: "2026-01-02T00:00:00.000Z" },
      ],
    };
    writeRaw(JSON.stringify(stored));
    expect(load(file)).toStrictEqual(stored);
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

  // The decoder keeps a leading BOM, which JSON.parse rejects. V8's parser message is computed, not pinned.
  it("reports valid JSON after a UTF-8 BOM with the parser message and leaves the file's bytes unchanged", () => {
    const text = fileText(2, [taskJson()]);
    expect(() => JSON.parse(text)).not.toThrow();
    const parserError = thrown(() => JSON.parse("\uFEFF" + text));
    expect(parserError).toBeInstanceOf(SyntaxError);
    const reason = parserError instanceof Error ? parserError.message : "";
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]);
    fs.writeFileSync(file, bytes);
    const error = thrown(() => load(file));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: `cannot read ${path.resolve(file)}: ${reason}` });
    expect(fs.readFileSync(file).equals(bytes)).toBe(true);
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
    expect(fs.readFileSync(file, "utf8")).toBe(DATA_TEXT);
    expect(fs.readdirSync(dir)).toEqual(["todos.json"]);
  });

  // Windows has no POSIX mode bits, so there is nothing to assert there.
  it.skipIf(process.platform === "win32")("creates the saved file with owner-only permissions", () => {
    save(file, DATA);
    expect(fs.statSync(file).mode & 0o077).toBe(0);
  });

  /** Links `<dir>/link/todos.json` to `../real/real.json`, which holds an empty list, so the two parents differ. */
  function linkedStore(ctx: TaskContext): { link: string; real: string; before: Buffer } {
    fs.mkdirSync(path.join(dir, "link"));
    fs.mkdirSync(path.join(dir, "real"));
    const real = path.join(dir, "real", "real.json");
    fs.writeFileSync(real, fileText(1, []));
    const link = path.join(dir, "link", "todos.json");
    symlinkOrSkip(ctx, path.join("..", "real", "real.json"), link, "file");
    return { link, real, before: fs.readFileSync(real) };
  }

  it("saves over a symlink at the store path and leaves the linked file untouched", (ctx) => {
    const { link, real, before } = linkedStore(ctx);
    const sentinel = path.join(path.dirname(real), ".todo-0123456789ab.tmp");
    fs.writeFileSync(sentinel, "keep");
    expect(load(link)).toEqual({ nextId: 1, tasks: [] });
    save(link, DATA, () => "0123456789ab");
    expect(fs.lstatSync(link).isFile()).toBe(true);
    expect(fs.readFileSync(link, "utf8")).toBe(DATA_TEXT);
    expect(fs.readdirSync(path.dirname(link))).toEqual(["todos.json"]);
    expect(fs.readFileSync(real).equals(before)).toBe(true);
    expect(fs.readFileSync(sentinel, "utf8")).toBe("keep");
    expect(fs.readdirSync(path.dirname(real)).sort()).toEqual([".todo-0123456789ab.tmp", "real.json"]);
  });

  it("stages beside a symlinked store path, not beside the linked file", (ctx) => {
    const { link, real, before } = linkedStore(ctx);
    const sentinel = path.join(path.dirname(link), ".todo-0123456789ab.tmp");
    fs.writeFileSync(sentinel, "keep");
    const error = thrown(() => save(link, DATA, () => "0123456789ab"));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ code: "EEXIST" });
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(link)).toBe(path.join("..", "real", "real.json"));
    expect(fs.readFileSync(real).equals(before)).toBe(true);
    expect(fs.readFileSync(sentinel, "utf8")).toBe("keep");
    expect(fs.readdirSync(path.dirname(link)).sort()).toEqual([".todo-0123456789ab.tmp", "todos.json"]);
    expect(fs.readdirSync(path.dirname(real))).toEqual(["real.json"]);
  });

  it("round-trips the largest safe ids", () => {
    const expected: TodoData = {
      nextId: 9007199254740991,
      tasks: [{ id: 9007199254740990, title: "Last", done: false, createdAt: "2026-01-01T00:00:00.000Z" }],
    };
    // A frozen copy is saved, so the expectation is a separate object that save never receives.
    save(file, frozen(structuredClone(expected)));
    expect(load(file)).toEqual(expected);
  });

  it("writes keys as nextId, tasks and id, title, done, createdAt whatever order the caller built", () => {
    const reordered: TodoData = {
      tasks: DATA.tasks.map(({ id, title, done, createdAt }) => ({ createdAt, done, title, id })),
      nextId: DATA.nextId,
    };
    expect(JSON.stringify(reordered)).not.toBe(JSON.stringify(DATA));
    save(file, reordered);
    expect(fs.readFileSync(file, "utf8")).toBe(DATA_TEXT);
  });
});

describe("save failures", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Pass-through spies on the fs calls `save` makes. Create them after seeding, so they record only `save`'s calls. */
  function spyOnSave() {
    return {
      open: vi.spyOn(fs, "openSync"),
      write: vi.spyOn(fs, "writeFileSync"),
      sync: vi.spyOn(fs, "fsyncSync"),
      close: vi.spyOn(fs, "closeSync"),
      rename: vi.spyOn(fs, "renameSync"),
      unlink: vi.spyOn(fs, "unlinkSync"),
    };
  }

  /** The descriptor returned by the first `openSync` call the spies recorded. */
  function descriptor(spies: ReturnType<typeof spyOnSave>): number {
    const result = spies.open.mock.results[0];
    if (result?.type !== "return") {
      throw new Error("openSync returned no descriptor");
    }
    return result.value;
  }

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

  it("writes, syncs and closes the temporary file before renaming it over the target", () => {
    writeRaw(fileText(1, []));
    const tmp = path.join(dir, ".todo-0123456789ab.tmp");
    const spies = spyOnSave();
    save(file, DATA, () => "0123456789ab");
    expect(spies.open.mock.calls).toEqual([[tmp, "wx", 0o600]]);
    const fd = descriptor(spies);
    expect(spies.write.mock.calls).toEqual([[fd, DATA_TEXT]]);
    expect(spies.sync.mock.calls).toEqual([[fd]]);
    expect(spies.close.mock.calls).toEqual([[fd]]);
    expect(spies.rename.mock.calls).toEqual([[tmp, file]]);
    expect(spies.unlink).not.toHaveBeenCalled();
    const steps = [spies.open, spies.write, spies.sync, spies.close, spies.rename];
    const order = steps.flatMap((spy) => spy.mock.invocationCallOrder);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(fs.readFileSync(file, "utf8")).toBe(DATA_TEXT);
    expect(fs.readdirSync(dir)).toEqual(["todos.json"]);
  });

  it.each(["write", "sync", "close"] as const)(
    "a failed %s keeps the old file, releases the descriptor once and removes the temporary file",
    (step) => {
      const before = Buffer.from(fileText(1, []));
      fs.writeFileSync(file, before);
      const realClose = fs.closeSync;
      const spies = spyOnSave();
      const primary = new Error(`injected ${step} failure`);
      const fail = (): never => {
        throw primary;
      };
      if (step === "write") {
        spies.write.mockImplementationOnce(fail);
      } else if (step === "sync") {
        spies.sync.mockImplementationOnce(fail);
      } else {
        // A failed close(2) still releases the descriptor, so the injected failure closes it first and leaks none.
        spies.close.mockImplementationOnce((fd) => {
          realClose(fd);
          throw primary;
        });
      }
      expect(thrown(() => save(file, DATA, () => "0123456789ab"))).toBe(primary);
      expect(fs.readFileSync(file).equals(before)).toBe(true);
      expect(fs.readdirSync(dir)).toEqual(["todos.json"]);
      expect(spies.close.mock.calls).toEqual([[descriptor(spies)]]);
      expect(spies.unlink.mock.calls).toEqual([[path.join(dir, ".todo-0123456789ab.tmp")]]);
      expect(spies.sync).toHaveBeenCalledTimes(step === "write" ? 0 : 1);
      expect(spies.rename).not.toHaveBeenCalled();
    },
  );

  it("cleanup errors never mask the original error", () => {
    const before = Buffer.from(fileText(1, []));
    fs.writeFileSync(file, before);
    const tmp = path.join(dir, ".todo-0123456789ab.tmp");
    const realClose = fs.closeSync;
    const spies = spyOnSave();
    const primary = new Error("injected write failure");
    spies.write.mockImplementationOnce(() => {
      throw primary;
    });
    spies.close.mockImplementationOnce((fd) => {
      realClose(fd);
      throw new Error("injected close failure");
    });
    spies.unlink.mockImplementationOnce(() => {
      throw new Error("injected unlink failure");
    });
    expect(thrown(() => save(file, DATA, () => "0123456789ab"))).toBe(primary);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(spies.close.mock.calls).toEqual([[descriptor(spies)]]);
    expect(spies.unlink.mock.calls).toEqual([[tmp]]);
    expect(spies.rename).not.toHaveBeenCalled();
    // The removal failed, so the temporary file remains, as best-effort cleanup allows; afterEach removes it.
    expect(fs.readdirSync(dir).sort()).toEqual([".todo-0123456789ab.tmp", "todos.json"]);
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
    // The third differs only in trailing dots and spaces, which the Check removes from the target's name.
    for (const name of [".todo-0123456789ab.tmp", ".TODO-0123456789AB.TMP", ".todo-0123456789ab.tmp. ."]) {
      const target = path.join(dir, name);
      const error = thrown(() => save(target, DATA, () => "0123456789ab"));
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ message: `temporary file name collides with ${path.resolve(target)}` });
      expect(fs.readdirSync(dir)).toEqual([]);
    }
  });

  it.for<[label: string, links: string[]]>([
    ["a direct link", ["todos.json"]],
    ["a two-link chain", ["todos.json", "hop.json"]],
  ])("a dangling link ending at the candidate is refused: %s", ([, links], ctx) => {
    const candidate = ".todo-0123456789ab.tmp";
    links.forEach((name, i) => symlinkOrSkip(ctx, links[i + 1] ?? candidate, path.join(dir, name), "file"));
    const error = thrown(() => save(file, DATA, () => "0123456789ab"));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: `temporary file name collides with ${path.resolve(file)}` });
    expect(fs.readlinkSync(file)).toBe(links[1] ?? candidate);
    expect(fs.readdirSync(dir).sort()).toEqual([...links].sort());
  });

  // The Check compares the name `file` gives, so a live link named like the candidate is refused, not left to EEXIST.
  it("a live link named like the candidate is refused", (ctx) => {
    const real = path.join(dir, "real.json");
    const link = path.join(dir, ".todo-0123456789ab.tmp");
    fs.writeFileSync(real, fileText(1, []));
    const before = fs.readFileSync(real);
    symlinkOrSkip(ctx, "real.json", link);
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

  // Linux only, as above. Decoded as UTF-8, the linked name reads as the decoy's, so a save there would miss the store.
  it.skipIf(process.platform !== "linux")(
    "a live link to a non-UTF-8 name is replaced, leaving the linked file and its decoded namesake untouched",
    () => {
      const raw = Buffer.from([0x62, 0xff, 0x2e, 0x6a]);
      const rawPath = Buffer.concat([Buffer.from(dir + path.sep), raw]);
      const decoy = path.join(dir, "b\uFFFD.j");
      fs.writeFileSync(rawPath, fileText(1, []));
      fs.writeFileSync(decoy, "decoy");
      fs.symlinkSync(raw, file);
      expect(load(file)).toEqual({ nextId: 1, tasks: [] });
      save(file, DATA);
      expect(fs.lstatSync(file).isFile()).toBe(true);
      expect(fs.readFileSync(file, "utf8")).toBe(DATA_TEXT);
      expect(fs.readFileSync(rawPath, "utf8")).toBe(fileText(1, []));
      expect(fs.readFileSync(decoy, "utf8")).toBe("decoy");
      const names = fs.readdirSync(dir, { encoding: "buffer" }).map((n) => n.toString("hex"));
      const expected = [raw, Buffer.from("b\uFFFD.j"), Buffer.from("todos.json")].map((n) => n.toString("hex"));
      expect(names.sort()).toEqual(expected.sort());
    },
  );

  // A link ending in another directory does not alias the candidate, so it is replaced like any dangling link.
  it("a dangling link ending at the candidate name elsewhere is replaced", (ctx) => {
    fs.mkdirSync(path.join(dir, "sub"));
    symlinkOrSkip(ctx, path.join("sub", ".todo-0123456789ab.tmp"), file, "file");
    save(file, DATA, () => "0123456789ab");
    expect(fs.lstatSync(file).isFile()).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe(DATA_TEXT);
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

  // For an absent target, the unnamed-stream form and the candidate's 8.3 short names, also after four collisions,
  // alias it on Windows.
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

  // A name already taken is never assigned as a new file's short name, so an existing target is distinct and replaced.
  it.skipIf(process.platform !== "win32").each(["TODO-0~1.TMP", "TOAB12~5.TMP"])(
    "an existing file with a Windows short-name spelling of the candidate is replaced: %s",
    (name) => {
      const target = path.join(dir, name);
      fs.writeFileSync(target, fileText(1, []));
      save(target, DATA, () => "0123456789ab");
      expect(load(target)).toEqual(DATA);
      expect(fs.readdirSync(dir)).toEqual([name]);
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

// Inputs differ from their expected results, so returning the input unchanged fails. The alias is a junction, which
// Windows creates without the symlink privilege; other systems ignore the type and create a symlink.
describe("canonicalPath", () => {
  it("resolves an alias to its real path", (ctx) => {
    const real = path.join(dir, "real");
    const alias = path.join(dir, "alias");
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, "x.js"), "");
    symlinkOrSkip(ctx, real, alias, "junction");
    const resolved = fs.realpathSync.native(real);
    expect(canonicalPath(alias)).toBe(resolved);
    expect(canonicalPath(alias)).not.toBe(alias);
    expect(canonicalPath(path.join(alias, "x.js"))).toBe(path.join(resolved, "x.js"));
  });

  it("falls back to path.resolve for a missing path", () => {
    const input = [dir, "missing", "..", ".", "missing.js"].join(path.sep);
    expect(input).not.toBe(path.join(dir, "missing.js"));
    expect(path.resolve(input)).toBe(path.join(dir, "missing.js"));
    expect(canonicalPath(input)).toBe(path.resolve(input));
  });
});
