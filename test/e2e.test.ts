import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const checkout = fs.realpathSync.native(fileURLToPath(new URL("..", import.meta.url)));
const testTimeoutMs = 30_000;
const stepTimeoutMs = 10_000;

/** The device and inode of `s`, which name one directory whatever path reaches it. */
const identity = (s: fs.BigIntStats): string => `${s.dev}:${s.ino}`;

interface CheckoutDirectory {
  readonly dir: string;
  readonly id: string;
  readonly entries: readonly fs.Dirent[];
}

/**
 * Yields `dir` (by default the checkout root) and every directory below it, `.git`, `node_modules` and
 * `dist` included, each before its children. Skips a descendant that vanishes during the walk. Throws a
 * one-line refusal naming the temporary directory `base` when a directory cannot be read for lack of
 * permission, and rethrows any other error.
 */
function* checkoutDirectories(base: string, dir = checkout): Generator<CheckoutDirectory, void, undefined> {
  let id: string;
  let entries: fs.Dirent[];
  try {
    id = identity(fs.lstatSync(dir, { bigint: true }));
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    const code = e instanceof Error && "code" in e ? e.code : undefined;
    // A build elsewhere can delete or replace a directory mid-walk. Its path then names no directory to
    // list, so the walk skips it rather than failing.
    if (dir !== checkout && (code === "ENOENT" || code === "ENOTDIR")) return;
    // Containment cannot be proven for a subtree the test user cannot read, so the check fails closed.
    if (code === "EACCES" || code === "EPERM") {
      throw new Error(
        `cannot confirm temporary directory ${base} is outside the checkout ${checkout}: ` +
          `cannot read ${dir} (${code})`,
      );
    }
    throw e;
  }
  yield { dir, id, entries };
  // Descends only into entries the listing reports as directories, which skips any it reports as a symlink.
  for (const entry of entries) {
    if (entry.isDirectory()) yield* checkoutDirectories(base, path.join(dir, entry.name));
  }
}

/**
 * A Linux mount: its id, its filesystem as `major:minor`, the filesystem directory it exposes, where, its
 * filesystem type, and its super options, such as `upperdir=/path` for an overlay.
 */
interface Mount {
  readonly id: string;
  readonly device: string;
  readonly root: string;
  readonly mountPoint: string;
  readonly type: string;
  readonly options: readonly string[];
}

/** The mount serving a directory, and the directory's path within that mount's filesystem. */
interface Place {
  readonly mount: Mount;
  readonly inner: string;
}

/** True when `inner` equals `ancestor` or lies beneath it on a path-segment boundary; `/` contains all. */
function beneath(inner: string, ancestor: string): boolean {
  return ancestor === "/" || inner === ancestor || inner.startsWith(`${ancestor}/`);
}

/**
 * Returns the text of the procfs file `file`, or undefined when procfs does not serve it to this process, as
 * where procfs is not mounted or the file is masked. Any other read error propagates.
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
 * Returns every mount `/proc/self/mountinfo` lists, covered mounts included, with the kernel's octal `\NNN`
 * escapes (`\040` for a space, `\054` for a comma) decoded in its paths, its type and each super option.
 * Returns undefined when procfs does not serve that file or it lists no mount, as when it is masked with an
 * empty file. Throws on a line it cannot parse, naming only its line number, since mount roots and super
 * options can name directories outside this mount namespace.
 */
