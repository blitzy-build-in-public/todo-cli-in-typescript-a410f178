import { describe, it, expect, beforeEach, afterEach, vi, type TaskContext } from "vitest";
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { main, USAGE, type CliIo } from "../src/cli.js";
import { load } from "../src/store.js";

// Compact, with no trailing newline: a save writes two-space indentation and a newline, so any rewrite changes
// these bytes.
const defaultSeed =
  "{\"nextId\":3,\"tasks\":[{\"id\":1,\"title\":\"Buy milk\",\"done\":true,\"createdAt\":\"2026-01-01T00:00:00.000Z\"}," +
  "{\"id\":2,\"title\":\"Call Sam\",\"done\":false,\"createdAt\":\"2026-01-01T00:00:00.000Z\"}]}";
const now = "2026-01-01T00:00:00.000Z";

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
  /** Throws a one-line refusal unless `dir` still names the directory this fixture acquired. */
  verify(): void;
  /**
   * Unregisters this fixture, then removes its directory unless it is already gone; throws, removing nothing, when
   * `verify` refuses it. Later calls do nothing.
   */
  dispose(): void;
}

const checkout = fs.realpathSync.native(fileURLToPath(new URL("..", import.meta.url)));

/** The device and inode of `s`, which name one directory whatever path reaches it. */
const identity = (s: fs.BigIntStats): string => `${s.dev}:${s.ino}`;

/**
 * Yields the stats of `dir` (by default the checkout root) and of every directory below it, `.git`, `node_modules`
 * and `dist` included, each before its children. Skips a descendant that vanishes during the walk. Throws a one-line
 * refusal naming the temp directory `base` when a directory cannot be read for lack of permission, and rethrows any
 * other error.
 */
function* checkoutDirectories(base: string, dir = checkout): Generator<fs.BigIntStats, void, undefined> {
  let stats: fs.BigIntStats;
  let entries: fs.Dirent[];
  try {
    stats = fs.lstatSync(dir, { bigint: true });
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    const code = e instanceof Error && "code" in e ? e.code : undefined;
    // A descendant whose path vanished mid-walk, as when a build elsewhere deletes it, is skipped. That shows only the
    // path is gone, not the directory behind it; on Linux, the mount checks consider separately the mount locations
    // the walk cannot see.
    if (dir !== checkout && (code === "ENOENT" || code === "ENOTDIR")) return;
    // Confinement cannot be proven for a subtree the test user cannot read, so the check fails closed.
    if (code === "EACCES" || code === "EPERM") {
      throw new Error(
        `cannot confirm temp directory ${base} is outside the checkout: cannot read ${dir} (${code}); make it ` +
          "readable to the test user or run the tests as its owner",
      );
    }
    throw e;
  }
  yield stats;
  // Entries the listing reports as symlinks are skipped: Dirent.isDirectory() is false for them.
  for (const entry of entries) if (entry.isDirectory()) yield* checkoutDirectories(base, path.join(dir, entry.name));
}

/**
 * Reads every checkout directory once, refusing as `checkoutDirectories` does for the temp directory `base`, and
 * returns the devices those directories are on and a test of whether the directory at a real path, or one of its
 * ancestors, has the device and inode of the checkout or of a directory in it. An error statting that path or an
 * ancestor propagates.
 */
function checkoutContains(base: string): { devices: ReadonlySet<bigint>; contains: (real: string) => boolean } {
  // Filesystem identity, not path text, decides containment: case rules differ per volume, so folding case would
  // equate distinct directories on a case-sensitive one, and symlinks, bind mounts or other views could expose the
  // checkout or any directory inside it under an outside path.
  const inside = new Set<string>();
  const devices = new Set<bigint>();
  for (const stats of checkoutDirectories(base)) {
    inside.add(identity(stats));
    devices.add(stats.dev);
  }
  return {
    devices,
    contains: (real) => {
      // A real path holds no symlink or "..", so its lexical ancestors are its real ancestors.
      for (let ancestor = real; ; ancestor = path.dirname(ancestor)) {
        if (inside.has(identity(fs.statSync(ancestor, { bigint: true })))) return true;
        if (path.dirname(ancestor) === ancestor) return false;
      }
    },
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
 * Returns the text of the procfs file `file`, or undefined when reading it fails with ENOENT, ENOTDIR, EACCES or
 * EPERM, as where procfs is not mounted or masks the file or a directory on its path, such as `/proc/self/fdinfo`
 * masked with a regular file. Any other error propagates.
 */
function procText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    const code = e instanceof Error && "code" in e ? e.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM") return undefined;
    throw e;
  }
}

/**
 * Returns every mount `/proc/self/mountinfo` lists, covered mounts included, with the kernel's octal `\NNN` escapes
 * (`\040` for a space) decoded in its paths, type and options, or undefined when these mount records are unavailable:
 * `procText` cannot read that file, it lists no mount, as when it is masked with an empty file, or the fdinfo of a
 * descriptor naming the checkout is unavailable to `procText` or names no mount. Empty lines are skipped. A line
 * without a mount's id, device, root and mount point, or without its filesystem fields, throws, naming only its line
 * number, since mount roots and options can name directories outside this mount namespace; any other error
 * propagates.
 */
