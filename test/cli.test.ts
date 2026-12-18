import { describe, it, expect, beforeEach, afterEach, vi, type TaskContext } from "vitest";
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

/** One test's own temporary directory, the task file in it, and `main` bound to both. */
interface Fixture {
  readonly dir: string;
  readonly file: string;
  /**
   * Runs `entry` (by default the statically imported `main`; a freshly imported one drives a store seam) in-process
   * with `env` (by default `{ TODO_FILE: file }`), a `cwd` returning `dir`, array-collecting streams and the fixed
   * clock, any of them replaced by `overrides`, and returns its exit code and both outputs.
   */
  run(args: readonly string[], env?: CliIo["env"], overrides?: Partial<CliIo>, entry?: typeof main): Result;
  /** Unregisters this fixture, then removes its directory; later calls do nothing. */
  dispose(): void;
}

const CHECKOUT = fs.realpathSync.native(fileURLToPath(new URL("..", import.meta.url)));

/** The device and inode of `s`, which name one directory whatever path reaches it. */
const identity = (s: fs.BigIntStats): string => `${s.dev}:${s.ino}`;

/** A checkout directory as the walk read it: its path, its device and inode, and its entries. */
interface CheckoutDirectory { readonly dir: string; readonly id: string; readonly entries: readonly fs.Dirent[] }

/**
 * Yields `dir` (by default the checkout root) and every directory below it, `.git`, `node_modules` and `dist`
 * included, each before its children. Skips a descendant that vanishes during the walk. Throws a one-line refusal
 * naming the temp directory `base` when a directory cannot be read for lack of permission, and rethrows any other
 * error.
 */
function* checkoutDirectories(base: string, dir = CHECKOUT): Generator<CheckoutDirectory, void, undefined> {
  let id: string;
  let entries: fs.Dirent[];
  try {
    id = identity(fs.lstatSync(dir, { bigint: true }));
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    const code = e instanceof Error && "code" in e ? e.code : undefined;
    // A build or test run elsewhere can delete a directory mid-walk; one that no longer exists cannot be the temp
    // directory, one of its ancestors or the place its writes land.
    if (dir !== CHECKOUT && (code === "ENOENT" || code === "ENOTDIR")) return;
    // Confinement cannot be proven for a subtree the test user cannot read, so the check fails closed.
    if (code === "EACCES" || code === "EPERM") {
      throw new Error(
        `cannot confirm temp directory ${base} is outside the checkout: cannot read ${dir} (${code}); make it ` +
          "readable to the test user or run the tests as its owner",
      );
    }
    throw e;
  }
  yield { dir, id, entries };
  // Dirent.isDirectory() is false for a symlink, so the walk never follows a link and cannot cycle.
  for (const entry of entries) if (entry.isDirectory()) yield* checkoutDirectories(base, path.join(dir, entry.name));
}

/**
 * Reads every checkout directory once, refusing as `checkoutDirectories` does for the temp directory `base`, and
 * returns a test of whether the directory at a real path, or one of its ancestors, has the device and inode of the
 * checkout or of a directory in it. An error statting that path or an ancestor propagates.
 */
function checkoutContains(base: string): (real: string) => boolean {
  // Filesystem identity, not path text, decides containment: case rules differ per volume, so folding case would
  // equate distinct directories on a case-sensitive one, and symlinks, bind mounts or other views could expose the
  // checkout or any directory inside it under an outside path.
  const inside = new Set<string>();
  for (const { id } of checkoutDirectories(base)) inside.add(id);
  return (real) => {
    // A real path holds no symlink or "..", so its lexical ancestors are its real ancestors.
    for (let ancestor = real; ; ancestor = path.dirname(ancestor)) {
      if (inside.has(identity(fs.statSync(ancestor, { bigint: true })))) return true;
      if (path.dirname(ancestor) === ancestor) return false;
    }
  };
}

/**
 * A Linux mount as `/proc/self/mountinfo` lists it: its id, its filesystem as `major:minor`, the directory of that
 * filesystem it exposes, where, the filesystem's type, and the filesystem's options, such as an overlay's
 * `upperdir=<path>`.
 */
interface Mount {
  readonly id: string;
  readonly device: string;
  readonly root: string;
  readonly mountPoint: string;
  readonly type: string;
  readonly options: readonly string[];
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
    if (id === undefined || device === undefined || root === undefined || mountPoint === undefined) continue;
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
  return mounts;
}