function linuxMounts(): Mount[] | undefined {
  const text = procText("/proc/self/mountinfo");
  if (text === undefined) return undefined;
  const decode = (field: string): string =>
    field.replace(/\\([0-7]{3})/g, (_escape: string, code: string) => String.fromCharCode(parseInt(code, 8)));
  const mounts: Mount[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    if (line === "") continue;
    // Fields: mount id, parent id, major:minor, root, mount point, mount options, optional fields, a lone
    // "-", then type, source and super options. The kernel escapes a comma inside an option's value, so the
    // super options are split on commas before they are decoded.
    const fields = line.split(" ");
    const separator = fields.indexOf("-", 6);
    const [id, , device, root, mountPoint] = fields;
    const type = fields[separator + 1];
    const options = fields[separator + 3];
    if (
      separator === -1 ||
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

/**
 * Linux's `O_PATH` open flag, which node:fs does not export. 0o10000000 is the asm-generic value, which every
 * architecture Node supports on Linux uses. A descriptor opened with it only identifies the file, so opening
 * a directory needs search permission on its path but no read permission on the directory itself.
 */
const oPath = 0o10000000;

/**
 * Returns the place of the Linux directory at the real path `real`: the mount that serves the opened
 * directory, read from the kernel rather than inferred from the path text, and the directory's path within
 * that mount's filesystem. Needs no read permission on the directory. Returns undefined when procfs does not
 * serve the descriptor's fdinfo or it names no mount. Throws when that mount is not in `mounts` or `real`
 * lies outside its mount point, naming the directory only by `label`; an error opening `real` propagates.
 */
function placeOf(real: string, mounts: readonly Mount[], label: string): Place | undefined {
  const fd = fs.openSync(real, oPath | fs.constants.O_DIRECTORY);
  let fdinfo: string | undefined;
  try {
    fdinfo = procText(`/proc/self/fdinfo/${fd}`);
  } finally {
    fs.closeSync(fd);
  }
  const id = fdinfo === undefined ? undefined : /^mnt_id:\s*(\d+)$/m.exec(fdinfo)?.[1];
  if (id === undefined) return undefined;
  const mount = mounts.find((m) => m.id === id);
  if (mount === undefined) throw new Error(`cannot find the mount serving ${label} in /proc/self/mountinfo`);
  const relative = path.posix.relative(mount.mountPoint, real);
  if (relative === ".." || relative.startsWith("../") || path.posix.isAbsolute(relative)) {
    throw new Error(`${label} lies outside the mount point of the mount serving it`);
  }
  return { mount, inner: path.posix.join(mount.root, relative) };
}

/** The Linux statfs type of overlay, whose upper and work directories only mount records name. */
const overlayFilesystem = 0x794c7630n;

/**
 * Returns the Linux statfs type of the filesystem serving `dir`, which statfs reads without procfs. 32-bit
 * Linux reports it as a signed long that arrives sign-extended, so it is truncated to the magic's 32 bits.
 */
function filesystemType(dir: string): bigint {
  return BigInt.asUintN(32, fs.statfsSync(dir, { bigint: true }).type);
}

// Returns the real path of the directory mkdtempSync(path.join(os.tmpdir(), "todo-test-")) creates in, once
// read-only checks find that writes there do not land in the checkout; the guard itself writes nothing. A
// relative base is refused too: the child runs in <root>/work and would resolve a relative TODO_FILE there.
// Refused is a directory that:
// - is, or has an ancestor that is, a checkout directory by device and inode, as through a symlink, a
//   junction or a visible bind alias (every OS);
// - with mount records, lies within its filesystem in the checkout or under a mount inside it, covered mounts
//   included, or is an overlay whose upper or work directory lands there or cannot be followed (Linux);
// - without mount records, as where procfs is absent or masked, is on an overlay or shares a device with a
//   checkout directory the walk reaches (Linux).
// Not detected: a FUSE, network or stacking filesystem (such as eCryptfs) view writing into the checkout,
// off Linux and, through backing no mount record places, on Linux too; off Linux, an alias of a checkout
// directory hidden beneath a mount; without mount records, an alias of a hidden checkout directory
// on a device no directory the walk reaches has, as in a mount whose mount point another mount covers; an
// overlay layer naming nothing in this mount namespace, which is judged by its path text alone. An error
// reading what a check needs propagates, one examining an overlay layer by its code alone.
// A refusal names only the temporary directory as given, the checkout and directories in it. Real paths,
// mount roots, devices, mount ids and overlay layer paths, which can name directories outside this mount
// namespace, stay in the comparisons; overlay layers are described by kind.
function externalTempParent(): string {
  const base = os.tmpdir();
  // The directory a "todo-test-" prefix names: path.join collapses ".." before any symlink is followed.
  const parent = path.dirname(path.join(base, "todo-test-"));
  if (!path.isAbsolute(parent)) throw new Error(`temporary directory must be absolute: ${base}`);
  const real = fs.realpathSync.native(parent);
  const refusal = (reason: string): Error =>
    new Error(`temporary directory ${base} is inside the checkout ${checkout}: ${reason}`);
  const unconfirmed = (reason: string): Error =>
    new Error(`cannot confirm temporary directory ${base} is outside the checkout ${checkout}: ${reason}`);
  const inside = new Map<string, string>();
  // The device part of each identity, which every directory of one filesystem shares.
  const devices = new Set<string>();
  for (const { dir, id } of checkoutDirectories(base)) {
    inside.set(id, dir);
    devices.add(id.slice(0, id.indexOf(":")));
  }
  // Throws when the real path `target` or one of its ancestors is a checkout directory. `context`, which says
  // how the temporary directory reaches `target` without naming it, begins the refusal, and the matched
  // checkout directory ends it. A realpath holds no symlink or "..", so its lexical ancestors are its real
  // ancestors.
  const checkIdentity = (target: string, context: string): void => {
    for (let dir = target; ; dir = path.dirname(dir)) {
      const match = inside.get(identity(fs.statSync(dir, { bigint: true })));
      if (match !== undefined) throw refusal(`${context} the checkout directory ${match}`);
      if (path.dirname(dir) === dir) break;
    }
  };
  if (process.platform === "linux") {
    const mounts = linuxMounts();
    const checkoutPlace = mounts === undefined ? undefined : placeOf(checkout, mounts, `the checkout ${checkout}`);
    if (mounts === undefined || checkoutPlace === undefined) {
      // Without mount records the place and layer checks cannot run, and an overlay's upper and work
      // directories could lie in the checkout; the identity check below still runs.
      if (filesystemType(real) === overlayFilesystem) {
        throw unconfirmed(
          "it is on an overlay, and without readable mount records its upper and work directories " +
            "cannot be checked",
        );
      }
      // A bind alias keeps its source's device, and the walk cannot reach a checkout directory hidden
      // beneath a mount, so sharing a device with any directory it reached is refused.
      const device = String(fs.statSync(real, { bigint: true }).dev);
      if (devices.has(device)) {
        throw unconfirmed(
          "it shares a filesystem with the checkout, and without readable mount records an alias of a " +
            "checkout directory hidden beneath a mount cannot be ruled out; set TMPDIR to a directory on " +
            "another filesystem",
        );
      }
    } else {
      const places = [checkoutPlace];
      for (const mount of mounts) {
        if (beneath(mount.mountPoint, checkout)) places.push({ mount, inner: mount.root });
      }
      // The place of `dir`, which writes to the temporary directory reach through the overlay layers `via`
      // describes; `dir` is the temporary directory itself when `via` is empty.
      const placeIn = (dir: string, via: string): Place => {
        const label =
          via === ""
            ? `temporary directory ${base}`
            : `the directory writes to temporary directory ${base}${via} reach`;
        const place = placeOf(dir, mounts, label);
        if (place === undefined) {
          throw unconfirmed(
            via === ""
              ? "procfs names no mount serving it"
              : `procfs names no mount serving the directory its writes${via} reach`,
          );
        }
        return place;
      };
      // Normalized and without a trailing separator, so beneath() compares whole path segments.
      const trimmed = (p: string): string => path.posix.normalize(p).replace(/(.)\/$/, "$1");
      const spellings = [checkout, fileURLToPath(new URL("..", import.meta.url))].map(trimmed);
      // Node's message for a failed system call names the path it was given, and an overlay layer path can
      // name a directory outside this mount namespace, so an error examining a layer is reported by its code
      // alone, still failing closed. The guard's own refusals carry no code and pass through unchanged.
      const layerFailure = (e: unknown, through: string): unknown =>
        e instanceof Error && "code" in e && typeof e.code === "string"
          ? unconfirmed(`its writes${through} reach a directory that cannot be examined (${e.code})`)
          : e;
      // Throws when writes to `real`, which reach `at` through the overlay layers `via` describes, land in the
      // checkout. `via` names each layer by kind only, such as " through an overlay upperdir, then an overlay
      // workdir", so a refusal never prints a layer path, mount root, device or mount id. `chain` holds the ids
      // of the overlay mounts `via` passed through.
      const checkWrites = (at: Place, via: string, chain: readonly string[]): void => {
        const exposed = places.some(
          (place) => place.mount.device === at.mount.device && beneath(at.inner, place.inner),
        );
        if (exposed) {
          throw refusal(via === "" ? "it resolves into the checkout" : `its writes${via} land in the checkout`);
        }
        if (at.mount.type !== "overlay") return;
        if (chain.includes(at.mount.id)) {
          throw unconfirmed(`its writes${via} return to an overlay they already passed through`);
        }
        for (const option of at.mount.options) {
          const equals = option.indexOf("=");
          const key = option.slice(0, equals);
          if (equals === -1 || (key !== "upperdir" && key !== "workdir")) continue;
          // The overlay drops each backslash in a layer path and keeps the character after it.
          const layer = option.slice(equals + 1).replace(/\\(.?)/gs, "$1");
          const through = `${via}${via === "" ? " through" : ", then"} an overlay ${key}`;
          if (!path.posix.isAbsolute(layer)) {
            throw unconfirmed(`its writes${via} reach an overlay ${key} given as a relative path`);
          }
          // An upperdir mirrors the overlay's tree; a workdir stages entries at its own top.
          const within = key === "upperdir" ? at.inner : "/";
          const lands = trimmed(path.posix.join(layer, within));
          if (spellings.some((spelling) => beneath(lands, spelling))) {
            throw refusal(`its writes${through} land in the checkout`);
          }
          let layerReal: string;
          try {
            layerReal = fs.realpathSync.native(layer);
          } catch (e) {
            const code = e instanceof Error && "code" in e ? e.code : undefined;
            // The mounter's path names nothing here, so its text is all there is to check.
            if (code === "ENOENT" || code === "ENOTDIR") continue;
            throw layerFailure(e, through);
          }
          let layerAt: Place;
          try {
            checkIdentity(layerReal, `its writes${through} land in`);
            layerAt = placeIn(layerReal, through);
          } catch (e) {
            throw layerFailure(e, through);
          }
          const destination = {
            mount: layerAt.mount,
            inner: trimmed(path.posix.join(layerAt.inner, within)),
          };
          checkWrites(destination, through, [...chain, at.mount.id]);
        }
      };
      checkWrites(placeIn(real, ""), "", []);
    }
  }
  checkIdentity(real, "it resolves into");
  return real;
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
  let root: { readonly path: string; readonly id: string } | undefined;
  let work: string;
  let dataFile: string;

  beforeAll(() => {
    if (!fs.existsSync(cli)) throw new Error("dist/cli.js not found: run npm run build");
  });

  beforeEach(() => {
    root = undefined;
    const dir = fs.mkdtempSync(path.join(externalTempParent(), "todo-test-"));
    root = { path: dir, id: identity(fs.lstatSync(dir, { bigint: true })) };
    work = path.join(dir, "work");
    const dataDir = path.join(dir, "data");
    fs.mkdirSync(work);
    fs.mkdirSync(dataDir);
    // Deliberately not the default <work>/todos.json, so the final checks prove TODO_FILE was honoured.
    dataFile = path.join(dataDir, "tasks.json");
  });

  afterEach(() => {
    if (root === undefined) return;
    // A process that can rename entries in the temporary directory can put another directory at this path,
    // which is refused rather than deleted. A swap before beforeEach read the identity, or between this check
    // and the removal, is not detected.
    const current = fs.lstatSync(root.path, { bigint: true, throwIfNoEntry: false });
    if (current === undefined) return;
    if (!current.isDirectory() || identity(current) !== root.id) {
      throw new Error(`not removing ${root.path}: it is no longer the directory this test created`);
    }
    fs.rmSync(root.path, { recursive: true, force: true });
  });

  it("runs add, done, list and remove end to end", () => {
    // spawnSync blocks the event loop, so Vitest's timer cannot interrupt a step. The test enforces its own
    // 30 s budget instead: it starts no step once the budget is spent, and caps each step's timeout at 10 s
    // and at what remains of the budget, sending SIGKILL to a child still running when that timeout expires.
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
