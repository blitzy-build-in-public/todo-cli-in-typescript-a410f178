import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, type TaskContext } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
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
const sampleData: TodoData = frozen({
  nextId: 3,
  tasks: [
    { id: 1, title: "Buy milk", done: true, createdAt: "2026-01-01T00:00:00.000Z" },
    { id: 2, title: "Call Sam", done: false, createdAt: "2026-01-01T00:00:00.000Z" },
  ],
});

// The bytes a save of sampleData must write, captured before any save runs, so no save can alter the expectation.
const sampleText = JSON.stringify(sampleData, null, 2) + "\n";

const tempNamePattern = /^\.todo-.*\.tmp$/i;

/** `text` as exactly `size` bytes: the text, then spaces, which JSON.parse skips as whitespace. */
function paddedText(text: string, size: number): Buffer {
  const bytes = Buffer.alloc(size, " ");
  bytes.write(text);
  return bytes;
}

/** One task whose title makes the text save writes for it exactly `size` bytes long. */
function dataOfSize(size: number): TodoData {
  const task = { id: 1, title: "", done: false, createdAt: "2026-01-01T00:00:00.000Z" };
  const empty = Buffer.byteLength(JSON.stringify({ nextId: 2, tasks: [task] }, null, 2) + "\n");
  return { nextId: 2, tasks: [{ ...task, title: "x".repeat(size - empty) }] };
}

const checkout = fs.realpathSync.native(fileURLToPath(new URL("..", import.meta.url)));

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

interface Served extends Place {
  mount: Mount;
}

/** True when `inner` equals `ancestor` or lies beneath it on a path-segment boundary; `/` contains every path. */
function beneath(inner: string, ancestor: string): boolean {
  return ancestor === "/" || inner === ancestor || inner.startsWith(`${ancestor}/`);
}

/**
 * Returns the text of the procfs file `file`, or undefined when procfs does not serve it to this process, as in a
 * chroot or sandbox where procfs is absent or the file, or a directory on its path, is masked: the read fails with
 * ENOENT, ENOTDIR, EACCES or EPERM. Any other error propagates.
 */
function readProc(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err: unknown) {
    const code = err instanceof Error && "code" in err ? err.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM") {
      return undefined;
    }
    throw err;
  }
}

/**
 * Returns every mount `/proc/self/mountinfo` lists, covered mounts included, with the kernel's octal `\NNN` escapes
 * (`\040` for a space) decoded in its paths, type and options. Returns undefined when `readProc` finds the file
 * unavailable or it lists no mount, as when it is masked with an empty file. Empty lines are skipped; any other line
 * it cannot parse, lacking a mount id, device, root, mount point, the lone "-" separator, filesystem type or filesystem
 * options, throws, naming only its line number, since mount roots and options can name directories outside this mount
 * namespace. Any other read error propagates.
 */