/** True when `inner` equals `ancestor` or lies beneath it on a path-segment boundary; `/` contains every path. */
const beneath = (inner: string, ancestor: string): boolean =>
  ancestor === "/" || inner === ancestor || inner.startsWith(`${ancestor}/`);

// Linux's generic O_PATH, which fs.constants does not export; every architecture Node ships Linux builds for (x64,
// arm64, armv7, ppc64le, s390x, riscv64, loong64) uses it.
const O_PATH = 0o10000000;

/**
 * Returns the mount in `mounts` that serves the Linux directory at the real path `real`, read from that mount rather
 * than inferred from the path text, and the directory's path within the mount's filesystem. Throws when that mount is
 * not in `mounts` or `real` lies outside its mount point; an error opening `real`, a non-directory included, or
 * reading `/proc` propagates. Only search permission on the path is needed, so a write-only directory qualifies.
 */
function servingMount(real: string, mounts: readonly Mount[]): { mount: Mount; inner: string } {
  // An O_PATH open only names the directory: it needs no read permission, writes nothing, not even an overlay
  // copy-up, and cannot block on a FIFO, which O_DIRECTORY refuses anyway.
  const fd = fs.openSync(real, O_PATH | fs.constants.O_DIRECTORY);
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
  return { mount, inner: path.posix.join(mount.root, relative) };
}

/**
 * Returns a test of whether the Linux directory at a real path has its place, the filesystem and the path within it
 * that the mount serving it shows, within the place of the checkout or of any mount inside the checkout, covered
 * mounts included. A bind alias of a checkout directory whose checkout path another mount covers is seen this way,
 * though neither identity nor the probe can see it. An error opening a path or reading `/proc` propagates.
 */
function checkoutPlaces(mounts: readonly Mount[]): (real: string) => boolean {
  const own = servingMount(CHECKOUT, mounts);
  const places = [{ device: own.mount.device, inner: own.inner }];
  for (const mount of mounts) {
    if (beneath(mount.mountPoint, CHECKOUT)) places.push({ device: mount.device, inner: mount.root });
  }
  return (real) => {
    const { mount, inner } = servingMount(real, mounts);
    return places.some((place) => place.device === mount.device && beneath(inner, place.inner));
  };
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
    if (kind !== undefined && value !== undefined) layers.push({ kind, given: value.replace(/\\([\s\S]?)/g, "$1") });
  }
  return layers;
}

/**
 * Returns the real path of `given`, or undefined when this process cannot see what it names: `given` is relative, or
 * resolving it fails with ENOENT or ENOTDIR, as for a path of another mount namespace or one a later mount hides. Any
 * other error propagates.
 */
function visibleRealPath(given: string): string | undefined {
  if (!path.posix.isAbsolute(given)) return undefined;
  try {
    return fs.realpathSync.native(given);
  } catch (e) {
    const code = e instanceof Error && "code" in e ? e.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw e;
  }
}

/**
 * Throws a one-line refusal naming the temp directory `base` when an overlay serving the Linux directory at its real
 * path `real` writes into a directory `inside` places in the checkout: the deepest existing directory on the path its
 * writes take below the overlay's upper directory, or its work directory, each resolved from the text the overlay was
 * mounted with, and in turn those of any overlay serving such a directory. It writes nothing. An upper or work
 * directory this process cannot see, as one of another mount namespace or one a later mount covers, is judged by the
 * deepest existing directory on the path its text names, without following an overlay serving that directory, and a
 * relative one is refused. An error reading `/proc` or resolving a directory otherwise propagates.
 */
