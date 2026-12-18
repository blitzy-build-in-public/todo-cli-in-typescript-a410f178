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

/** A checkout directory as the walk read it: its path, its device and inode, and its entries. */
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
    // A build elsewhere can delete a directory mid-walk; one that no longer exists cannot be the temporary
    // directory, one of its ancestors or the place its writes land.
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
  // Dirent.isDirectory() is false for a symlink, so the walk never follows a link and cannot cycle.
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
 * Returns every mount `/proc/self/mountinfo` lists, covered mounts included, with the kernel's octal `\NNN`
 * escapes (`\040` for a space, `\054` for a comma) decoded in its paths, its type and each super option.
 * Throws on a line it cannot parse; a read error propagates.
 */
function linuxMounts(): Mount[] {
  const decode = (field: string): string =>
    field.replace(/\\([0-7]{3})/g, (_escape: string, code: string) => String.fromCharCode(parseInt(code, 8)));
  const mounts: Mount[] = [];
  for (const line of fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n")) {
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
      throw new Error(`cannot parse /proc/self/mountinfo line: ${line}`);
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

/**
 * Linux's `O_PATH` open flag, which node:fs does not export. 0o10000000 is the asm-generic value, which every
 * architecture Node supports on Linux uses. A descriptor opened with it only identifies the file, so opening
 * a directory needs search permission on its path but no read permission on the directory itself.
 */
const oPath = 0o10000000;

/**
 * Returns the place of the Linux directory at the real path `real`: the mount that serves the opened
 * directory, read from the kernel rather than inferred from the path text, and the directory's path within
 * that mount's filesystem. Needs no read permission on the directory. Throws when that mount is not in
 * `mounts` or `real` lies outside its mount point; an error opening `real` or reading `/proc` propagates.
 */
function placeOf(real: string, mounts: readonly Mount[]): Place {
  const fd = fs.openSync(real, oPath | fs.constants.O_DIRECTORY);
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

// Fixtures must never land in the checkout, and a relative base would reach the child, which runs in
// <root>/work, as a TODO_FILE it resolves against that directory. Filesystem facts decide that a directory
// is outside, so symlinks, "..", and case rules cannot hide the checkout; path text only adds refusals. The
// checks run in turn, and only the last one writes:
// - place (Linux only): the directory's path within its filesystem, read from the mount serving it, lies
//   within the checkout's or within the root of any mount whose mount point is inside the checkout, covered
//   mounts included. This refuses a bind alias of the checkout or of any directory in it, even one whose
//   checkout path another mount now covers.
// - overlay layers (Linux only): an overlay serving the directory writes into the directory's counterpart in
//   its upperdir and into its workdir, which the mount table names as the mounter gave them; its lowerdirs
//   are read-only. A layer is refused when relative, or when that destination's path text lies in the
//   checkout as either spelling of the checkout names it, which holds even where another mount now covers
//   that checkout directory. A layer that exists here also gets the identity check, and its destination the
//   place and overlay-layer checks, recursively; a chain of overlays that returns to one it passed through
//   is refused. A layer that does not exist here, such as the host path of a container's root overlay, gets
//   the text check alone.
// - identity (every OS): the directory or an ancestor has the device and inode of the checkout root or of
//   any directory below it, found without following links, as through a symlink, a junction or a visible
//   bind alias.
// - probe (every OS), the one write: a directory created there appears inside the checkout, as through a
//   FUSE or network view writing into a visible checkout directory, which neither the mount table nor
//   identity attributes. The probe is removed whatever the outcome.
// Not detected: a view the mount table cannot attribute that writes into a checkout directory hidden beneath
// another mount, and off Linux an alias of a directory hidden beneath a mount inside the checkout, which is
// not enumerated. A check that cannot complete throws, so the guard fails closed. The verified realpath is
// returned for allocation and cleanup, so an alias that changes after the check cannot redirect them.
function externalTempParent(): string {
  const base = os.tmpdir();
  // The directory a "todo-test-" prefix names: path.join collapses ".." before any symlink is followed.
  const parent = path.dirname(path.join(base, "todo-test-"));
  if (!path.isAbsolute(parent)) throw new Error(`temporary directory must be absolute: ${base}`);
  const real = fs.realpathSync.native(parent);
  const refusal = (detail: string): Error =>
    new Error(`temporary directory ${base} is inside the checkout ${checkout}: ${detail}`);
  const unconfirmed = (detail: string): Error =>
    new Error(`cannot confirm temporary directory ${base} is outside the checkout ${checkout}: ${detail}`);
  const inside = new Map<string, string>();
  for (const { dir, id } of checkoutDirectories(base)) inside.set(id, dir);
  // Throws when the real path `target` or one of its ancestors is a checkout directory; `context` ends the
  // refusal. A realpath holds no symlink or "..", so its lexical ancestors are its real ancestors.
  const checkIdentity = (target: string, context: string): void => {
    for (let dir = target; ; dir = path.dirname(dir)) {
      const match = inside.get(identity(fs.statSync(dir, { bigint: true })));
      if (match !== undefined) throw refusal(`${dir} is ${match}${context}`);
      if (path.dirname(dir) === dir) break;
    }
  };
  if (process.platform === "linux") {
    const mounts = linuxMounts();
    const places = [placeOf(checkout, mounts)];
    for (const mount of mounts) {
      if (beneath(mount.mountPoint, checkout)) places.push({ mount, inner: mount.root });
    }
    // Normalized and without a trailing separator, so beneath() compares whole path segments.
    const trimmed = (p: string): string => path.posix.normalize(p).replace(/(.)\/$/, "$1");
    const spellings = [checkout, fileURLToPath(new URL("..", import.meta.url))].map(trimmed);
    // Throws when writes to `real`, which reach `at` through the overlay layers `via` names, land in the
    // checkout. `chain` holds the ids of the overlay mounts `via` passed through.
    const checkWrites = (at: Place, via: string, chain: readonly string[]): void => {
      if (places.some((place) => place.mount.device === at.mount.device && beneath(at.inner, place.inner))) {
        throw refusal(
          `${real}${via} is ${at.inner} on device ${at.mount.device}, which the checkout exposes`,
        );
      }
      if (at.mount.type !== "overlay") return;
      if (chain.includes(at.mount.id)) {
        throw unconfirmed(`writes to ${real}${via} return to overlay mount ${at.mount.id}`);
      }
      for (const option of at.mount.options) {
        const equals = option.indexOf("=");
        const key = option.slice(0, equals);
        if (equals === -1 || (key !== "upperdir" && key !== "workdir")) continue;
        // The overlay drops each backslash in a layer path and keeps the character after it.
        const layer = option.slice(equals + 1).replace(/\\(.?)/gs, "$1");
        const through = `${via} through overlay ${key} ${layer}`;
        if (!path.posix.isAbsolute(layer)) throw unconfirmed(`writes to ${real}${through}, a relative path`);
        // An upperdir mirrors the overlay's tree; a workdir stages entries at its own top.
        const within = key === "upperdir" ? at.inner : "/";
        const lands = trimmed(path.posix.join(layer, within));
        if (spellings.some((spelling) => beneath(lands, spelling))) {
          throw refusal(`writes to ${real}${through} land in ${lands}`);
        }
        let layerReal: string;
        try {
          layerReal = fs.realpathSync.native(layer);
        } catch (e) {
          const code = e instanceof Error && "code" in e ? e.code : undefined;
          // The mounter's path names nothing here, so its text is all there is to check.
          if (code === "ENOENT" || code === "ENOTDIR") continue;
          throw e;
        }
        checkIdentity(layerReal, ` (writes to ${real}${through})`);
        const layerAt = placeOf(layerReal, mounts);
        const destination = { mount: layerAt.mount, inner: trimmed(path.posix.join(layerAt.inner, within)) };
        checkWrites(destination, through, [...chain, at.mount.id]);
      }
    };
    checkWrites(placeOf(real, mounts), "", []);
  }
  checkIdentity(real, "");
  const probe = fs.mkdtempSync(path.join(real, "todo-probe-"));
  try {
    const name = path.basename(probe);
    for (const { dir, entries } of checkoutDirectories(base)) {
      if (entries.some((entry) => entry.name === name)) {
        throw new Error(
          `temporary directory ${base} is inside the checkout ${checkout}: a directory created in ${real} ` +
            `appeared as ${path.join(dir, name)}`,
        );
      }
    }
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
  }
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