function linuxMounts(): Mount[] | undefined {
  const decode = (field: string): string =>
    field.replace(/\\([0-7]{3})/g, (_escape: string, code: string) => String.fromCharCode(parseInt(code, 8)));
  const text = readProc("/proc/self/mountinfo");
  if (text === undefined) {
    return undefined;
  }
  const mounts: Mount[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    if (line === "") {
      continue;
    }
    // Fields: mount id, parent id, major:minor, root, mount point, mount options, any optional fields, a lone "-",
    // then filesystem type, source and filesystem options. A "," inside an option is escaped, so a bare one separates.
    const fields = line.split(" ");
    const [id, , device, root, mountPoint] = fields;
    const separator = fields.indexOf("-", 6);
    const type = separator === -1 ? undefined : fields[separator + 1];
    const options = separator === -1 ? undefined : fields[separator + 3];
    if (
      id === undefined ||
      device === undefined ||
      root === undefined ||
      mountPoint === undefined ||
      type === undefined ||
      options === undefined
    ) {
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
  return mounts.length === 0 ? undefined : mounts;
}

// O_PATH as Linux's asm-generic fcntl.h defines it; fs.constants does not export it. placeOf opens with it because
// such an open needs only search permission and writes nothing, yet the descriptor's fdinfo names the serving mount.
const oPath = 0o10000000;

/**
 * Returns the filesystem holding the Linux file or directory at the real path `real`, its path within that
 * filesystem, and the mount that serves the opened path, read from that mount rather than inferred from the path
 * text, or undefined when `readProc` finds the descriptor's fdinfo unavailable or that fdinfo names no mount. An
 * `O_PATH` open needs no read permission and writes nothing, not even an overlay copy-up. Throws when the mount the
 * fdinfo names is not in `mounts` or `real` lies outside its mount point, naming the directory only by `label` and
 * never its path or mount; an open error and any other error reading `/proc` propagate.
 */
function placeOf(real: string, mounts: readonly Mount[], label: string): Served | undefined {
  const fd = fs.openSync(real, oPath);
  let fdinfo: string | undefined;
  try {
    fdinfo = readProc(`/proc/self/fdinfo/${fd}`);
  } finally {
    fs.closeSync(fd);
  }
  const id = fdinfo === undefined ? undefined : /^mnt_id:\s*(\d+)$/m.exec(fdinfo)?.[1];
  if (id === undefined) {
    return undefined;
  }
  const mount = mounts.find((m) => m.id === id);
  if (mount === undefined) {
    throw new Error(`cannot find the mount serving ${label} in /proc/self/mountinfo`);
  }
  const relative = path.posix.relative(mount.mountPoint, real);
  if (relative === ".." || relative.startsWith("../") || path.posix.isAbsolute(relative)) {
    throw new Error(`${label} lies outside the mount point of the mount serving it`);
  }
  return { device: mount.device, inner: path.posix.join(mount.root, relative), mount };
}

/** The device and inode of `directory`, which name one directory whatever path reaches it. */
function identity(directory: string): string {
  const id = fs.statSync(directory, { bigint: true });
  return `${id.dev}:${id.ino}`;
}

interface CheckoutDirectory {
  directory: string;
  id: string;
  entries: fs.Dirent[];
}

/**
 * Yields the checkout root and every directory below it, `.git`, `node_modules` and `dist` included, each read as it
 * is reached. It does not descend into an entry `readdirSync` reports as a symlink. A descendant removed during the
 * walk, as a build elsewhere can do, is skipped. Any other error, and any error at the root, propagates, so a walk
 * that cannot complete refuses.
 */
function* checkoutDirectories(): Generator<CheckoutDirectory, void, undefined> {
  const pending = [checkout];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    let id: string;
    let entries: fs.Dirent[];
    try {
      id = identity(next);
      entries = fs.readdirSync(next, { withFileTypes: true });
    } catch (err: unknown) {
      const code = err instanceof Error && "code" in err ? err.code : undefined;
      if (next !== checkout && (code === "ENOENT" || code === "ENOTDIR")) {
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
  /** The device and inode of every directory the checkout walk read. */
  identities: Set<string>;
  /** The device, as the decimal `dev` a bigint `statSync` reports, of every directory the checkout walk read. */
  devices: Set<string>;
  /** The first directory the walk read on a device other than the checkout root's, or undefined when none is. */
  otherDevice: string | undefined;
  /** On Linux with readable mount records, every mount; otherwise undefined. */
  mounts: Mount[] | undefined;
  /** With mount records, the place of the checkout and that of every mount inside it, covered mounts included. */
  places: Place[];
}

/**
 * Gathers the checkout's bounds from one walk: the identity and device of every directory it reads, and the first on
 * a device other than the checkout root's. On Linux, mount records that `readProc` finds unavailable or that list no
 * mount, and checkout fdinfo that is unavailable or names no mount, leave `mounts` undefined and `places` empty. An
 * error walking the checkout, an unparseable mount record, and any other error reading `/proc`, propagate.
 */
function checkoutBounds(): CheckoutBounds {
  // A mount can expose any checkout directory as its root, so every one counts, not only the checkout root.
  const identities = new Set<string>();
  // A bind alias keeps its source's device, so without mount records these are the devices an alias can be on.
  const devices = new Set<string>();
  // An identity begins with its device, so this prefix marks a directory on the checkout root's device.
  const rootDevice = `${fs.statSync(checkout, { bigint: true }).dev}:`;
  let otherDevice: string | undefined;
  for (const { directory, id } of checkoutDirectories()) {
    identities.add(id);
    devices.add(id.slice(0, id.indexOf(":")));
    if (otherDevice === undefined && !id.startsWith(rootDevice)) {
      otherDevice = directory;
    }
  }
  const mounts = process.platform === "linux" ? linuxMounts() : undefined;
  const checkoutPlace = mounts === undefined ? undefined : placeOf(checkout, mounts, `the checkout ${checkout}`);
  if (mounts === undefined || checkoutPlace === undefined) {
    return { identities, devices, otherDevice, mounts: undefined, places: [] };
  }
  const places: Place[] = [checkoutPlace];
  for (const mount of mounts) {
    if (beneath(mount.mountPoint, checkout)) {
      places.push({ device: mount.device, inner: mount.root });
    }
  }
  return { identities, devices, otherDevice, mounts, places };
}

/**
 * Applies the non-writing checks to the directory at the real path `real`, which lies inside the checkout when it or
 * an ancestor shares a device and inode with a checkout directory, or, with mount records, when its place lies within
 * one of the checkout's places. Returns that verdict and, with mount records, the directory's place and serving mount.
 * Throws when its fdinfo is unavailable or names no mount although the checkout's named one, naming the directory, here
 * and in `placeOf`, only by `label` and never its path or mount; any other error propagates.
 */
function containment(
  real: string,
  bounds: CheckoutBounds,
  label: string,
): { inside: boolean; served: Served | undefined } {
  // A mount can cover the checkout path a bind alias was taken from, hiding it from the walk, so on Linux a place may
  // lie neither within the checkout's place nor within that of any mount inside it, covered or not.
  const served = bounds.mounts === undefined ? undefined : placeOf(real, bounds.mounts, label);
  if (bounds.mounts !== undefined && served === undefined) {
    throw new Error(`cannot find the mount serving ${label}: its /proc/self/fdinfo entry is unavailable or names none`);
  }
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
 * character after it. It returns no entries when neither option is present.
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

// overlayfs's f_type. An overlay's writes land in the upper and work directories its mount record names.
const overlayFilesystem = 0x794c7630;

/** The `statfs` magic number of the Linux directory `directory`, as an unsigned 32-bit value. Errors propagate. */
function filesystemType(directory: string): number {
  // f_type is a signed word, so a 32-bit build sign-extends a magic number above 0x7fffffff; its low 32 bits are it.
  return Number(BigInt.asUintN(32, fs.statfsSync(directory, { bigint: true }).type));
}

/**
 * Returns the real path of the directory fixtures are allocated in, the parent of the joined `todo-test-` prefix
 * (`path.join` collapses `..` before symlinks resolve), once checks that write nothing place it outside the checkout.
 * It is refused when it or an ancestor shares a device and inode with a directory the checkout walk read, as a symlink,
 * junction, case variant or visible bind alias of one does. On Linux it is also refused when its place, read from the
 * mount serving it, lies within that of the checkout or of a mount inside it, covered mounts included; when `statfs`
 * reports an overlay, its upper and work directories, as this process resolves its mount options, are held to the
 * same checks. Limits: a layer this process cannot see is judged only by the deepest visible directory on the path its
 * option text names, and a view on a filesystem other than an overlay, such as FUSE, NFS, 9p or a stacking one like
 * eCryptfs, whose writes reach the checkout through backing no mount record places goes undetected, as off Linux.
 * Without readable mount records, or with checkout fdinfo that is unavailable or names no mount, the place checks are
 * skipped, and an overlay is refused, as are a temp parent sharing a device with any directory the checkout walk read
 * and a checkout holding a directory on another device; an alias of a hidden checkout directory on a device no walked
 * directory has, as under a mount from the checkout root's own device stacked over another mount, still goes
 * undetected. Off Linux, the identity checks alone establish the backing, so neither a directory hidden beneath a
 * mount inside the checkout nor a view whose writes land elsewhere is detected. A relative `os.tmpdir()` is refused.
 * Other errors propagate, except unavailable procfs and an unresolvable layer path, handled as above, a checkout
 * directory removed mid-walk, which is skipped, and a system error examining an overlay layer or a directory reached
 * through one, which is reported by its code alone, without the original error. A refusal names only the temp base as
 * given, its real path, the checkout and checkout directories, and describes each overlay layer by kind, never by a
 * layer path, reached directory, mount or device, which can name directories outside this mount namespace. It runs in
 * `beforeAll`, so a refusal is a setup failure: the run fails and Vitest reports the file's tests as skipped, with no
 * fixture allocated.
 */
function assertExternalTempBase(): string {
  const base = os.tmpdir();
  if (!path.isAbsolute(base)) {
    throw new Error(`temp base is not an absolute path: ${base}`);
  }
  const real = fs.realpathSync.native(path.dirname(path.join(base, "todo-test-")));
  const refusal = `temp base ${base} (real path ${real}) is inside the checkout ${checkout}`;
  const doubt = `cannot confirm temp base ${base} (real path ${real}) is outside the checkout ${checkout}`;
  const bounds = checkoutBounds();
  if (process.platform === "linux" && bounds.mounts === undefined) {
    if (bounds.otherDevice !== undefined) {
      // Without mount records, a mount inside the checkout can cover a checkout directory that a bind alias still
      // exposes, and the walk reads only the covering mount's root, whose device can differ from the checkout root's.
      throw new Error(
        `${doubt}: without /proc mount records, the checkout directory ${bounds.otherDevice}, on a device other ` +
          "than the checkout root's, may be a mount covering a directory another path exposes",
      );
    }
    // A bind alias keeps its source's device, and the walk cannot reach a checkout directory hidden beneath a mount,
    // so without mount records a temp parent on the device of any directory the walk read may be such an alias.
    const device = String(fs.statSync(real, { bigint: true }).dev);
    if (bounds.devices.has(device)) {
      throw new Error(
        `${doubt}: it shares a filesystem with the checkout, and without readable mount records an alias of a ` +
          "checkout directory hidden beneath a mount cannot be ruled out; set TMPDIR to a directory on another " +
          "filesystem",
      );
    }
  }
  // Node's message for a failed system call names the path it was given, and an overlay layer path can name a
  // directory outside this mount namespace, so an error examining a directory the writes reach through the layers
  // `through` describes is reported by its code alone, still failing closed, and without the original as its cause.
  // The guard's own refusals carry no code and pass through unchanged.
  const layerFailure = (err: unknown, through: string): unknown =>
    err instanceof Error && "code" in err && typeof err.code === "string"
      ? new Error(`${doubt}: its writes${through} reach a directory that cannot be examined (${err.code})`)
      : err;
  // How placeOf's and containment's errors name the directory the writes reach through the layers `through` describes.
  const reachedBy = (through: string): string =>
    through === ""
      ? `temp base ${base}`
      : `the deepest existing directory on the path writes to temp base ${base}${through} take`;
  // Each existing directory the temp base's writes reach, the path below it they land at, and the overlay layers they
  // pass through to get there, by kind only, such as " through an overlay upperdir, then an overlay workdir", starting
  // with the base itself, whose `via` is empty. A mount already followed for the same landing path is skipped.
  const reached = [{ directory: real, below: "", via: "" }];
  const followed = new Set<string>();
  for (let next = reached.pop(); next !== undefined; next = reached.pop()) {
    const { via } = next;
    let served: Served;
    try {
      const verdict = containment(next.directory, bounds, reachedBy(via));
      if (verdict.inside) {
        throw new Error(via === "" ? refusal : `${refusal}: its writes${via} land in the checkout`);
      }
      if (process.platform !== "linux") {
        continue;
      }
      const type = filesystemType(next.directory);
      if (type !== overlayFilesystem) {
        continue;
      }
      if (verdict.served?.mount.type !== "overlay") {
        const where = via === "" ? "it is on an overlay" : `its writes${via} reach a directory on an overlay`;
        throw new Error(
          `${doubt}: ${where} (filesystem type 0x${type.toString(16)}), and no overlay mount record names its upper ` +
            "and work directories",
        );
      }
      served = verdict.served;
    } catch (err: unknown) {
      // An error examining the base itself propagates unchanged; one reached through a layer is reported by its code.
      throw via === "" ? err : layerFailure(err, via);
    }
    const key = `${served.mount.id}\n${next.directory}\n${next.below}`;
    if (followed.has(key)) {
      continue;
    }
    followed.add(key);
    for (const { kind, given } of overlayLayers(served.mount)) {
      const through = `${via}${via === "" ? " through" : ", then"} an overlay ${kind}dir`;
      // A relative layer names a place in the mounting process's working directory, which cannot be found from here.
      if (!path.posix.isAbsolute(given)) {
        throw new Error(`${doubt}: its writes${via} reach an overlay ${kind}dir given as a relative path`);
      }
      try {
        const layer = visibleRealPath(given);
        // overlayfs writes an entry at its own path below the upper directory, copying up any missing parent there,
        // and stages each copy-up in the work directory. The deepest existing part of that path is what can be
        // checked. A layer this process cannot see, as the host-side upper directory of a container's root overlay or
        // one a later mount covers, is judged by the deepest existing part of the path its given text names.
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
          if (containment(resolved, bounds, reachedBy(through)).inside) {
            throw new Error(
              `${refusal}: its writes land below a checkout directory${through}, which this process cannot see`,
            );
          }
          continue;
        }
        reached.push({ directory: resolved, below: path.posix.relative(existing, target), via: through });
      } catch (err: unknown) {
        throw layerFailure(err, through);
      }
    }
  }
  return real;
}

// The real path assertExternalTempBase verified and the identity of the directory it then named, both set once in
// beforeAll. Every fixture is allocated in it, so an os.tmpdir() alias repointed after the check cannot move a
// fixture, or the removal of one, into the checkout, and a directory put at that path since is refused.
let tempParent: { real: string; id: string } | undefined;

beforeAll(() => {
  const real = assertExternalTempBase();
  tempParent = { real, id: identity(real) };
});

/**
 * True when `parent` still names the directory whose identity is `id` and, given `dir`, `dir` resolves to its own
 * entry in `parent`, through no link. A path that is gone or runs through a non-directory fails the check; any other
 * error propagates.
 */
function inVerifiedParent(parent: string, id: string, dir?: string): boolean {
  try {
    const placed = dir === undefined || fs.realpathSync.native(dir) === path.join(parent, path.basename(dir));
    return placed && identity(parent) === id;
  } catch (err: unknown) {
    const code = err instanceof Error && "code" in err ? err.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return false;
    }
    throw err;
  }
}

interface Fixture {
  dir: string;
  file: string;
  /**
   * Removes `dir`, once. Throws and removes nothing when `dir` no longer names the directory acquired, by type, device,
   * inode and owner, or the temp parent is no longer the directory beforeAll verified. A `dir` already gone is left
   * alone.
   */
  dispose(): void;
}

// Each running test's fixture, keyed by the test's own task, so a body, a helper and teardown use only that test's
// directory however many tests overlap.
const fixtures = new Map<TaskContext["task"], Fixture>();

/**
 * Creates a fresh directory in the verified temp parent, then registers its fixture under `task`. Throws, allocating
 * nothing, when the parent's path no longer names the directory beforeAll verified. Once the directory is created,
 * throws when it is not that directory's own entry, after removing it non-recursively; a failed removal is reported
 * with the refusal. Registers nothing when it throws.
 */
function acquire(task: TaskContext["task"]): void {
  if (tempParent === undefined) {
    throw new Error("the temp parent was not verified: assertExternalTempBase did not run in beforeAll");
  }
  const { real: parent, id } = tempParent;
  if (!inVerifiedParent(parent, id)) {
    throw new Error(`refusing to allocate in ${parent}: it is no longer the temp parent beforeAll verified`);
  }
  // Allocated before registration, so an entry exists only for a directory this test actually acquired.
  const dir = fs.mkdtempSync(path.join(parent, "todo-test-"));
  if (!inVerifiedParent(parent, id, dir)) {
    const refusal = `refusing to use ${dir}: it was not created in the temp parent ${parent} beforeAll verified`;
    try {
      // Just created and so still empty: a non-recursive removal suffices, and it can delete no contents.
      fs.rmdirSync(dir);
    } catch (err: unknown) {
      const code = err instanceof Error && "code" in err ? err.code : undefined;
      if (code !== "ENOENT") {
        throw new Error(`${refusal}, and removing it failed`, { cause: err });
      }
    }
    throw new Error(refusal);
  }
  const acquired = fs.lstatSync(dir, { bigint: true });
  let disposed = false;
  const fx: Fixture = {
    dir,
    file: path.join(dir, "todos.json"),
    dispose: () => {
      if (disposed) {
        return;
      }
      disposed = true;
      // Only this fixture's own entry is dropped, never a newer one under the same task, and before the removal, so
      // no lookup can return a directory that is already gone.
      if (fixtures.get(task) === fx) {
        fixtures.delete(task);
      }
      let current: fs.BigIntStats;
      try {
        current = fs.lstatSync(dir, { bigint: true });
      } catch (err: unknown) {
        const code = err instanceof Error && "code" in err ? err.code : undefined;
        if (code === "ENOENT") {
          return;
        }
        throw err;
      }
      const same = current.isDirectory() && !current.isSymbolicLink() && current.uid === acquired.uid;
      if (!same || current.dev !== acquired.dev || current.ino !== acquired.ino) {
        throw new Error(`refusing to remove ${dir}: it is no longer the directory this test allocated`);
      }
      if (!inVerifiedParent(parent, id)) {
        throw new Error(
          `refusing to remove ${dir}: the temp parent ${parent} is no longer the directory this test allocated it in`,
        );
      }
      // Node has no descriptor-relative mkdirat or unlinkat, so allocation and this removal go by path, each a step
      // after its identity checks, and in that step another principal able to rename entries in the temp parent or an
      // ancestor can still swap one. Only an ancestry that bars this, by its permissions or the sticky bit, closes the
      // window; such a parent is not required, so the suite still runs in a shared temp directory lacking both.
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  fixtures.set(task, fx);
}

/** Returns the fixture `beforeEach` acquired for `task`, and throws when that test acquired none. */
function fixture(task: TaskContext["task"]): Fixture {
  const own = fixtures.get(task);
  if (own === undefined) {
    throw new Error(`test "${task.name}" acquired no fixture`);
  }
  return own;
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

/** Returns what `fn` throws, so tests can assert exact messages and error properties rather than substrings. */
function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err: unknown) {
    return err;
  }
  throw new Error("expected the call to throw");
}

function writeRaw(file: string, text: string): void {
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
 * Creates the symlink `at` pointing to `target`. When that fails with `EPERM`, `ENOTSUP` or `ENOSYS`, on any OS, as on
 * Windows without the symlink privilege or Developer Mode, it removes the calling test's fixture and then skips the
 * test, because Vitest runs no `afterEach` for a test that skips itself. Any other error is rethrown, so a broken
 * fixture still fails.
 */
function symlinkOrSkip(ctx: TaskContext, target: string | Buffer, at: string | Buffer, type?: fs.symlink.Type): void {
  try {
    fs.symlinkSync(target, at, type);
  } catch (err: unknown) {
    const code = err instanceof Error && "code" in err ? err.code : undefined;
    if (code === "EPERM" || code === "ENOTSUP" || code === "ENOSYS") {
      fixtures.get(ctx.task)?.dispose();
      ctx.skip();
    }
    throw err;
  }
}

describe("resolveStorePath", () => {
  it("uses an absolute TODO_FILE", ({ task }) => {
    const { dir } = fixture(task);
    const cwd = path.join(dir, "elsewhere");
    expect(resolveStorePath({ TODO_FILE: path.join(dir, "abs.json") }, cwd)).toBe(path.resolve(dir, "abs.json"));
  });

  it("resolves a relative TODO_FILE against cwd", ({ task }) => {
    const { dir } = fixture(task);
    expect(resolveStorePath({ TODO_FILE: path.join("data", "tasks.json") }, dir)).toBe(
      path.resolve(dir, "data", "tasks.json"),
    );
  });

  it("defaults to todos.json in cwd when TODO_FILE is unset or empty", ({ task }) => {
    const { dir } = fixture(task);
    for (const env of [{}, { TODO_FILE: undefined }, { TODO_FILE: "" }]) {
      expect(resolveStorePath(env, dir)).toBe(path.join(dir, "todos.json"));
    }
  });

  it.for<[value: unknown]>([
    [1],
    [true],
    [{}],
    [["x.json"]],
  ])("defaults to todos.json in cwd when TODO_FILE is the non-string %j", ([value], { task }) => {
    const { dir } = fixture(task);
    const env = { TODO_FILE: value } as unknown as Record<string, string>;
    expect(resolveStorePath(env, dir)).toBe(path.join(dir, "todos.json"));
  });

  it("reads TODO_FILE once", ({ task }) => {
    const { dir } = fixture(task);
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
  it("loads a missing file in an existing directory as an empty list", ({ task }) => {
    const { dir, file } = fixture(task);
    expect(load(file)).toEqual({ nextId: 1, tasks: [] });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("throws ENOENT for a file in a missing directory", ({ task }) => {
    const { dir } = fixture(task);
    const error = thrown(() => load(path.join(dir, "missing", "todos.json")));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ code: "ENOENT" });
    expect(fs.existsSync(path.join(dir, "missing"))).toBe(false);
  });

  it("throws Node's EISDIR error for a directory at the store path", ({ task }) => {
    const { dir } = fixture(task);
    const target = path.join(dir, "dir.json");
    fs.mkdirSync(target);
    const error = thrown(() => load(target));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ code: "EISDIR" });
    expect(error instanceof Error && error.message.startsWith("EISDIR: ")).toBe(true);
    expect(fs.readdirSync(target)).toEqual([]);
  });

  // POSIX only: Windows keeps no FIFOs in the file namespace. Nothing can interrupt a synchronous load, so a separate
  // process opens the FIFO for writing at a deadline, which ends a blocked open or read and lets the test fail.
  it.skipIf(process.platform === "win32").for<[label: string, linked: boolean]>([
    ["at the store path", false],
    ["behind a symlink at the store path", true],
  ])("refuses a FIFO %s without waiting for a writer", { timeout: 15_000 }, async ([, linked], ctx) => {
    const { dir, file } = fixture(ctx.task);
    const fifo = linked ? path.join(dir, "fifo") : file;
    try {
      execFileSync("mkfifo", [fifo], { timeout: 10_000 });
    } catch (err: unknown) {
      // No mkfifo program to make the fixture with: dispose of it first, as Vitest runs no afterEach for a skip.
      if (err instanceof Error && "code" in err && err.code === "ENOENT") {
        fixture(ctx.task).dispose();
        ctx.skip();
      }
      throw err;
    }
    if (linked) {
      symlinkOrSkip(ctx, "fifo", file);
    }
    const deadline = 5_000;
    // Opening without O_CREAT, so it never makes a file where the FIFO was.
    const unblock = `setTimeout(() => fs.closeSync(fs.openSync(process.argv[1], fs.constants.O_WRONLY)), ${deadline})`;
    const unblocker = spawn(process.execPath, ["-e", unblock, fifo], { stdio: "ignore" });
    await once(unblocker, "spawn");
    const exited: Promise<unknown[]> = once(unblocker, "exit");
    const started = performance.now();
    let error: unknown;
    try {
      error = thrown(() => load(file));
    } finally {
      unblocker.kill("SIGKILL");
    }
    const elapsed = performance.now() - started;
    // Still running when killed, so the unblocker was armed for the whole load.
    expect(await exited).toEqual([null, "SIGKILL"]);
    expect(elapsed).toBeLessThan(deadline / 2);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: `cannot read ${path.resolve(file)}: not a regular file` });
    expect(fs.lstatSync(fifo).isFIFO()).toBe(true);
    expect(fs.readdirSync(dir).sort()).toEqual(linked ? ["fifo", "todos.json"] : ["todos.json"]);
  });

  it.skipIf(process.platform === "win32")("refuses a character device such as /dev/null", () => {
    const error = thrown(() => load("/dev/null"));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: `cannot read ${path.resolve("/dev/null")}: not a regular file` });
  });

  it("loads a valid file larger than 16 MiB and leaves its bytes unchanged", ({ task }) => {
    const { file } = fixture(task);
    // One byte over 16 MiB: the store sets no size limit, so a valid file of any size loads.
    const overSixteenMiB = 16 * 1024 * 1024 + 1;
    const stored = { id: 1, title: "Buy milk", done: false, createdAt: "2026-01-01T00:00:00.000Z" };
    const bytes = paddedText(fileText(2, [stored]), overSixteenMiB);
    fs.writeFileSync(file, bytes);
    expect(load(file)).toEqual({ nextId: 2, tasks: [stored] });
    expect(fs.readFileSync(file).equals(bytes)).toBe(true);
  });

  // The parser's wording is V8-specific, so only the prefix and a non-empty reason are asserted.
  it.for(["{not json", ""])("reports invalid JSON with the parser message: %j", (text, { task }) => {
    const { file } = fixture(task);
    writeRaw(file, text);
    const error = thrown(() => load(file));
    const prefix = `cannot read ${path.resolve(file)}: `;
    expect(error).toBeInstanceOf(Error);
    const message = error instanceof Error ? error.message : "";
    expect(message.startsWith(prefix)).toBe(true);
    expect(message.slice(prefix.length)).not.toBe("");
  });

  it.for<[label: string, text: string, reason: string]>([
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
  ])("reports a wrong shape: %s", ([, text, reason], { task }) => {
    const { file } = fixture(task);
    writeRaw(file, text);
    const error = thrown(() => load(file));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: `cannot read ${path.resolve(file)}: ${reason}` });
  });

  it.for(["2026-12-16T21:31:00.000Z", "+012026-01-01T00:00:00.000Z", "-000001-01-01T00:00:00.000Z"])(
    "accepts canonical createdAt values: %s",
    (createdAt, { task }) => {
      const { file } = fixture(task);
      writeRaw(file, fileText(2, [taskJson({ createdAt })]));
      expect(load(file).tasks[0]?.createdAt).toBe(createdAt);
    },
  );

  it.for([
    "yesterday",
    "2026-12-16T21:31:00Z",
    "2026-12-16T21:31:00.000+01:00",
    "2026-02-30T00:00:00.000Z",
    // Matches the timestamp pattern but parses to an invalid date, on which toISOString() would throw RangeError.
    "2026-13-01T00:00:00.000Z",
    "-000000-01-01T00:00:00.000Z",
  ])("rejects non-canonical createdAt values: %s", (createdAt, { task }) => {
    const { file } = fixture(task);
    writeRaw(file, fileText(2, [taskJson({ createdAt })]));
    const error = thrown(() => load(file));
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(RangeError);
    expect(error).toMatchObject({ message: `cannot read ${path.resolve(file)}: invalid task at index 0` });
  });

  it("keeps the stored task order and accepts empty and whitespace-only titles", ({ task }) => {
    const { file } = fixture(task);
    const stored: TodoData = {
      nextId: 4,
      tasks: [
        { id: 3, title: "", done: false, createdAt: "2026-01-03T00:00:00.000Z" },
        { id: 1, title: "  \t", done: true, createdAt: "2026-01-01T00:00:00.000Z" },
        { id: 2, title: "Call Sam", done: false, createdAt: "2026-01-02T00:00:00.000Z" },
      ],
    };
    writeRaw(file, JSON.stringify(stored));
    expect(load(file)).toStrictEqual(stored);
  });

  it("drops unknown properties", ({ task }) => {
    const { file } = fixture(task);
    writeRaw(file, JSON.stringify({ nextId: 2, extra: true, tasks: [taskJson({ tag: "home" })] }));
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
  it("reports malformed UTF-8 and leaves the file's bytes unchanged", ({ task }) => {
    const { file } = fixture(task);
    const [before = "", after = ""] = fileText(2, [taskJson({ title: "|" })]).split("|");
    const bytes = Buffer.concat([Buffer.from(before), Buffer.from([0xff, 0xfe]), Buffer.from(after)]);
    const lossy: unknown = JSON.parse(bytes.toString("utf8"));
    expect(lossy).toMatchObject({ tasks: [{ title: "\uFFFD\uFFFD" }] });
    fs.writeFileSync(file, bytes);
    const error = thrown(() => load(file));
    const prefix = `cannot read ${path.resolve(file)}: `;
    expect(error).toBeInstanceOf(Error);
    const message = error instanceof Error ? error.message : "";
    expect(message.startsWith(prefix)).toBe(true);
    expect(message.slice(prefix.length)).not.toBe("");
    expect(fs.readFileSync(file).equals(bytes)).toBe(true);
  });

  it("accepts a title holding an encoded U+FFFD", ({ task }) => {
    const { file } = fixture(task);
    writeRaw(file, fileText(2, [taskJson({ title: "a\uFFFDb" })]));
    expect(fs.readFileSync(file).includes(Buffer.from([0xef, 0xbf, 0xbd]))).toBe(true);
    expect(load(file).tasks[0]?.title).toBe("a\uFFFDb");
  });

  // The decoder keeps a leading BOM, which JSON.parse rejects. V8's parser message is computed, not pinned.
  it("reports valid JSON after a UTF-8 BOM with the parser message and leaves the file's bytes unchanged", (ctx) => {
    const { file } = fixture(ctx.task);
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

// Sequential whatever the configured order, for the reason "save failures" gives: its tests patch shared fs exports.
describe.sequential("load failures", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.for<[label: string, readFails: boolean]>([
    ["a close failure after a complete read is reported", false],
    ["a read failure is reported over the close failure after it", true],
  ])("%s, and the descriptor is released once", ([, readFails], { task }) => {
    const { file } = fixture(task);
    const before = Buffer.from(fileText(2, [taskJson()]));
    fs.writeFileSync(file, before);
    const coded = (syscall: string): Error =>
      Object.assign(new Error(`EIO: i/o error, ${syscall}`), { code: "EIO", syscall });
    const readFailure = coded("read");
    const closeFailure = coded("close");
    const realClose = fs.closeSync;
    const open = vi.spyOn(fs, "openSync");
    const read = vi.spyOn(fs, "readSync");
    const close = vi.spyOn(fs, "closeSync");
    if (readFails) {
      read.mockImplementationOnce(() => {
        throw readFailure;
      });
    }
    // Models a close error reported after the descriptor was released: it closes the descriptor first, so the test
    // leaks none.
    close.mockImplementationOnce((fd) => {
      realClose(fd);
      throw closeFailure;
    });
    expect(thrown(() => load(file))).toBe(readFails ? readFailure : closeFailure);
    const opened = open.mock.results[0];
    expect(opened?.type).toBe("return");
    expect(close.mock.calls).toEqual([[opened?.value]]);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });
});

describe("save and load", () => {
  it("round-trips data through a temporary directory", ({ task }) => {
    const { file } = fixture(task);
    save(file, sampleData);
    expect(load(file)).toEqual(sampleData);
  });

  it("leaves no temporary file after a successful save", ({ task }) => {
    const { dir, file } = fixture(task);
    save(file, sampleData);
    expect(fs.readdirSync(dir)).toEqual(["todos.json"]);
  });

  it("replaces an existing file with two-space indentation and a trailing newline", ({ task }) => {
    const { dir, file } = fixture(task);
    writeRaw(file, fileText(1, []));
    save(file, sampleData);
    expect(fs.readFileSync(file, "utf8")).toBe(sampleText);
    expect(fs.readdirSync(dir)).toEqual(["todos.json"]);
  });

  // Windows has no POSIX mode bits, so there is nothing to assert there.
  it.skipIf(process.platform === "win32")("creates the saved file with owner-only permissions", ({ task }) => {
    const { file } = fixture(task);
    save(file, sampleData);
    expect(fs.statSync(file).mode & 0o077).toBe(0);
  });

  /** Links `<dir>/link/todos.json` to `../real/real.json`, which holds an empty list, so the two parents differ. */
  function linkedStore(ctx: TaskContext): { link: string; real: string; before: Buffer } {
    const { dir } = fixture(ctx.task);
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
    save(link, sampleData, () => "0123456789ab");
    expect(fs.lstatSync(link).isFile()).toBe(true);
    expect(fs.readFileSync(link, "utf8")).toBe(sampleText);
    expect(fs.readdirSync(path.dirname(link))).toEqual(["todos.json"]);
    expect(fs.readFileSync(real).equals(before)).toBe(true);
    expect(fs.readFileSync(sentinel, "utf8")).toBe("keep");
    expect(fs.readdirSync(path.dirname(real)).sort()).toEqual([".todo-0123456789ab.tmp", "real.json"]);
  });

  it("stages beside a symlinked store path, not beside the linked file", (ctx) => {
    const { link, real, before } = linkedStore(ctx);
    const sentinel = path.join(path.dirname(link), ".todo-0123456789ab.tmp");
    fs.writeFileSync(sentinel, "keep");
    const error = thrown(() => save(link, sampleData, () => "0123456789ab"));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ code: "EEXIST" });
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(link)).toBe(path.join("..", "real", "real.json"));
    expect(fs.readFileSync(real).equals(before)).toBe(true);
    expect(fs.readFileSync(sentinel, "utf8")).toBe("keep");
    expect(fs.readdirSync(path.dirname(link)).sort()).toEqual([".todo-0123456789ab.tmp", "todos.json"]);
    expect(fs.readdirSync(path.dirname(real))).toEqual(["real.json"]);
  });

  it("round-trips the largest safe ids", ({ task }) => {
    const { file } = fixture(task);
    const expected: TodoData = {
      nextId: 9007199254740991,
      tasks: [{ id: 9007199254740990, title: "Last", done: false, createdAt: "2026-01-01T00:00:00.000Z" }],
    };
    // A frozen copy is saved, so the expectation is a separate object that save never receives.
    save(file, frozen(structuredClone(expected)));
    expect(load(file)).toEqual(expected);
  });

  it("saves data larger than 16 MiB and loads it back", ({ task }) => {
    const { file } = fixture(task);
    // One byte over 16 MiB: the store sets no size limit, so data of any size saves.
    const overSixteenMiB = 16 * 1024 * 1024 + 1;
    const data = dataOfSize(overSixteenMiB);
    save(file, data);
    expect(fs.statSync(file).size).toBe(overSixteenMiB);
    expect(load(file)).toEqual(data);
  });

  it("writes keys as nextId, tasks and id, title, done, createdAt whatever order the caller built", ({ task }) => {
    const { file } = fixture(task);
    const reordered: TodoData = {
      tasks: sampleData.tasks.map(({ id, title, done, createdAt }) => ({ createdAt, done, title, id })),
      nextId: sampleData.nextId,
    };
    expect(JSON.stringify(reordered)).not.toBe(JSON.stringify(sampleData));
    save(file, reordered);
    expect(fs.readFileSync(file, "utf8")).toBe(sampleText);
  });
});