function checkOverlayBacking(
  base: string,
  real: string,
  mounts: readonly Mount[],
  inside: (real: string) => boolean,
): void {
  // Each existing directory the temp directory's writes reach, with the path below it they land at. A mount already
  // followed for the same directory and remainder is skipped, so the walk ends.
  const reached = [{ dir: real, below: "" }];
  const followed = new Set<string>();
  for (let next = reached.pop(); next !== undefined; next = reached.pop()) {
    const { mount, inner } = servingMount(next.dir, mounts);
    const key = `${mount.id}\n${next.dir}\n${next.below}`;
    if (mount.type !== "overlay" || followed.has(key)) continue;
    followed.add(key);
    for (const { kind, given } of overlayLayers(mount)) {
      // A relative layer names a place in the mounting process's working directory, which cannot be found from here.
      if (!path.posix.isAbsolute(given)) {
        throw new Error(
          `cannot confirm temp directory ${base} is outside the checkout ${CHECKOUT}: the overlay ${kind} directory ` +
            `${given} is not an absolute path`,
        );
      }
      const layer = visibleRealPath(given);
      // overlayfs writes an entry at its own path below the upper directory, copying up any missing parent there, and
      // stages each copy-up in the work directory. The deepest existing part of that path is what can be checked. A
      // layer this process cannot see, as the host-side upper directory of a container's root overlay or one a later
      // mount covers, is judged by the deepest existing part of the path its given text names.
      const root = layer ?? given;
      const target = kind === "upper" ? path.posix.join(root, inner, next.below) : root;
      let existing = target;
      let landing = visibleRealPath(existing);
      while (landing === undefined) {
        existing = path.posix.dirname(existing);
        landing = visibleRealPath(existing);
      }
      if (inside(landing)) {
        const where = layer === undefined ? "below" : "in";
        throw new Error(
          `temp directory is inside the checkout ${CHECKOUT}: writes to ${base} land ${where} ${landing} through the ` +
            `overlay ${kind} directory ${given}`,
        );
      }
      // Not followed for a layer this process cannot see: the path the writes take below its deepest existing part is
      // unknown, so following an overlay serving that part would only lengthen the guessed path, round after round.
      if (layer !== undefined) reached.push({ dir: landing, below: path.posix.relative(existing, target) });
    }
  }
}

/**
 * Returns the real path of the directory `fs.mkdtempSync(path.join(os.tmpdir(), "todo-test-"))` allocates in, so
 * fixtures are allocated in and removed from the directory checked here rather than a later reading of `os.tmpdir()`.
 * Throws when `os.tmpdir()` or that directory is not absolute, when its real path contains CR or LF, when a checkout
 * directory cannot be read, on Linux when `/proc` cannot be read or names a relative overlay layer, or when a
 * containment check fails. All but the probe write nothing and run first:
 * - placement, on Linux: the directory's place, read from the mount serving it, lies within the checkout's place or
 *   that of any mount inside the checkout, covered mounts included, as through a bind mount of a checkout directory
 *   whose checkout path another mount covers;
 * - identity: the directory or an ancestor has the device and inode of the checkout or of a directory in it, as
 *   through a symlink or a bind mount;
 * - overlay backing, on Linux: a directory an overlay serving it writes into fails placement or identity, even where
 *   another mount covers that directory or its layer path;
 * - probe: a directory created there appears inside the checkout, as through a view whose writes land there under a
 *   device of its own that the kernel does not report, such as a FUSE or network filesystem; only for such a view,
 *   and off Linux for any view beyond symlinks and identity, can the probe's one empty directory land in the
 *   checkout before the refusal. The probe is removed whatever the outcome.
 */
function tempParent(): string {
  const base = os.tmpdir();
  // path.join collapses ".." before any symlink is followed, so check the directory mkdtemp will actually use.
  const parent = path.dirname(path.join(base, "todo-test-"));
  if (!path.isAbsolute(base) || !path.isAbsolute(parent)) throw new Error(`temp directory is not absolute: ${base}`);
  const real = fs.realpathSync.native(parent);
  if (/[\r\n]/.test(real)) {
    throw new Error(
      `temp directory ${JSON.stringify(real)} contains a line break: the store and Node diagnostics carry the ` +
        "fixture path, so the one-line diagnostic checks could not tell it from a second line",
    );
  }
  const identified = checkoutContains(base);
  const linux = process.platform === "linux";
  const mounts = linux ? linuxMounts() : [];
  const placed = linux ? checkoutPlaces(mounts) : (): boolean => false;
  const inside = (dir: string): boolean => placed(dir) || identified(dir);
  if (inside(real)) throw new Error(`temp directory is inside the checkout ${CHECKOUT}: ${base}`);
  if (linux) checkOverlayBacking(base, real, mounts, inside);
  const probe = fs.mkdtempSync(path.join(real, "todo-probe-"));
  try {
    const name = path.basename(probe);
    for (const { dir, entries } of checkoutDirectories(base)) {
      if (entries.some((entry) => entry.name === name)) {
        throw new Error(
          `temp directory is inside the checkout ${CHECKOUT}: a directory created in ${base} appeared as ` +
            path.join(dir, name),
        );
      }
    }
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
  }
  return real;
}