function linuxMounts(): Mount[] | undefined {
  const decode = (field: string): string =>
    field.replace(/\\([0-7]{3})/g, (_escape: string, code: string) => String.fromCharCode(parseInt(code, 8)));
  const text = procText("/proc/self/mountinfo");
  if (text === undefined) return undefined;
  const mounts: Mount[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    if (line === "") continue;
    // Fields: mount id, parent id, major:minor, root, mount point, mount options, any optional fields, a lone "-",
    // then filesystem type, source and filesystem options. A "," inside an option is escaped, so a bare one separates.
    const fields = line.split(" ");
    const [id, , device, root, mountPoint] = fields;
    if (id === undefined || device === undefined || root === undefined || mountPoint === undefined) {
      throw new Error(`cannot parse line ${index + 1} of /proc/self/mountinfo`);
    }
    const separator = fields.indexOf("-", 6);
    const type = separator === -1 ? undefined : fields[separator + 1];
    const options = separator === -1 ? undefined : fields[separator + 3];
    if (type === undefined || options === undefined) {
      throw new Error(`cannot parse line ${index + 1} of /proc/self/mountinfo`);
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
  if (mounts.length === 0) return undefined;
  // servingMount reads a descriptor's fdinfo too; the checkout's decides availability here, once, so a later one that
  // cannot be read propagates its error and one that names no mount, or an unlisted one, makes servingMount throw.
  const checkoutFdinfo = withFdinfo(checkout, procText);
  return checkoutFdinfo === undefined || mountIdOf(checkoutFdinfo) === undefined ? undefined : mounts;
}

/** True when `inner` equals `ancestor` or lies beneath it on a path-segment boundary; `/` contains every path. */
const beneath = (inner: string, ancestor: string): boolean =>
  ancestor === "/" || inner === ancestor || inner.startsWith(`${ancestor}/`);

// Linux's asm-generic O_PATH value, which fs.constants does not export. An open with it names a directory without
// read permission and without side effects, not even an overlay copy-up.
const oPath = 0o10000000;

/**
 * Opens a descriptor naming the Linux directory at `real`, returns what `read` returns for the descriptor's
 * `/proc/self/fdinfo` path, and closes it. An error opening `real`, a non-directory included, propagates.
 */
function withFdinfo<T>(real: string, read: (fdinfo: string) => T): T {
  const fd = fs.openSync(real, oPath | fs.constants.O_DIRECTORY);
  try {
    return read(`/proc/self/fdinfo/${fd}`);
  } finally {
    fs.closeSync(fd);
  }
}

/** Returns the mount id the `mnt_id` line of a descriptor's fdinfo text names, or undefined when it has none. */
function mountIdOf(fdinfo: string): string | undefined {
  return /^mnt_id:\s*(\d+)$/m.exec(fdinfo)?.[1];
}

/**
 * Returns the mount in `mounts` that serves the Linux directory at the real path `real`, read from that mount rather
 * than inferred from the path text, and the directory's path within the mount's filesystem. Throws when the
 * descriptor's fdinfo names no mount, or one not in `mounts`, or `real` lies outside its mount point, naming the
 * directory only by `label` and never its path or mount; an error opening `real`, a non-directory included, or reading
 * `/proc` propagates. Only search permission on the path is needed, so a write-only directory qualifies.
 */
function servingMount(real: string, mounts: readonly Mount[], label: string): { mount: Mount; inner: string } {
  const fdinfo = withFdinfo(real, (file) => fs.readFileSync(file, "utf8"));
  const id = mountIdOf(fdinfo);
  const mount = mounts.find((m) => m.id === id);
  if (id === undefined || mount === undefined) {
    throw new Error(`cannot find the mount serving ${label} in /proc/self/mountinfo`);
  }
  const relative = path.posix.relative(mount.mountPoint, real);
  if (relative === ".." || relative.startsWith("../") || path.posix.isAbsolute(relative)) {
    throw new Error(`${label} lies outside the mount point of the mount serving it`);
  }
  return { mount, inner: path.posix.join(mount.root, relative) };
}

/**
 * Returns a test of whether the Linux directory at a real path has its place, the filesystem and the path within it
 * that the mount serving it shows, within the place of the checkout or of any mount inside the checkout, covered
 * mounts included. A bind alias of a checkout directory whose checkout path another mount covers is seen this way,
 * though identity cannot see it. The test's `label` names the directory in `servingMount`'s errors. An error opening a
 * path or reading `/proc` propagates.
 */
function checkoutPlaces(mounts: readonly Mount[]): (real: string, label: string) => boolean {
  const own = servingMount(checkout, mounts, `the checkout ${checkout}`);
  const places = [{ device: own.mount.device, inner: own.inner }];
  for (const mount of mounts) {
    if (beneath(mount.mountPoint, checkout)) places.push({ device: mount.device, inner: mount.root });
  }
  return (real, label) => {
    const { mount, inner } = servingMount(real, mounts, label);
    return places.some((place) => place.device === mount.device && beneath(inner, place.inner));
  };
}

/**
 * Returns the directories an overlay mount writes into, as the text it was mounted with: the values of its
 * `upperdir=` and `workdir=` options, with overlayfs's own escaping removed, under which a backslash keeps the
 * character after it. Returns no entries when neither option is present.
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

const overlayFilesystem = 0x794C7630;

/**
 * Throws a one-line refusal naming the temp directory `base` when a directory its writes reach, from its real path
 * `real` on, lies on an overlay while the mount records `mounts` are unavailable, or when an overlay they describe
 * writes into a directory `inside` places in the checkout: the deepest existing directory on the path its writes take
 * below the overlay's upper directory, or its work directory, each resolved from the text the overlay was mounted
 * with. Each such directory is reached in turn; one on any other filesystem type is left to the identity and place
 * checks of `inside`, whatever backing that filesystem writes to. It writes nothing. An upper or work directory this
 * process cannot see, as one of another mount namespace or one a later mount covers, is judged by the deepest
 * existing directory on the path its text names and not reached further, and a relative one is refused. An error
 * reading the filesystem type of `real` or `/proc` for it propagates; a system error examining an overlay layer, or a
 * directory reached through one, resolving it included, is reported by its code alone, without the original error. A
 * refusal names only `base`, the checkout and `real`, and describes each layer by kind, never by a layer path, reached
 * directory, mount or device, which can name directories outside this mount namespace.
 */
function checkBacking(
  base: string,
  real: string,
  mounts: readonly Mount[] | undefined,
  inside: (real: string, label: string) => boolean,
): void {
  // Node's message for a failed system call names the path it was given, and an overlay layer path can name a
  // directory outside this mount namespace, so an error examining a directory the writes reach through the layers
  // `through` describes is reported by its code alone, still failing closed, and without the original as its cause.
  // The guard's own refusals carry no code and pass through unchanged.
  const layerFailure = (e: unknown, through: string): unknown =>
    e instanceof Error && "code" in e && typeof e.code === "string"
      ? new Error(
          `cannot confirm temp directory ${base} is outside the checkout ${checkout}: its writes${through} reach a ` +
            `directory that cannot be examined (${e.code})`,
        )
      : e;
  // How servingMount's errors name the directory the writes reach through the layers `through` describes.
  const reachedBy = (through: string): string =>
    through === ""
      ? `temp directory ${base}`
      : `the deepest existing directory on the path writes to temp directory ${base}${through} take`;
  // Each existing directory the temp directory's writes reach, with the path below it they land at and the overlay
  // layers they pass through to get there, by kind only, such as " through an overlay upperdir, then an overlay
  // workdir"; `via` is empty for `real` itself. A mount is followed at most once per mount id, directory and remainder.
  const reached = [{ dir: real, below: "", via: "" }];
  const followed = new Set<string>();
  for (let next = reached.pop(); next !== undefined; next = reached.pop()) {
    const { via } = next;
    let served: { mount: Mount; inner: string };
    try {
      // Read as a bigint cut to 32 bits: a 32-bit build sign-extends a magic above 0x7FFFFFFF, such as btrfs's.
      const type = Number(BigInt.asUintN(32, fs.statfsSync(next.dir, { bigint: true }).type));
      if (type !== overlayFilesystem) continue;
      // Reached only for `real` itself: without mount records nothing is pushed, so `next.dir` is never a layer's.
      if (mounts === undefined) {
        throw new Error(
          `cannot confirm temp directory ${base} is outside the checkout ${checkout}: its writes reach ${next.dir}, ` +
            `on filesystem type 0x${type.toString(16)}, an overlay whose layers only the mount records name, and ` +
            "they cannot be read; set TMPDIR to a directory outside the checkout that is not on an overlay",
        );
      }
      served = servingMount(next.dir, mounts, reachedBy(via));
    } catch (e: unknown) {
      // An error examining `real` itself propagates unchanged; one reached through a layer is reported by its code.
      throw via === "" ? e : layerFailure(e, via);
    }
    const { mount, inner } = served;
    const key = JSON.stringify([mount.id, next.dir, next.below]);
    if (mount.type !== "overlay" || followed.has(key)) continue;
    followed.add(key);
    for (const { kind, given } of overlayLayers(mount)) {
      const through = `${via}${via === "" ? " through" : ", then"} an overlay ${kind}dir`;
      // A relative layer names a place in the mounting process's working directory, which cannot be found from here.
      if (!path.posix.isAbsolute(given)) {
        throw new Error(
          `cannot confirm temp directory ${base} is outside the checkout ${checkout}: its writes${via} reach an ` +
            `overlay ${kind}dir given as a relative path`,
        );
      }
      try {
        const layer = visibleRealPath(given);
        // overlayfs writes an entry at its own path below the upper directory, copying up any missing parent there,
        // and stages each copy-up in the work directory. The deepest existing part of that path is what can be
        // checked. A layer this process cannot see, as the host-side upper directory of a container's root overlay or
        // one a later mount covers, is judged by the deepest existing part of the path its given text names.
        const root = layer ?? given;
        const target = kind === "upper" ? path.posix.join(root, inner, next.below) : root;
        let existing = target;
        let landing = visibleRealPath(existing);
        while (landing === undefined) {
          existing = path.posix.dirname(existing);
          landing = visibleRealPath(existing);
        }
        if (inside(landing, reachedBy(through))) {
          const where =
            layer === undefined
              ? `below a checkout directory${through} this process cannot see`
              : `in the checkout${through}`;
          throw new Error(`temp directory is inside the checkout ${checkout}: writes to ${base} land ${where}`);
        }
        // Not followed for a layer this process cannot see: the path the writes take below its deepest existing part
        // is unknown, so following an overlay serving that part would only lengthen the guessed path, round after
        // round.
        if (layer !== undefined) {
          reached.push({ dir: landing, below: path.posix.relative(existing, target), via: through });
        }
      } catch (e: unknown) {
        throw layerFailure(e, through);
      }
    }
  }
}

/**
 * Returns the real path of the directory `fs.mkdtempSync(path.join(os.tmpdir(), "todo-test-"))` allocates in, and the
 * identity that directory had when the path was resolved, so fixtures are allocated in and removed from the directory
 * checked here rather than a later reading of `os.tmpdir()`. Throws when `os.tmpdir()` or that directory is not
 * absolute, when a checkout directory cannot be read, when the backing of the directory's writes cannot be resolved,
 * when a containment check fails, or when that directory is no longer at that path once the checks end. Its checks
 * write nothing:
 * - identity, on every OS: the directory or an ancestor has the device and inode of the checkout or of a directory in
 *   it, as through a symlink or a bind mount;
 * - on Linux, when `linuxMounts` returns the mount records, placement: the directory's place, read from the mount
 *   serving it, lies within the checkout's place or that of any mount inside the checkout, covered mounts included;
 *   and overlay backing: a directory an overlay serving it writes into fails placement or identity;
 * - on Linux, the filesystem type of each directory its writes reach: an overlay is followed through the mount
 *   records and refused without them, and any other type gets only the identity and placement checks.
 * Off Linux, where no write-free check learns a view's backing, an alias beyond identity goes undetected, such as a
 * network or FUSE view of the checkout. The same holds on Linux for a view on a filesystem other than an overlay,
 * such as FUSE, NFS, 9p or a stacking one like eCryptfs, whose writes reach the checkout through backing no mount
 * record places. On Linux without the mount records, as where procfs is absent or masked, its
 * mountinfo lists no mount, or the checkout's fdinfo names none, a directory on the device of any directory the
 * checkout walk reached is refused, as a covered checkout directory bound there cannot be ruled out; an alias
 * elsewhere of a filesystem mounted at a checkout path that another mount covers still goes undetected.
 */
function tempParent(): { dir: string; id: string } {
  const base = os.tmpdir();
  // path.join collapses ".." before any symlink is followed, so check the directory mkdtemp will actually use.
  const parent = path.dirname(path.join(base, "todo-test-"));
  if (!path.isAbsolute(base) || !path.isAbsolute(parent)) throw new Error(`temp directory is not absolute: ${base}`);
  const real = fs.realpathSync.native(parent);
  const held = fs.lstatSync(real, { bigint: true });
  const { devices, contains: identified } = checkoutContains(base);
  const linux = process.platform === "linux";
  const mounts = linux ? linuxMounts() : undefined;
  const placed = mounts === undefined ? (): boolean => false : checkoutPlaces(mounts);
  // `label` names `dir` in an error placing it, never its path.
  const inside = (dir: string, label: string): boolean => placed(dir, label) || identified(dir);
  if (inside(real, `temp directory ${base}`)) {
    throw new Error(`temp directory is inside the checkout ${checkout}: ${base}`);
  }
  if (linux && mounts === undefined && devices.has(held.dev)) {
    throw new Error(
      `cannot confirm temp directory ${base} is outside the checkout ${checkout}: without readable mount records, a ` +
        "directory on a filesystem of the checkout cannot be shown to be outside it; set TMPDIR to a directory on " +
        "another filesystem or make /proc/self/mountinfo and /proc/self/fdinfo readable",
    );
  }
  if (linux) checkBacking(base, real, mounts, inside);
  const current = lstatAt(real);
  if (current === undefined || identity(current) !== identity(held)) {
    throw new Error(`temp directory ${base} was replaced while it was checked; refusing to allocate in it`);
  }
  return { dir: real, id: identity(held) };
}

// Evaluated once, at collection: a throw fails the file before any hook or test runs, and every fixture is allocated
// in this validated directory rather than in a fresh reading of os.tmpdir(). Its identity, the one the checks judged,
// is compared before each allocation, so a directory put at that path afterwards receives no fixture.
const { dir: tempParentDir, id: tempParentId } = tempParent();

/** The stats of `p` itself, never of a symlink's target, or undefined when nothing is reachable at `p`. */
function lstatAt(p: string): fs.BigIntStats | undefined {
  try {
    return fs.lstatSync(p, { bigint: true });
  } catch (e) {
    const code = e instanceof Error && "code" in e ? e.code : undefined;
    // ENOTDIR: an ancestor is no longer a directory, so nothing is reachable at p either.
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw e;
  }
}

// Each running test's fixture, keyed by the test's own task, so a body uses and teardown removes only that test's
// directory however many tests overlap.
const fixtures = new Map<TaskContext["task"], Fixture>();

function acquire(task: TaskContext["task"]): void {
  const parent = lstatAt(tempParentDir);
  if (parent === undefined || identity(parent) !== tempParentId) {
    throw new Error(
      `temp directory ${JSON.stringify(tempParentDir)} was replaced after it was checked; refusing to allocate in it`,
    );
  }
  // Allocated before registration, so an entry exists only for a directory this test actually acquired.
  const dir = fs.mkdtempSync(path.join(tempParentDir, "todo-test-"));
  const made = fs.lstatSync(dir, { bigint: true });
  const uid = process.getuid?.();
  const owned = uid === undefined || (Number(made.uid) === uid && (Number(made.mode) & 0o077) === 0);
  // Every fixture file's access-controlled parent is this private directory, rechecked by verify() before each change;
  // Node lacks openat-style removal: anyone allowed to rename entries in tempParentDir can swap it between
  // check and use.
  if (!made.isDirectory() || !owned) {
    throw new Error(
      `temp directory ${JSON.stringify(dir)} is not a directory private to this user; refusing to use it as a fixture`,
    );
  }
  const acquired = identity(made);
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
        now: () => new Date(now),
        ...overrides,
      };
      const code = entry(args, io);
      return { code, stdout: out.join(""), stderr: err.join("") };
    },
    verify: () => {
      const found = lstatAt(dir);
      if (found === undefined || !found.isDirectory() || identity(found) !== acquired) {
        const what = found === undefined ? "gone" : "no longer the directory this test acquired";
        throw new Error(`fixture directory ${JSON.stringify(dir)} is ${what}; refusing to use it`);
      }
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      // Only this fixture's own entry is dropped, never a newer one under the same task, and before the removal, so
      // no lookup can return a directory that is already gone.
      if (fixtures.get(task) === fx) fixtures.delete(task);
      if (lstatAt(dir) === undefined) return;
      fx.verify();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  fixtures.set(task, fx);
}

/**
 * Returns the fixture `beforeEach` acquired for the calling test, named by its task or, for an it.each row, by its
 * full title. Throws when that test acquired none, when the title matches no registered test or several, or when
 * `verify` refuses the fixture's directory.
 */
function fixture(of: TaskContext["task"] | string): Fixture {
  if (typeof of !== "string") {
    const own = fixtures.get(of);
    if (own === undefined) throw new Error(`test "${of.name}" acquired no fixture`);
    own.verify();
    return own;
  }
  // Vitest 2.1.9 calls an it.each callback with its row only, never the test context, and the invalid-id cases must
  // use it.each, so such a row names itself by the title Vitest formatted for it.
  const named = [...fixtures].filter(([task]) => task.name === of);
  const only = named[0];
  if (named.length !== 1 || only === undefined) {
    throw new Error(`expected one test titled ${JSON.stringify(of)} with a fixture, found ${named.length}`);
  }
  only[1].verify();
  return only[1];
}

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
/** The path `p` as main's diagnostics show it: each CR as `\r` and each LF as `\n`. */
const diagnosticPath = (p: string): string => p.replace(/\r/g, "\\r").replace(/\n/g, "\\n");

type Store = typeof import("../src/store.js");
/** One call through the store seam: the export's name and the arguments it received. */
type StoreCall = { [K in keyof Store]: [K, Parameters<Store[K]>] }[keyof Store];

/** The process state, spies and module registry an importing test changes, and the one restore that undoes them. */
interface ImportScope {
  /** True once `restore` has run: a continuation that resumes afterwards must return without acting. */
  readonly restored: boolean;
  /** Registers `spy` to be restored with the rest, and returns it. */
  track<T extends { mockRestore(): void }>(spy: T): T;
  /**
   * Restores each tracked spy, `process.argv`, `TODO_FILE` and `process.exitCode` as saved, replaces the store seam
   * with a registration that refuses every later import of `../src/store.js` until the next `importCli` registers its
   * own, and resets the module registry; later calls do nothing. Every step runs even when an earlier one throws, so
   * one failure cannot leak what the others put back, and the first failure is rethrown afterwards.
   */
  restore(): void;
}

/**
 * Saves `process.argv`, `TODO_FILE` and `process.exitCode`, and registers the scope's restore with `onFinished`, so
 * call it before changing any of them. Vitest runs that callback after `afterEach` even for a test it timed out, whose
 * pending `finally` may run late or never; the caller's own `finally` calls the same restore. An evaluation of that
 * test that resumes afterwards reaches neither the real store nor a later test's seam.
 */
function importScope(onFinished: TaskContext["onTestFinished"]): ImportScope {
  const argv = process.argv;
  const todoFile = process.env.TODO_FILE;
  const exitCode = process.exitCode;
  const spies: { mockRestore(): void }[] = [];
  let restored = false;
  const restore = (): void => {
    if (restored) return;
    restored = true;
    const errors: unknown[] = [];
    for (const step of [
      ...spies.map((spy) => () => { spy.mockRestore(); }),
      () => { process.argv = argv; },
      () => { if (todoFile === undefined) delete process.env.TODO_FILE; else process.env.TODO_FILE = todoFile; },
      () => { process.exitCode = exitCode; },
      () => { vi.doMock("../src/store.js", () => { throw new Error("store imported after its test finished"); }); },
      () => { vi.resetModules(); },
    ]) {
      try {
        step();
      } catch (err: unknown) {
        errors.push(err);
      }
    }
    if (errors.length > 0) throw errors[0];
  };
  onFinished(restore);
  return {
    get restored() { return restored; },
    track: (spy) => { spies.push(spy); return spy; },
    restore,
  };
}

/** The scope of the `importCli` evaluation whose code is running; undefined outside every evaluation. */
const evaluating = new AsyncLocalStorage<ImportScope>();

/**
 * Evaluates a fresh `../src/cli.js`, bound to `scope`, whose `./store.js` records every call to its four exports in
 * `calls` as `[name, args]`, then delegates to the function of that name `replace(real)` supplies, else to the real
 * export. `vi.doMock` registers this seam in the module registry the whole file shares, not for one evaluation: it
 * serves every import of the store until the next `importCli` replaces it, or `scope.restore()` replaces it with a
 * refusing registration and resets the module cache. Its callers run sequentially. The seam refuses every call,
 * recording none, once `scope` is restored or when it comes from another scope's evaluation; calls from the test body,
 * outside any evaluation, are served while `scope` is live. A factory that settles late therefore rejects instead of
 * caching its seam over a later test's, and a stale evaluation's guard cannot dispatch. Rejects with whatever the
 * import throws.
 */
async function importCli(
  scope: ImportScope,
  calls: StoreCall[],
  replace?: (real: Store) => Partial<Store>,
): Promise<typeof import("../src/cli.js")> {
  vi.resetModules();
  vi.doMock("../src/store.js", async (importOriginal) => {
    const live = (): void => {
      if (scope.restored) throw new Error("store seam used after its test finished");
      const caller = evaluating.getStore();
      if (caller !== undefined && caller !== scope) throw new Error("store seam used by another test's evaluation");
    };
    const real = await importOriginal<Store>();
    live();
    const custom = replace?.(real) ?? {};
    const record = (call: StoreCall): void => {
      live();
      calls.push(call);
    };
    const seam: Store = {
      resolveStorePath: (...args) => {
        record(["resolveStorePath", args]);
        return (custom.resolveStorePath ?? real.resolveStorePath)(...args);
      },
      load: (...args) => {
        record(["load", args]);
        return (custom.load ?? real.load)(...args);
      },
      save: (...args) => {
        record(["save", args]);
        (custom.save ?? real.save)(...args);
      },
      canonicalPath: (...args) => {
        record(["canonicalPath", args]);
        return (custom.canonicalPath ?? real.canonicalPath)(...args);
      },
    };
    return seam;
  });
  return await evaluating.run(scope, () => import("../src/cli.js"));
}

describe("error and edge cases", () => {
  it("add rejects an empty or whitespace-only title", ({ task }) => {
    const { file, run } = fixture(task);
    fs.writeFileSync(file, defaultSeed);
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
    fs.writeFileSync(file, defaultSeed);
    const before = bytes(file);
    for (const command of ["done", "remove"]) {
      expect(run([command, ...ids])).toEqual(failure("Error: id must be a positive integer\n"));
      expect(bytes(file).equals(before)).toBe(true);
    }
  });

  it("done and remove reject an unknown id", ({ task }) => {
    const { file, run } = fixture(task);
    fs.writeFileSync(file, defaultSeed);
    const before = bytes(file);
    for (const command of ["done", "remove"]) {
      expect(run([command, "99"])).toEqual(failure("Error: no task with id 99\n"));
      expect(bytes(file).equals(before)).toBe(true);
    }
  });

  it("done on a completed task reports it and changes nothing", ({ task }) => {
    const { file, run } = fixture(task);
    fs.writeFileSync(file, defaultSeed);
    const before = bytes(file);
    expect(run(["done", "1"])).toEqual(success("Task 1 is already done\n"));
    expect(bytes(file).equals(before)).toBe(true);
  });

  it("unknown command prints the error and usage", ({ task }) => {
    const { file, run } = fixture(task);
    fs.writeFileSync(file, defaultSeed);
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
      expectErrorLine(run(args), `Error: cannot read ${diagnosticPath(path.resolve(file))}: `);
      expect(bytes(file).equals(before)).toBe(true);
    }
  });

  it("corrupt file is reported and never overwritten: wrong shape", ({ task }) => {
    const { file, run } = fixture(task);
    fs.writeFileSync(file, "{\"nextId\":\"1\",\"tasks\":[]}");
    const before = bytes(file);
    const expected = failure(
      `Error: cannot read ${diagnosticPath(path.resolve(file))}: nextId must be a positive integer\n`,
    );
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
    fs.writeFileSync(file, defaultSeed);
    const before = bytes(file);
    // Both mode changes go through a descriptor of the file checked below, so no other file put at this path gets them.
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    let r: Result | undefined;
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (identity(opened) !== identity(fs.lstatSync(file, { bigint: true }))) {
        throw new Error(`${JSON.stringify(file)} was replaced while it was opened; refusing to change its mode`);
      }
      fx.verify();
      const mode = Number(opened.mode) & 0o777;
      fs.fchmodSync(fd, 0o000);
      try {
        if (!readable(file)) r = run(["list"]);
      } finally {
        fs.fchmodSync(fd, mode);
      }
    } finally {
      fs.closeSync(fd);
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
  it.sequential("a failed save after a successful load is reported and changes nothing", async (ctx) => {
    const { dir, run } = fixture(ctx.task);
    // Named like the temporary file the fixed suffix below derives, so the real save refuses the target at its
    // collision check, before it creates or writes anything and whatever the OS permissions allow.
    const file = path.join(dir, ".todo-0123456789ab.tmp");
    fs.writeFileSync(file, defaultSeed);
    const before = bytes(file);
    const calls: StoreCall[] = [];
    const scope = importScope(ctx.onTestFinished);
    try {
      const cli = await importCli(scope, calls, (real) => ({
        save: (f, data) => { real.save(f, data, () => "0123456789ab"); },
      }));
      if (scope.restored) return;
      const expected = failure(`Error: temporary file name collides with ${diagnosticPath(path.resolve(file))}\n`);
      // Each one changes the seeded data, so each reaches save after a successful load.
      for (const args of [["add", "x"], ["done", "2"], ["remove", "2"]]) {
        calls.length = 0;
        expect(run(args, { TODO_FILE: file }, undefined, cli.main)).toEqual(expected);
        expect(bytes(file).equals(before)).toBe(true);
        expect(fs.readdirSync(dir)).toEqual([".todo-0123456789ab.tmp"]);
        expect(calls.map(([name]) => name)).toEqual(["resolveStorePath", "load", "save"]);
      }
    } finally {
      scope.restore();
    }
  });

  it("storage failure is reported before argument errors", ({ task }) => {
    const { dir, file, run } = fixture(task);
    fs.writeFileSync(file, "{not json");
    const before = bytes(file);
    for (const args of [["add", ""], ["done", "abc"]]) {
      expectErrorLine(run(args), `Error: cannot read ${diagnosticPath(path.resolve(file))}: `);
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
    // main's normal store-setup path reads the clock, io.cwd() and io.env, so a seam recording all three catches entry
    // into that path even when a read leaves no file.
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
        return new Date(now);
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
    fs.writeFileSync(file, defaultSeed);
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
    fs.writeFileSync(file, defaultSeed);
    const before = bytes(file);
    expect(run(["list"])).toEqual(success("[x] 1 Buy milk\n[ ] 2 Call Sam\n"));
    expect(bytes(file).equals(before)).toBe(true);
  });

  it("done prints the completed task", ({ task }) => {
    const { file, run } = fixture(task);
    fs.writeFileSync(file, defaultSeed);
    expect(run(["done", "2"])).toEqual(success("Completed task 2\n"));
    expect(load(file).tasks.find((t) => t.id === 2)?.done).toBe(true);
  });

  it("remove prints the removed task", ({ task }) => {
    const { file, run } = fixture(task);
    fs.writeFileSync(file, defaultSeed);
    expect(run(["remove", "2"])).toEqual(success("Removed task 2\n"));
    expect(load(file)).toEqual({
      nextId: 3,
      tasks: [{ id: 1, title: "Buy milk", done: true, createdAt: "2026-01-01T00:00:00.000Z" }],
    });
  });

  it("a confirmation follows the save, and its failure escapes unreported", ({ task }) => {
    const { file, run, verify } = fixture(task);
    const seeded = "2026-01-01T00:00:00.000Z";
    const cases: { seed?: string; args: string[]; line: string; state: ReturnType<typeof load> }[] = [
      {
        args: ["add", "Buy", "milk"],
        line: "Added task 1: Buy milk\n",
        state: { nextId: 2, tasks: [{ id: 1, title: "Buy milk", done: false, createdAt: now }] },
      },
      {
        seed: defaultSeed,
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
        seed: defaultSeed,
        args: ["remove", "2"],
        line: "Removed task 2\n",
        state: { nextId: 3, tasks: [{ id: 1, title: "Buy milk", done: true, createdAt: seeded }] },
      },
    ];
    for (const { seed, args, line, state } of cases) {
      verify();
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
    expect(load(file).tasks[0]?.createdAt).toBe(now);
  });

  it("keeps a multi-line title on one list line", ({ task }) => {
    const { file, run } = fixture(task);
    expect(run(["add", "Buy\nmilk"])).toEqual(success("Added task 1: Buy\nmilk\n"));
    expect(load(file).tasks[0]?.title).toBe("Buy\nmilk");
    expect(run(["list"])).toEqual(success("[ ] 1 Buy milk\n"));
  });
});

describe("error translation", () => {
  const thrown: [string, () => unknown, string][] = [
    ["an Error", () => new Error("uv_cwd"), "uv_cwd"],
    ["an Error with a line break", () => new Error("a\r\nb"), "a\\r\\nb"],
    ["a string", () => "boom", "boom"],
    ["a null-prototype object", () => Object.create(null) as unknown, "unknown error"],
  ];
  const thrownTitle = "a working-directory failure that throws %s becomes one diagnostic";
  it.each(thrown)(thrownTitle, (label, make, text) => {
    const { dir, run } = fixture(thrownTitle.replace("%s", () => label));
    expect(run(["add", "x"], undefined, { cwd: () => { throw make(); } })).toEqual(failure(`Error: ${text}\n`));
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("a failing clock becomes one diagnostic and leaves the store untouched", ({ task }) => {
    const { dir, file, run } = fixture(task);
    fs.writeFileSync(file, defaultSeed);
    const before = bytes(file);
    const reached: string[] = [];
    const cwd = (): string => {
      reached.push("cwd");
      return dir;
    };
    const unavailable = (): Date => { throw new Error("clock unavailable"); };
    for (const args of [["list"], ["add", "x"]]) {
      expect(run(args, undefined, { cwd, now: unavailable })).toEqual(failure("Error: clock unavailable\n"));
      // An invalid date's toISOString() throws a RangeError whose wording is V8's.
      expectErrorLine(run(args, undefined, { cwd, now: () => new Date(Number.NaN) }), "Error: ");
      expect(bytes(file).equals(before)).toBe(true);
    }
    expect(reached).toEqual([]);
  });

  it("a corrupt file's parser message stays on one line", ({ task }) => {
    const { file, run } = fixture(task);
    expect(run(["add", "Buy milk"]).code).toBe(0);
    const trailingComma = fs.readFileSync(file, "utf8").replace("\n  ]", ",\n  ]");
    // Each seed has a line break near its error position, so a parser that quotes the source there puts one into its
    // message. The parser's wording is V8's, so the expected reason is computed from JSON.parse, not pinned.
    const seeds = ["{\"a\":\n x}", trailingComma, "x\rAll 3 tasks OK.", trailingComma.replace(/\n/g, "\r\n")];
    const prefix = `Error: cannot read ${diagnosticPath(path.resolve(file))}: `;
    for (const seed of seeds) {
      let parserError: unknown;
      try {
        JSON.parse(seed);
      } catch (e: unknown) {
        parserError = e;
      }
      expect(parserError).toBeInstanceOf(SyntaxError);
      const reason = parserError instanceof Error ? parserError.message : "";
      fs.writeFileSync(file, seed);
      const before = bytes(file);
      const r = run(["list"]);
      expectErrorLine(r, prefix);
      expect(r).toEqual(failure(prefix + diagnosticPath(reason) + "\n"));
      expect(bytes(file).equals(before)).toBe(true);
    }
  });
});

// Sequential: these tests set process.argv, env and exitCode, spy on the process streams and reset the module registry.
describe.sequential("import contract", () => {
  async function expectInertImport(
    onFinished: TaskContext["onTestFinished"],
    dir: string,
    argv: string[],
    expected: StoreCall[],
    replace?: (real: Store) => Partial<Store>,
  ): Promise<void> {
    const target = path.join(dir, "tasks.json");
    const calls: StoreCall[] = [];
    const scope = importScope(onFinished);
    try {
      // Nonzero, so a guard that assigns process.exitCode without dispatching, even undefined or 0, changes it.
      process.exitCode = 7;
      process.argv = argv;
      process.env.TODO_FILE = target;
      const out = scope.track(vi.spyOn(process.stdout, "write"));
      const err = scope.track(vi.spyOn(process.stderr, "write"));
      // A fresh evaluation runs the module's entry guard again under the argv set above.
      await importCli(scope, calls, replace);
      if (scope.restored) return;
      // Any dispatch would have printed, and a dispatched `add x` would also have created the target.
      expect(fs.existsSync(target)).toBe(false);
      expect(out).not.toHaveBeenCalled();
      expect(err).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(7);
      expect(calls).toEqual(expected);
    } finally {
      scope.restore();
    }
  }

  it("a non-matching entry argument never dispatches", async ({ task, onTestFinished }) => {
    const { dir } = fixture(task);
    const other = path.join(dir, "other.js");
    await expectInertImport(onTestFinished, dir, [process.execPath, other, "add", "x"], [
      ["canonicalPath", [other]],
      ["canonicalPath", [fileURLToPath(new URL("../src/cli.ts", import.meta.url))]],
    ]);
  });

  it("an absent entry argument never dispatches or canonicalises", async ({ task, onTestFinished }) => {
    const { dir } = fixture(task);
    await expectInertImport(onTestFinished, dir, [process.execPath], []);
  });

  it("an entry argument whose canonicalisation throws never dispatches", async ({ task, onTestFinished }) => {
    const { dir } = fixture(task);
    // As canonicalPath's path.resolve fallback throws for a relative path when no working directory is available.
    const uvCwd = new Error("ENOENT: no such file or directory, uv_cwd");
    await expectInertImport(onTestFinished, dir, [process.execPath, "other.js", "add", "x"], [
      ["canonicalPath", ["other.js"]],
    ], () => ({ canonicalPath: () => { throw uvCwd; } }));
  });

  it("a matching entry argument dispatches and sets the exit code", async ({ task, onTestFinished }) => {
    const { file } = fixture(task);
    const self = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    const scope = importScope(onTestFinished);
    try {
      process.exitCode = 7;
      process.env.TODO_FILE = file;
      const out = scope.track(vi.spyOn(process.stdout, "write")).mockImplementation(() => true);
      const err = scope.track(vi.spyOn(process.stderr, "write")).mockImplementation(() => true);
      process.argv = [process.execPath, self, "done", "abc"];
      await importCli(scope, []);
      if (scope.restored) return;
      expect(process.exitCode).toBe(1);
      expect(err.mock.calls).toEqual([["Error: id must be a positive integer\n"]]);
      expect(out).not.toHaveBeenCalled();
      expect(fs.existsSync(file)).toBe(false);
      err.mockClear();
      process.argv = [process.execPath, self, "--help"];
      await importCli(scope, []);
      if (scope.restored) return;
      expect(process.exitCode).toBe(0);
      expect(out.mock.calls).toEqual([[USAGE]]);
      expect(err).not.toHaveBeenCalled();
    } finally {
      scope.restore();
    }
  });
});