// Sequential whatever the configured order, because its tests patch the same fs exports and restore every mock after
// each test, so an overlapping test could record, or restore, another's fault injection.
describe.sequential("save failures", () => {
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

  function descriptor(spies: ReturnType<typeof spyOnSave>): number {
    const result = spies.open.mock.results[0];
    if (result?.type !== "return") {
      throw new Error("openSync returned no descriptor");
    }
    return result.value;
  }

  it("failed save removes its temporary file", ({ task }) => {
    const { dir } = fixture(task);
    const target = path.join(dir, "target");
    const inner = path.join(target, "inner.txt");
    fs.mkdirSync(target);
    fs.writeFileSync(inner, "inner");
    const error = thrown(() => save(target, sampleData));
    expect(error).toBeInstanceOf(Error);
    // The code differs per OS (EISDIR, EPERM), but the syscall proves the failure came after acquisition.
    expect(error).toMatchObject({ syscall: "rename" });
    expect(fs.readdirSync(dir).filter((n) => tempNamePattern.test(n))).toEqual([]);
    expect(fs.statSync(target).isDirectory()).toBe(true);
    expect(fs.readFileSync(inner, "utf8")).toBe("inner");
  });

  it("writes, syncs and closes the temporary file before renaming it over the target", ({ task }) => {
    const { dir, file } = fixture(task);
    writeRaw(file, fileText(1, []));
    const tmp = path.join(dir, ".todo-0123456789ab.tmp");
    const spies = spyOnSave();
    save(file, sampleData, () => "0123456789ab");
    expect(spies.open.mock.calls).toEqual([[tmp, "wx", 0o600]]);
    const fd = descriptor(spies);
    expect(spies.write.mock.calls).toEqual([[fd, sampleText]]);
    expect(spies.sync.mock.calls).toEqual([[fd]]);
    expect(spies.close.mock.calls).toEqual([[fd]]);
    expect(spies.rename.mock.calls).toEqual([[tmp, file]]);
    expect(spies.unlink).not.toHaveBeenCalled();
    const steps = [spies.open, spies.write, spies.sync, spies.close, spies.rename];
    const order = steps.flatMap((spy) => spy.mock.invocationCallOrder);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(fs.readFileSync(file, "utf8")).toBe(sampleText);
    expect(fs.readdirSync(dir)).toEqual(["todos.json"]);
  });

  it.for(["write", "sync", "close"] as const)(
    "a failed %s keeps the old file, releases the descriptor once and removes the temporary file",
    (step, { task }) => {
      const { dir, file } = fixture(task);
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
        // Models a close error reported after the descriptor was released: it closes the descriptor first, so the
        // test leaks none.
        spies.close.mockImplementationOnce((fd) => {
          realClose(fd);
          throw primary;
        });
      }
      expect(thrown(() => save(file, sampleData, () => "0123456789ab"))).toBe(primary);
      expect(fs.readFileSync(file).equals(before)).toBe(true);
      expect(fs.readdirSync(dir)).toEqual(["todos.json"]);
      expect(spies.close.mock.calls).toEqual([[descriptor(spies)]]);
      expect(spies.unlink.mock.calls).toEqual([[path.join(dir, ".todo-0123456789ab.tmp")]]);
      expect(spies.sync).toHaveBeenCalledTimes(step === "write" ? 0 : 1);
      expect(spies.rename).not.toHaveBeenCalled();
    },
  );

  it("cleanup errors never mask the original error", ({ task }) => {
    const { dir, file } = fixture(task);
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
    expect(thrown(() => save(file, sampleData, () => "0123456789ab"))).toBe(primary);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(spies.close.mock.calls).toEqual([[descriptor(spies)]]);
    expect(spies.unlink.mock.calls).toEqual([[tmp]]);
    expect(spies.rename).not.toHaveBeenCalled();
    // The removal failed, so the temporary file remains, as best-effort cleanup allows; afterEach removes it.
    expect(fs.readdirSync(dir).sort()).toEqual([".todo-0123456789ab.tmp", "todos.json"]);
  });

  it("an existing temporary candidate is never removed", ({ task }) => {
    const { dir, file } = fixture(task);
    const candidate = path.join(dir, ".todo-0123456789ab.tmp");
    fs.writeFileSync(candidate, "keep");
    const error = thrown(() => save(file, sampleData, () => "0123456789ab"));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ code: "EEXIST" });
    expect(fs.readFileSync(candidate, "utf8")).toBe("keep");
    expect(fs.existsSync(file)).toBe(false);
  });

  it("a candidate that names the target is refused", ({ task }) => {
    const { dir } = fixture(task);
    // The third differs only in trailing dots and spaces, which the Check removes from the target's name.
    for (const name of [".todo-0123456789ab.tmp", ".TODO-0123456789AB.TMP", ".todo-0123456789ab.tmp. ."]) {
      const target = path.join(dir, name);
      const error = thrown(() => save(target, sampleData, () => "0123456789ab"));
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ message: `temporary file name collides with ${path.resolve(target)}` });
      expect(fs.readdirSync(dir)).toEqual([]);
    }
  });

  // Case-insensitive HFS Plus ignores these code points when it compares file names (Apple TN1150).
  it.for<[code: string, ignorable: string]>(
    [0x200c, 0x200d, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x206a, 0x206b, 0x206c, 0x206d, 0x206e,
      0x206f, 0xfeff].map((c) => [c.toString(16).toUpperCase(), String.fromCodePoint(c)]),
  )("a candidate spelled with the HFS Plus ignorable U+%s is refused", ([, ch], { task }) => {
    const { dir } = fixture(task);
    const target = path.join(dir, `.todo-${ch}0123456789ab${ch}.tmp`);
    const error = thrown(() => save(target, sampleData, () => "0123456789ab"));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: `temporary file name collides with ${path.resolve(target)}` });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  // The link's bytes are decoded as UTF-8 before the comparison, so the ignorable is seen, not three Latin-1 bytes.
  it("a dangling link to the candidate spelled with an HFS Plus ignorable is refused", (ctx) => {
    const { dir, file } = fixture(ctx.task);
    const spelled = ".todo-0123456789ab\u200C.tmp";
    symlinkOrSkip(ctx, spelled, file, "file");
    const error = thrown(() => save(file, sampleData, () => "0123456789ab"));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: `temporary file name collides with ${path.resolve(file)}` });
    expect(fs.readlinkSync(file)).toBe(spelled);
    expect(fs.readdirSync(dir)).toEqual(["todos.json"]);
  });

  // Models a Linux bind mount: another directory path reports the staging directory's device and inode.
  it("a dangling link to the candidate through an alias of the staging directory is refused", (ctx) => {
    const { dir, file } = fixture(ctx.task);
    const alias = path.join(dir, "alias");
    const link = path.join(alias, ".todo-0123456789ab.tmp");
    fs.mkdirSync(alias);
    symlinkOrSkip(ctx, link, file, "file");
    const realStat = fs.statSync;
    const stat = vi.spyOn(fs, "statSync");
    stat.mockImplementation(((p: fs.PathLike, options?: fs.StatSyncOptions) =>
      realStat(String(p) === alias ? dir : p, options)) as typeof fs.statSync);
    const error = thrown(() => save(file, sampleData, () => "0123456789ab"));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: `temporary file name collides with ${path.resolve(file)}` });
    expect(stat.mock.calls.some(([p]) => String(p) === alias)).toBe(true);
    expect(fs.readlinkSync(file)).toBe(link);
    expect(fs.readdirSync(dir).sort()).toEqual(["alias", "todos.json"]);
    expect(fs.readdirSync(alias)).toEqual([]);
  });

  // A directory that cannot be stat'ed may be an alias of the staging directory, so a link ending in one is refused.
  it.for<[label: string, links: string[], end: string]>([
    ["a direct link", ["todos.json"], ".todo-0123456789ab.tmp"],
    ["a two-link chain", ["todos.json", "hop.json"], ".todo-0123456789ab.tmp"],
    ["a link into a missing directory", ["todos.json"], path.join("missing-dir", ".todo-0123456789ab.tmp")],
  ])("a dangling link ending at the candidate is refused: %s", ([, links, end], ctx) => {
    const { dir, file } = fixture(ctx.task);
    links.forEach((name, i) => symlinkOrSkip(ctx, links[i + 1] ?? end, path.join(dir, name), "file"));
    const error = thrown(() => save(file, sampleData, () => "0123456789ab"));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: `temporary file name collides with ${path.resolve(file)}` });
    expect(fs.readlinkSync(file)).toBe(links[1] ?? end);
    expect(fs.readdirSync(dir).sort()).toEqual([...links].sort());
  });

  // The Check compares the name `file` gives, so a live link named like the candidate is refused, not left to EEXIST.
  it("a live link named like the candidate is refused", (ctx) => {
    const { dir } = fixture(ctx.task);
    const real = path.join(dir, "real.json");
    const link = path.join(dir, ".todo-0123456789ab.tmp");
    fs.writeFileSync(real, fileText(1, []));
    const before = fs.readFileSync(real);
    symlinkOrSkip(ctx, "real.json", link);
    const error = thrown(() => save(link, sampleData, () => "0123456789ab"));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: `temporary file name collides with ${path.resolve(link)}` });
    expect(fs.readlinkSync(link)).toBe("real.json");
    expect(fs.readFileSync(real).equals(before)).toBe(true);
    expect(fs.readdirSync(dir).sort()).toEqual([".todo-0123456789ab.tmp", "real.json"]);
  });

  // Linux-gated: the fixture needs a filesystem that stores opaque-byte (non-UTF-8) names. Read lossily, the hop's
  // name would miss the candidate.
  it.skipIf(process.platform !== "linux")("a dangling chain through a non-UTF-8 link name is refused", (ctx) => {
    const { dir, file } = fixture(ctx.task);
    const hop = Buffer.from([0x62, 0xff, 0x2e, 0x6a]);
    const hopPath = Buffer.concat([Buffer.from(dir + path.sep), hop]);
    symlinkOrSkip(ctx, hop, file, "file");
    symlinkOrSkip(ctx, ".todo-0123456789ab.tmp", hopPath, "file");
    const error = thrown(() => save(file, sampleData, () => "0123456789ab"));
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
    (ctx) => {
      const { dir, file } = fixture(ctx.task);
      const raw = Buffer.from([0x62, 0xff, 0x2e, 0x6a]);
      const rawPath = Buffer.concat([Buffer.from(dir + path.sep), raw]);
      const decoy = path.join(dir, "b\uFFFD.j");
      fs.writeFileSync(rawPath, fileText(1, []));
      fs.writeFileSync(decoy, "decoy");
      symlinkOrSkip(ctx, raw, file, "file");
      expect(load(file)).toEqual({ nextId: 1, tasks: [] });
      save(file, sampleData);
      expect(fs.lstatSync(file).isFile()).toBe(true);
      expect(fs.readFileSync(file, "utf8")).toBe(sampleText);
      expect(fs.readFileSync(rawPath, "utf8")).toBe(fileText(1, []));
      expect(fs.readFileSync(decoy, "utf8")).toBe("decoy");
      const names = fs.readdirSync(dir, { encoding: "buffer" }).map((n) => n.toString("hex"));
      const expected = [raw, Buffer.from("b\uFFFD.j"), Buffer.from("todos.json")].map((n) => n.toString("hex"));
      expect(names.sort()).toEqual(expected.sort());
    },
  );

  // The same basename in another existing directory is not a collision; save replaces this link entry.
  it("a dangling link ending at the candidate name elsewhere is replaced", (ctx) => {
    const { dir, file } = fixture(ctx.task);
    fs.mkdirSync(path.join(dir, "sub"));
    symlinkOrSkip(ctx, path.join("sub", ".todo-0123456789ab.tmp"), file, "file");
    save(file, sampleData, () => "0123456789ab");
    expect(fs.lstatSync(file).isFile()).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe(sampleText);
    expect(fs.readdirSync(path.join(dir, "sub"))).toEqual([]);
    expect(fs.readdirSync(dir).sort()).toEqual(["sub", "todos.json"]);
  });

  // POSIX only, as Windows resolves ".." by the path text. Here `sub/..` is the parent of sub's target, not `dir`, so
  // the link ends elsewhere and is replaced; a lexically normalised link would wrongly end at the candidate.
  it.skipIf(process.platform === "win32")("a dangling link through a symlinked directory and .. is replaced", (ctx) => {
    const { dir, file } = fixture(ctx.task);
    fs.mkdirSync(path.join(dir, "elsewhere", "deep"), { recursive: true });
    symlinkOrSkip(ctx, path.join("elsewhere", "deep"), path.join(dir, "sub"), "dir");
    symlinkOrSkip(ctx, "sub/../.todo-0123456789ab.tmp", file, "file");
    save(file, sampleData, () => "0123456789ab");
    expect(fs.lstatSync(file).isFile()).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe(sampleText);
    expect(fs.readdirSync(path.join(dir, "elsewhere"))).toEqual(["deep"]);
    expect(fs.readdirSync(path.join(dir, "elsewhere", "deep"))).toEqual([]);
    expect(fs.readdirSync(dir).sort()).toEqual(["elsewhere", "sub", "todos.json"]);
  });

  // POSIX only: Windows has no mode bits. Group- or other-writable and sticky directories stage and rename normally.
  it.skipIf(process.platform === "win32").for<[label: string, mode: number]>([
    ["1777", 0o1777],
    ["775", 0o775],
    ["777", 0o777],
    ["703", 0o703],
    ["2777", 0o2777],
  ])("a staging directory of mode %s saves normally", ([, mode], { task }) => {
    const { dir } = fixture(task);
    const shared = path.join(dir, "shared");
    fs.mkdirSync(shared);
    fs.chmodSync(shared, mode);
    const target = path.join(shared, "todos.json");
    save(target, sampleData, () => "0123456789ab");
    expect(load(target)).toEqual(sampleData);
    expect(fs.readdirSync(shared)).toEqual(["todos.json"]);
  });

  // Fails closed: a staging directory whose identity cannot be read is not written, though an open there would succeed.
  it("a staging directory that cannot be stat'ed is refused with the stat error", ({ task }) => {
    const { dir } = fixture(task);
    const shared = path.join(dir, "shared");
    fs.mkdirSync(shared);
    const denied = Object.assign(new Error(`EACCES: permission denied, stat '${shared}'`), {
      code: "EACCES",
      syscall: "stat",
    });
    const realStat = fs.statSync;
    vi.spyOn(fs, "statSync").mockImplementation(((p: fs.PathLike, options?: fs.StatSyncOptions) => {
      if (String(p) === shared) {
        throw denied;
      }
      return realStat(p, options);
    }) as typeof fs.statSync);
    expect(thrown(() => save(path.join(shared, "todos.json"), sampleData, () => "0123456789ab"))).toBe(denied);
    expect(fs.readdirSync(shared)).toEqual([]);
  });

  it.for<[id: unknown]>([["/../../escape"], ["sub/x"], ["a\\b"], ["a:b"], [""], [".."], [undefined]])(
    "an unsafe suffix is refused before anything is created: %j",
    ([id], { task }) => {
      const { dir } = fixture(task);
      const nested = path.join(dir, "sub", "todos.json");
      fs.mkdirSync(path.dirname(nested));
      const error = thrown(() => save(nested, sampleData, () => id as string));
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ message: `invalid temporary file suffix ${String(id)}` });
      expect(fs.readdirSync(dir)).toEqual(["sub"]);
      expect(fs.readdirSync(path.dirname(nested))).toEqual([]);
    },
  );

  // For an absent target: the candidate's unnamed data-stream spelling, and representative 8.3 short names Windows
  // could give it, in the six-character-prefix form (~1 to ~4) and the hashed form whose prefix shrinks as ~N grows.
  it.skipIf(process.platform !== "win32").for([
    ".todo-0123456789ab.tmp::$DATA",
    "TODO-0~1.TMP",
    "TODO-0~4.TMP",
    "TO1234~1.TMP",
    "TOAB12~5.TMP",
    "TOAB1~10.TMP",
  ])("a Windows alias of the candidate is refused: %s", (name, { task }) => {
    const { dir } = fixture(task);
    const target = path.join(dir, name);
    const error = thrown(() => save(target, sampleData, () => "0123456789ab"));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: `temporary file name collides with ${path.resolve(target)}` });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  // Each differs from every possible short name of the candidate in its prefix, tail or stem length.
  it.skipIf(process.platform !== "win32").for(["TODO-A~1.TMP", "TODO-0~5.TMP", "TODO-A~1234.TMP", "TOABCDEF~1.TMP"])(
    "an absent short-name-like name that cannot alias the candidate is written on the first save: %s",
    (name, { task }) => {
      const { dir } = fixture(task);
      const target = path.join(dir, name);
      save(target, sampleData, () => "0123456789ab");
      expect(load(target)).toEqual(sampleData);
      expect(fs.readdirSync(dir)).toEqual([name]);
    },
  );

  // A name already taken is never assigned as a new file's short name, so an existing target is distinct and replaced.
  it.skipIf(process.platform !== "win32").for(["TODO-0~1.TMP", "TOAB12~5.TMP"])(
    "an existing file with a Windows short-name spelling of the candidate is replaced: %s",
    (name, { task }) => {
      const { dir } = fixture(task);
      const target = path.join(dir, name);
      fs.writeFileSync(target, fileText(1, []));
      save(target, sampleData, () => "0123456789ab");
      expect(load(target)).toEqual(sampleData);
      expect(fs.readdirSync(dir)).toEqual([name]);
    },
  );

  it.skipIf(process.platform === "win32").for([".todo-0123456789ab.tmp::$DATA", "TODO-0~1.TMP"])(
    "a Windows alias name is an ordinary file name elsewhere: %s",
    (name, { task }) => {
      const { dir } = fixture(task);
      const target = path.join(dir, name);
      save(target, sampleData, () => "0123456789ab");
      expect(load(target)).toEqual(sampleData);
      expect(fs.readdirSync(dir)).toEqual([name]);
    },
  );

  // Outside the candidate's 8.3 family, so it is a distinct file on every OS.
  it("an existing file with an 8.3-style name is replaced", ({ task }) => {
    const { dir } = fixture(task);
    const target = path.join(dir, "report~1.tmp");
    fs.writeFileSync(target, fileText(1, []));
    save(target, sampleData, () => "0123456789ab");
    expect(load(target)).toEqual(sampleData);
    expect(fs.readdirSync(dir)).toEqual(["report~1.tmp"]);
  });
});

// Inputs differ from their expected results, so returning the input unchanged fails. The alias is a junction, which
// Windows creates without the symlink privilege; other systems ignore the type and create a symlink.
describe("canonicalPath", () => {
  it("resolves an alias to its real path", (ctx) => {
    const { dir } = fixture(ctx.task);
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

  it("falls back to path.resolve for a missing path", ({ task }) => {
    const { dir } = fixture(task);
    const input = [dir, "missing", "..", ".", "missing.js"].join(path.sep);
    expect(input).not.toBe(path.join(dir, "missing.js"));
    expect(path.resolve(input)).toBe(path.join(dir, "missing.js"));
    expect(canonicalPath(input)).toBe(path.resolve(input));
  });
});