// Evaluated once, at collection: a throw fails the file before any hook or test runs, and every fixture is allocated
// in this validated directory rather than in a fresh reading of os.tmpdir().
const TEMP_PARENT = tempParent();

// Each running test's fixture, keyed by the test's own task, so a body uses and teardown removes only that test's
// directory however many tests overlap.
const fixtures = new Map<TaskContext["task"], Fixture>();

/** Creates a fresh directory in `TEMP_PARENT`, then registers its fixture under `task`. */
function acquire(task: TaskContext["task"]): void {
  // Allocated before registration, so an entry exists only for a directory this test actually acquired.
  const dir = fs.mkdtempSync(path.join(TEMP_PARENT, "todo-test-"));
  const file = path.join(dir, "tasks.json");
  let disposed = false;
  const fx: Fixture = {
    dir,
    file,
    run: (args, env = { TODO_FILE: file }, overrides = {}, entry = main) => {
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
      const code = entry(args, io);
      return { code, stdout: out.join(""), stderr: err.join("") };
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      // Only this fixture's own entry is dropped, never a newer one under the same task, and before the removal, so
      // no lookup can return a directory that is already gone.
      if (fixtures.get(task) === fx) fixtures.delete(task);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  fixtures.set(task, fx);
}

/**
 * Returns the fixture `beforeEach` acquired for the calling test, named by its task or, for an it.each row, by its
 * full title. Throws when that test acquired none, or when the title matches no registered test or several.
 */
function fixture(of: TaskContext["task"] | string): Fixture {
  if (typeof of !== "string") {
    const own = fixtures.get(of);
    if (own === undefined) throw new Error(`test "${of.name}" acquired no fixture`);
    return own;
  }
  // Vitest 2.1.9 calls an it.each callback with its row only, never the test context, and the invalid-id cases must
  // use it.each, so such a row names itself by the title Vitest formatted for it.
  const named = [...fixtures].filter(([task]) => task.name === of);
  const only = named[0];
  if (named.length !== 1 || only === undefined) {
    throw new Error(`expected one test titled ${JSON.stringify(of)} with a fixture, found ${named.length}`);
  }
  return only[1];
}

// Each test acquires its own fixture under its own task, so overlapping tests never share one.
beforeEach(({ task }) => {
  acquire(task);
});

// Disposes only the fixture this test acquired: after a failed beforeEach nothing is registered under its task, so
// only that error is reported and no other path is removed.
afterEach(({ task }) => {
  fixtures.get(task)?.dispose();
});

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

type Store = typeof import("../src/store.js");
/** One call through the store seam: the export's name and the arguments it received. */
type StoreCall = { [K in keyof Store]: [K, Parameters<Store[K]>] }[keyof Store];

/**
 * Evaluates a fresh `../src/cli.js` whose `./store.js` records every call to its four exports in `calls` as
 * `[name, args]`, then delegates to the function of that name `replace(real)` supplies, else to the real export. The
 * mock is unregistered once the import settles, so only this evaluation sees it; the caller calls `vi.resetModules()`
 * in its own `finally`, so no later import reuses these modules. Rejects with whatever the import throws.
 */
async function importCli(
  calls: StoreCall[],
  replace?: (real: Store) => Partial<Store>,
): Promise<typeof import("../src/cli.js")> {
  vi.resetModules();
  vi.doMock("../src/store.js", async (importOriginal) => {
    const real = await importOriginal<Store>();
    const custom = replace?.(real) ?? {};
    const seam: Store = {
      resolveStorePath: (...args) => {
        calls.push(["resolveStorePath", args]);
        return (custom.resolveStorePath ?? real.resolveStorePath)(...args);
      },
      load: (...args) => {
        calls.push(["load", args]);
        return (custom.load ?? real.load)(...args);
      },
      save: (...args) => {
        calls.push(["save", args]);
        (custom.save ?? real.save)(...args);
      },
      canonicalPath: (...args) => {
        calls.push(["canonicalPath", args]);
        return (custom.canonicalPath ?? real.canonicalPath)(...args);
      },
    };
    return seam;
  });
  try {
    return await import("../src/cli.js");
  } finally {
    vi.doUnmock("../src/store.js");
  }
}

describe("error and edge cases", () => {
  it("add rejects an empty or whitespace-only title", ({ task }) => {
    const { file, run } = fixture(task);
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
  // Vitest formats a string label for %s as itself, so replacing it reproduces each row's own title; a replacer
  // function keeps a "$" in a label literal.
  const invalidIdTitle = "done and remove reject an invalid id: %s";
  it.each(invalidIds)(invalidIdTitle, (label, ids) => {
    const { file, run } = fixture(invalidIdTitle.replace("%s", () => label));
    fs.writeFileSync(file, SEED);
    const before = bytes(file);
    for (const command of ["done", "remove"]) {
      expect(run([command, ...ids])).toEqual(failure("Error: id must be a positive integer\n"));
      expect(bytes(file).equals(before)).toBe(true);
    }
  });

  it("done and remove reject an unknown id", ({ task }) => {
    const { file, run } = fixture(task);
    fs.writeFileSync(file, SEED);
    const before = bytes(file);
    for (const command of ["done", "remove"]) {
      expect(run([command, "99"])).toEqual(failure("Error: no task with id 99\n"));
      expect(bytes(file).equals(before)).toBe(true);
    }
  });

  it("done on a completed task reports it and changes nothing", ({ task }) => {
    const { file, run } = fixture(task);
    fs.writeFileSync(file, SEED);
    const before = bytes(file);
    expect(run(["done", "1"])).toEqual(success("Task 1 is already done\n"));
    expect(bytes(file).equals(before)).toBe(true);
  });

  it("unknown command prints the error and usage", ({ task }) => {
    const { file, run } = fixture(task);
    fs.writeFileSync(file, SEED);
    const before = bytes(file);
    expect(run(["frobnicate"])).toEqual(failure("Error: unknown command \"frobnicate\"\n" + USAGE));
    expect(bytes(file).equals(before)).toBe(true);
  });

  it("list on a missing file prints \"No tasks.\" and does not create it", ({ task }) => {
    const { dir, file, run } = fixture(task);
    expect(run(["list"])).toEqual(success("No tasks.\n"));
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("done on a missing file does not create it", ({ task }) => {
    const { dir, file, run } = fixture(task);
    expect(run(["done", "1"])).toEqual(failure("Error: no task with id 1\n"));
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("corrupt file is reported and never overwritten: invalid JSON", ({ task }) => {
    const { file, run } = fixture(task);
    fs.writeFileSync(file, "{not json");
    const before = bytes(file);
    for (const args of [["add", "x"], ["list"]]) {
      // The reason is V8's parser message, whose wording is not part of the contract.
      expectErrorLine(run(args), `Error: cannot read ${path.resolve(file)}: `);
      expect(bytes(file).equals(before)).toBe(true);
    }
  });

  it("corrupt file is reported and never overwritten: wrong shape", ({ task }) => {
    const { file, run } = fixture(task);
    fs.writeFileSync(file, "{\"nextId\":\"1\",\"tasks\":[]}");
    const before = bytes(file);
    const expected = failure(`Error: cannot read ${path.resolve(file)}: nextId must be a positive integer\n`);
    for (const args of [["add", "x"], ["list"]]) {
      expect(run(args)).toEqual(expected);
      expect(bytes(file).equals(before)).toBe(true);
    }
  });

  it("missing directory is an I/O failure", ({ task }) => {
    const { dir, run } = fixture(task);
    const missing = path.join(dir, "missing");
    for (const args of [["list"], ["add", "x"]]) {
      expectNativeError(run(args, { TODO_FILE: path.join(missing, "todos.json") }), "ENOENT");
    }
    expect(fs.existsSync(missing)).toBe(false);
  });

  it("directory as task file is an I/O failure", ({ task }) => {
    const { dir, run } = fixture(task);
    const target = path.join(dir, "dir.json");
    fs.mkdirSync(target);
    for (const args of [["list"], ["add", "x"]]) {
      expectNativeError(run(args, { TODO_FILE: target }), "EISDIR");
    }
    expect(fs.statSync(target).isDirectory()).toBe(true);
    expect(fs.readdirSync(target)).toEqual([]);
  });

  it("permission denied is an I/O failure", (ctx) => {
    const fx = fixture(ctx.task);
    const { file, run } = fx;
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
      // test that calls ctx.skip(), so the test disposes of its own fixture first.
      fx.dispose();
      ctx.skip();
      return;
    }
    expectNativeError(r, "EACCES");
    expect(bytes(file).equals(before)).toBe(true);
  });

  // Sequential: its store seam mocks and resets Vitest's module registry, which the whole file shares.
  it.sequential("a failed save after a successful load is reported and changes nothing", async ({ task }) => {
    const { dir, run } = fixture(task);
    // Named like the temporary file the fixed suffix below derives, so the real save refuses the target at its
    // collision check, before it creates or writes anything and whatever the OS permissions allow.
    const file = path.join(dir, ".todo-0123456789ab.tmp");
    fs.writeFileSync(file, SEED);
    const before = bytes(file);
    const calls: StoreCall[] = [];
    try {
      const cli = await importCli(calls, (real) => ({
        save: (f, data) => { real.save(f, data, () => "0123456789ab"); },
      }));
      const expected = failure(`Error: temporary file name collides with ${path.resolve(file)}\n`);
      // Each one changes the seeded data, so each reaches save after a successful load.
      for (const args of [["add", "x"], ["done", "2"], ["remove", "2"]]) {
        calls.length = 0;
        expect(run(args, { TODO_FILE: file }, undefined, cli.main)).toEqual(expected);
        expect(bytes(file).equals(before)).toBe(true);
        expect(fs.readdirSync(dir)).toEqual([".todo-0123456789ab.tmp"]);
        expect(calls.map(([name]) => name)).toEqual(["resolveStorePath", "load", "save"]);
      }
    } finally {
      vi.resetModules();
    }
  });

  it("storage failure is reported before argument errors", ({ task }) => {
    const { dir, file, run } = fixture(task);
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

  it("add fails when ids are exhausted", ({ task }) => {
    const { file, run } = fixture(task);
    fs.writeFileSync(file, "{\"nextId\":9007199254740991,\"tasks\":[]}");
    const before = bytes(file);
    expect(run(["add", "x"])).toEqual(failure("Error: no more task ids available\n"));
    expect(bytes(file).equals(before)).toBe(true);
  });
});

describe("help and dispatch", () => {
  it("--help, --help add and no command print usage", ({ task }) => {
    const { dir, file, run } = fixture(task);
    // Every store access in main starts with io.cwd() and resolves TODO_FILE from io.env, so a seam recording both,
    // and the clock, shows whether a run resolved, loaded or saved the store, even when a read leaves no artifact.
    const accessed: string[] = [];
    const env = new Proxy<Record<string, string | undefined>>({ TODO_FILE: file }, {
      get: (target, key) => {
        accessed.push(`env.get ${String(key)}`);
        return Reflect.get(target, key);
      },
      has: (target, key) => {
        accessed.push(`env.has ${String(key)}`);
        return Reflect.has(target, key);
      },
      ownKeys: (target) => {
        accessed.push("env.ownKeys");
        return Reflect.ownKeys(target);
      },
      getOwnPropertyDescriptor: (target, key) => {
        accessed.push(`env.getOwnPropertyDescriptor ${String(key)}`);
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    const seam: Partial<CliIo> = {
      cwd: () => {
        accessed.push("cwd");
        return dir;
      },
      now: () => {
        accessed.push("now");
        return new Date(NOW);
      },
    };
    for (const args of [["--help"], ["--help", "add"], []]) {
      expect(run(args, env, seam)).toEqual(success(USAGE));
      expect(accessed).toEqual([]);
      expect(fs.readdirSync(dir)).toEqual([]);
    }
    // The same seam records a known command's store access, so the empty record above is not vacuous.
    expect(run(["list"], env, seam)).toEqual(success("No tasks.\n"));
    expect(accessed).toContain("cwd");
    expect(accessed).toContain("env.get TODO_FILE");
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

  it("-h, help and inherited names are unknown commands", ({ task }) => {
    const { dir, run } = fixture(task);
    for (const name of ["-h", "help", "constructor", "ADD"]) {
      expect(run([name])).toEqual(failure(`Error: unknown command "${name}"\n` + USAGE));
    }
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("an unknown name shows its line breaks as escapes, keeping the error on one line", ({ task }) => {
    const { dir, run } = fixture(task);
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

  it("operands after the command word are never options", ({ task }) => {
    const { file, run } = fixture(task);
    expect(run(["add", "--help"])).toEqual(success("Added task 1: --help\n"));
    expect(load(file).tasks[0]?.title).toBe("--help");
  });

  it("list ignores extra operands, --help included", ({ task }) => {
    const { file, run } = fixture(task);
    fs.writeFileSync(file, SEED);
    const before = bytes(file);
    for (const args of [["list", "--help"], ["list", "extra", "--help"]]) {
      expect(run(args)).toEqual(success("[x] 1 Buy milk\n[ ] 2 Call Sam\n"));
      expect(bytes(file).equals(before)).toBe(true);
    }
  });
});

describe("success output", () => {
  it("add prints the added task", ({ task }) => {
    const { run } = fixture(task);
    expect(run(["add", "Buy", "milk"])).toEqual(success("Added task 1: Buy milk\n"));
  });

  it("list prints one line per task", ({ task }) => {
    const { file, run } = fixture(task);
    fs.writeFileSync(file, SEED);
    const before = bytes(file);
    expect(run(["list"])).toEqual(success("[x] 1 Buy milk\n[ ] 2 Call Sam\n"));
    expect(bytes(file).equals(before)).toBe(true);
  });

  it("done prints the completed task", ({ task }) => {
    const { file, run } = fixture(task);
    fs.writeFileSync(file, SEED);
    expect(run(["done", "2"])).toEqual(success("Completed task 2\n"));
    expect(load(file).tasks.find((t) => t.id === 2)?.done).toBe(true);
  });

  it("remove prints the removed task", ({ task }) => {
    const { file, run } = fixture(task);
    fs.writeFileSync(file, SEED);
    expect(run(["remove", "2"])).toEqual(success("Removed task 2\n"));
    expect(load(file)).toEqual({
      nextId: 3,
      tasks: [{ id: 1, title: "Buy milk", done: true, createdAt: "2026-01-01T00:00:00.000Z" }],
    });
  });

  it("a confirmation follows the save, and its failure escapes unreported", ({ task }) => {
    const { file, run } = fixture(task);
    const seeded = "2026-01-01T00:00:00.000Z";
    const cases: { seed?: string; args: string[]; line: string; state: ReturnType<typeof load> }[] = [
      {
        args: ["add", "Buy", "milk"],
        line: "Added task 1: Buy milk\n",
        state: { nextId: 2, tasks: [{ id: 1, title: "Buy milk", done: false, createdAt: NOW }] },
      },
      {
        seed: SEED,
        args: ["done", "2"],
        line: "Completed task 2\n",
        state: {
          nextId: 3,
          tasks: [
            { id: 1, title: "Buy milk", done: true, createdAt: seeded },
            { id: 2, title: "Call Sam", done: true, createdAt: seeded },
          ],
        },
      },
      {
        seed: SEED,
        args: ["remove", "2"],
        line: "Removed task 2\n",
        state: { nextId: 3, tasks: [{ id: 1, title: "Buy milk", done: true, createdAt: seeded }] },
      },
    ];
    for (const { seed, args, line, state } of cases) {
      if (seed === undefined) fs.rmSync(file, { force: true });
      else fs.writeFileSync(file, seed);
      const sentinel = new Error("confirmation not delivered");
      const printed: string[] = [];
      const stored: ReturnType<typeof load>[] = [];
      const errors: string[] = [];
      // Reading the store while main confirms shows the save already happened; the throw then stands for a failed
      // stream write, which must leave main as itself rather than become an "Error: ..." line.
      const stdout = (text: string): void => {
        printed.push(text);
        stored.push(load(file));
        throw sentinel;
      };
      const stderr = (text: string): void => {
        errors.push(text);
      };
      let thrown: unknown;
      try {
        run(args, undefined, { stdout, stderr });
      } catch (e) {
        thrown = e;
      }
      // Identity, not toThrow(sentinel), which compares messages only.
      expect(thrown).toBe(sentinel);
      expect(printed).toEqual([line]);
      expect(stored).toEqual([state]);
      expect(errors).toEqual([]);
      expect(load(file)).toEqual(state);
    }
  });
});

describe("defaults and injection", () => {
  it("uses todos.json in the working directory when TODO_FILE is unset", ({ task }) => {
    const { dir, file, run } = fixture(task);
    expect(run(["add", "x"], {})).toEqual(success("Added task 1: x\n"));
    expect(load(path.join(dir, "todos.json")).tasks.map((t) => t.title)).toEqual(["x"]);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("records the injected clock as createdAt", ({ task }) => {
    const { file, run } = fixture(task);
    expect(run(["add", "x"]).code).toBe(0);
    expect(load(file).tasks[0]?.createdAt).toBe(NOW);
  });

  it("keeps a multi-line title on one list line", ({ task }) => {
    const { file, run } = fixture(task);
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
  // As for the invalid ids, the template yields each row's own title for its fixture.
  const thrownTitle = "a working-directory failure that throws %s becomes one diagnostic";
  it.each(thrown)(thrownTitle, (label, make, text) => {
    const { dir, run } = fixture(thrownTitle.replace("%s", () => label));
    expect(run(["add", "x"], undefined, { cwd: () => { throw make(); } })).toEqual(failure(`Error: ${text}\n`));
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("a failing clock is not reported as a command or storage failure", ({ task }) => {
    const { dir, run } = fixture(task);
    expect(() => run(["list"], undefined, { now: () => new Date(Number.NaN) })).toThrow(RangeError);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

// Sequential: these tests set process.argv, env and exitCode, spy on the process streams and reset the module registry.
describe.sequential("import contract", () => {
  /**
   * Imports a fresh `../src/cli.js` through the recording store seam while `process.argv` is `argv`, `TODO_FILE` names
   * `<dir>/tasks.json`, `process.exitCode` holds a nonzero sentinel and both standard streams are spied on, then
   * asserts that the import created no task file, wrote to neither stream, kept the sentinel and made exactly the
   * store calls `expected`. Restores each spy, the process state and the module registry even when an earlier step
   * throws.
   */
  async function expectInertImport(dir: string, argv: string[], expected: StoreCall[]): Promise<void> {
    const savedArgv = process.argv;
    const savedTodoFile = process.env.TODO_FILE;
    const savedExitCode = process.exitCode;
    const target = path.join(dir, "tasks.json");
    const calls: StoreCall[] = [];
    try {
      // Nonzero, so a guard that assigns process.exitCode without dispatching, even undefined or 0, changes it.
      process.exitCode = 7;
      process.argv = argv;
      process.env.TODO_FILE = target;
      // Each spy is restored by the finally of the try entered as soon as it exists, so failing to install or restore
      // the other one cannot leak it.
      const out = vi.spyOn(process.stdout, "write");
      try {
        const err = vi.spyOn(process.stderr, "write");
        try {
          // A fresh evaluation runs the module's entry guard again under the argv set above.
          await importCli(calls);
          // Any dispatch would have printed, and a dispatched `add x` would also have created the target.
          expect(fs.existsSync(target)).toBe(false);
          expect(out).not.toHaveBeenCalled();
          expect(err).not.toHaveBeenCalled();
          expect(process.exitCode).toBe(7);
          expect(calls).toEqual(expected);
        } finally {
          err.mockRestore();
        }
      } finally {
        out.mockRestore();
      }
    } finally {
      process.argv = savedArgv;
      if (savedTodoFile === undefined) delete process.env.TODO_FILE;
      else process.env.TODO_FILE = savedTodoFile;
      process.exitCode = savedExitCode;
      vi.resetModules();
    }
  }

  it("a non-matching entry argument never dispatches", async ({ task }) => {
    const { dir } = fixture(task);
    const other = path.join(dir, "other.js");
    // Only the guard's read-only canonicalisation of the entry argument and of the module's own path.
    await expectInertImport(dir, [process.execPath, other, "add", "x"], [
      ["canonicalPath", [other]],
      ["canonicalPath", [fileURLToPath(new URL("../src/cli.ts", import.meta.url))]],
    ]);
  });

  it("an absent entry argument never dispatches or canonicalises", async ({ task }) => {
    const { dir } = fixture(task);
    await expectInertImport(dir, [process.execPath], []);
  });
});
