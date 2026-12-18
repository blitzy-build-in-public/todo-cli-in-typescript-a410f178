# 1. Executive Summary

## 1.1 Project Overview

`todo` is a dependency-free TypeScript command-line to-do list for Node.js 20 and later, built from an empty repository. Terminal users add, list, complete and remove tasks stored in `todos.json` in the working directory, or at the path in `TODO_FILE`. The scope is a pure command layer (`src/commands.ts`), a crash-safe JSON store (`src/store.ts`) and a CLI entry point with one error-translation point (`src/cli.ts`), plus four Vitest suites, a 59-line README and strict ESM packaging. Output, exit codes and file format are specified, and tests lock them in.

## 1.2 Completion Status

```mermaid
%%{init: {'theme': 'base', 'themeVariables': {'pie1': '#5B39F3', 'pie2': '#FFFFFF', 'pieStrokeColor': '#B23AF2', 'pieOuterStrokeColor': '#B23AF2'}}}%%
pie title Project Completion — 79.2% Complete
    "Completed Work (76h)" : 76
    "Remaining Work (20h)" : 20
```

| Metric | Value |
|---|---|
| Total Hours | 96 |
| Completed Hours (Baseline: Human with agentic-assist) | 76 |
| Remaining Hours | 20 |
| Percent Complete | 79.2% |

76 of 96 hours are complete: 76 / (76 + 20) × 100 = 79.2%.

## 1.3 Key Accomplishments

- ✅ `add`, `list`, `done`, `remove` and `--help` match the specified output and exit codes byte-for-byte
- ✅ Saves are atomic and owner-only (0600), and never leave a temporary file
- ✅ A corrupt or wrong-shape task file is reported with its exact reason and never overwritten
- ✅ Ids are never reused, and exhaustion at `Number.MAX_SAFE_INTEGER` is reported
- ✅ 211 tests pass and 0 fail; success criteria 1–7 are proven on Linux
- ✅ The I/O boundary holds: `node:fs` only in `src/store.ts`, `process` only in `src/cli.ts`, and `src/commands.ts` is import-free
- ✅ 248 source lines, a 59-line README, no runtime dependencies and 3 pinned dev dependencies
- ✅ The `npm link` bin dispatches through its symlink, verified in an isolated prefix

## 1.4 Critical Unresolved Issues

**1 of 42 AAP requirements is open:** cross-platform portability (AAP 0.1.1). It is implemented but exercised only on Linux with Node 22.24.0. All 7 success criteria are met, and nothing blocks a Linux release.

| Issue | Impact | Owner | ETA |
|---|---|---|---|
| Portability, Windows: the 12 Windows-only store tests, `todo.cmd`/`todo.ps1` shims and rename-over-existing have never run | Windows behaviour is unproven, and save and collision handling differ by platform | Release engineer | 6h |
| Portability, macOS: no run on a case-insensitive filesystem | Collision guard and entry-point realpath are unproven on APFS/HFS+ | Release engineer | 3h |
| Portability, Node versions: only 22.24.0 was exercised, against `engines.node >=20` | The declared floor (20.x) and Node 24/26 are unproven | Release engineer | 2h |

## 1.5 Access Issues

| System/Resource | Type of Access | Issue Description | Resolution Status | Owner |
|---|---|---|---|---|
| Windows and macOS hosts | Execution environment | The verification environment is Linux only, so Windows and macOS checks could not run | Open: needs a Windows and a macOS machine or CI runner | Release engineer |

There are no repository, credential or registry access issues: the public npm registry is reachable without authentication.

## 1.6 Recommended Next Steps

1. [High] On Windows with Node 22, run `npm ci`, `npm test` and the isolated `npm link` check through `todo.cmd` and `todo.ps1`.
2. [Medium] Repeat the gate on macOS and on Node 20.x, 24 and 26.
3. [Medium] Accept or revise the behavioural divergences in Section 5.2.
4. [Medium] Code-review the branch and merge it to `main`.
5. [Low] Decide the scope of the test-isolation guards, and plan the dev-toolchain upgrade for the open advisories.

# 2. Project Hours Breakdown

## 2.1 Completed Work Detail

| Component | Hours | Description |
|---|---|---|
| Scaffolding and toolchain configuration | 2 | `package.json` (private, ESM, `bin.todo`, `build`/`test` scripts only, `engines.node >=20`, exactly 3 exact-pinned dev dependencies); committed `package-lock.json` (lockfile v3, 46 packages); strict NodeNext `tsconfig.json`; `.gitignore` |
| Command layer: `src/commands.ts` (62 lines) | 5 | Pure `add`/`list`/`done`/`remove` over `TodoData`: argument join and trim, the id rule `^[1-9][0-9]*$` plus safe-integer check, monotonic `nextId`, exhaustion guard, one-line list rendering, and `changed` flags. No imports |
| Persistence store: `src/store.ts` (118 lines) | 14 | `resolveStorePath`; classified `load` (empty list on a missing file, rethrow on a missing directory, precise malformed reasons, strict UTF-8, refusal of non-regular files); atomic `save` (same-directory temporary file, `wx` 0600, write, fsync, close, rename, best-effort cleanup, collision guard); `canonicalPath` |
| CLI entry and error contract: `src/cli.ts` (68 lines) | 7 | `USAGE`; `Object.hasOwn` dispatch; one-line unknown-command error; a single try/catch translation point producing `Error: …` with exit 1; storage-before-argument precedence; guarded clock; injectable `CliIo`; shebang and realpath entry guard (works through npm symlinks) |
| Command unit suite: `test/commands.test.ts` | 4 | 48 mock-free tests on deep-frozen inputs, including the success-criterion-2 test "never reuses the id of a removed highest-id task" |
| Store suite: `test/store.test.ts` | 12 | 130 tests covering path resolution, round-trip, owner-only mode, key order, malformed classification, the `createdAt` canonical form, injected save failures, temporary-candidate safety and the collision family |
| CLI suite: `test/cli.test.ts` | 10 | 45 tests: the full "error and edge cases" matrix (success criterion 3, byte-identical files), help variants, default path, injected clock, error translation and the import contract |
| End-to-end test: `test/e2e.test.ts` | 3 | One spawned-process test of the compiled `dist/cli.js` running the add, done, list and remove session with separate working and data directories (success criterion 1) |
| Test isolation harness | 10 | Per-test temporary directories, created under a verified real temp base and refused if inside the checkout, with identity-checked teardown, across the store, CLI and end-to-end suites |
| `README.md` (59 lines) | 3 | Requirements, install and build, hardened install, `npm link`, usage, a verified session transcript, errors, storage and `TODO_FILE`, guarantees, tests |
| Verification and acceptance checks | 6 | Clean-install gate, the AAP 0.6.1 command checks (help, isolated `npm link`, linked help, README and source line counts, I/O-boundary greps, dependency counts), a non-root permission run and security probes |
| **Total** | **76** | |

## 2.2 Remaining Work Detail

| Category | Hours | Priority |
|---|---|---|
| [AAP 0.1.1] Windows verification: `npm ci` and `npm test` (runs the 12 Windows-only store tests), isolated `npm link` with `todo.cmd`/`todo.ps1`, README PowerShell/cmd `TODO_FILE` usage, save over an existing file | 6 | High |
| [AAP 0.1.1] macOS verification: gate on APFS (case-insensitive collision guard, symlinked-bin realpath, `npm link`) | 3 | Medium |
| [AAP 0.2.3/0.5.6] Node runtime matrix: gate on Node 20.x (declared floor), 24 and 26 | 2 | Medium |
| [AAP 0.5.3–0.5.6, 0.8.1] Owner acceptance of the behavioural divergences in Section 5.2 | 3 | Medium |
| [Path-to-production] Code review and merge to `main` | 2 | Medium |
| [AAP 0.6.3] Test isolation guard scope: keep or simplify the Linux-specific temp-parent guards, and document the decision | 2 | Low |
| [Path-to-production] Dev toolchain advisories and install-script policy (Vitest 2.x line, esbuild postinstall) | 2 | Low |
| **Total** | **20** | |

## 2.3 Hours Calculation and Confidence

- Completed: 76 hours. Every component in Section 2.1 is classified Completed, and each one traces to an AAP requirement.
- Remaining: 20 hours. That is 11 hours to finish the one partially met requirement (portability) and 9 hours of acceptance, merge and toolchain path-to-production work.
- Total: 76 + 20 = 96 hours. Completion is 76 / 96 = 79.2%.
- Confidence: **High** for completed hours, since the code, tests and runs are all observable. **Medium** for Windows verification, which could add 2–4 hours if the Windows-only tests expose platform defects that need fixes.

# 3. Test Results

The full gate passed: `rm -rf node_modules dist && CI=true npm ci --no-audit --no-fund`, then `CI=true npm test -- --maxWorkers=2 --minWorkers=1`. It ran at HEAD `1806b06` on Node 22.24.0 under Linux, as root. The build printed zero `error TS` lines, and 4 of 4 test files passed in about 1.1 s.

| Area / Category | Framework | Tests | Passed | Failed | Coverage | What This Proves |
|---|---|---|---|---|---|---|
| Command logic (unit) | Vitest 2.1.9 | 48 | 48 | 0 | Not measured | Command results, id allocation, no id reuse, exhaustion and non-mutation of inputs are exact |
| Persistence store | Vitest 2.1.9 | 130 (12 skipped) | 118 | 0 | Not measured | Loads are classified correctly, saves are atomic and owner-only, failed saves keep the old file, and temporary-name collisions are refused |
| CLI behaviour and error contract | Vitest 2.1.9 | 45 (1 skipped) | 44 | 0 | Not measured | Every error and edge case gives the specified line and exit code and leaves the file byte-identical, and importing the module never dispatches |
| Compiled CLI end to end | Vitest 2.1.9 + `spawnSync` | 1 | 1 | 0 | Not measured | The built `dist/cli.js` runs the add, done, list and remove session with the exact output |
| **Total** | | **224 (13 skipped)** | **211** | **0** | Not measured | |

- Skips:
  - The 12 store skips are Windows-only rows: short-name and `::$DATA` alias refusal, and short-name-like first save and replacement.
  - The 1 CLI skip is "error and edge cases › permission denied is an I/O failure", which skips itself by design when run as root.
  - A separate run of the three unit suites as an unprivileged user (uid 65534) passed 211 of 223 tests with 12 skipped. That run includes the permission-denied test, which passed.
- Coverage: no percentage is measured. A coverage provider would be a fourth dev dependency, which the AAP disallows, and the AAP sets no threshold.

**Not Covered**

- **Windows.** The 12 Windows-only store tests, the rename over an existing file (`MoveFileExW`), the `todo.cmd`/`todo.ps1` shims and the README's PowerShell/cmd note have never run. Run the gate on Windows before claiming Windows support.
- **macOS.** Case-insensitive APFS/HFS+ behaviour of the collision guard and the entry-point realpath has not been tested. Run the gate on macOS.
- **Node versions other than 22.24.0.** Node 20.x (the `engines` floor), 24 and 26 have not been exercised. Run the gate on each.
- **Test-harness branches that need abnormal kernel state.** Relative overlay layer paths, mount ids missing from the kernel's procfs mount table, malformed mount-table lines and `EPERM` during the checkout walk cannot be produced on a normal host.
- **Power-loss durability.** No test covers it; the AAP does not claim it, and the parent directory is not fsynced.

# 4. Runtime Validation & UI Verification

These flows were run against the compiled `dist/cli.js` with `TODO_FILE` set to a throwaway directory, on Linux with Node 22.24.0. The project has no UI, network service, port or authentication, so none of those applies.

- ✅ **Build and start-up.** `npm run build` is clean. `node dist/cli.js --help` and bare `node dist/cli.js` print the exact usage text with exit 0.
- ✅ **Primary session.** The README transcript reproduces byte-for-byte in an empty directory: add ×2, done, list, remove, list. `todos.json` is mode 0600 with two-space JSON, a trailing newline and `nextId` 3.
- ✅ **`TODO_FILE` override.** A relative `tasks.json` is created in the working directory, and no `todos.json` appears.
- ✅ **Command errors.** A blank title, ids `01` and `1 2`, unknown id 99, and `-h`, `help` and `constructor` each print their specified stderr line with exit 1. Unknown commands also print the usage text.
- ✅ **Non-error outcomes.** "Task 1 is already done" exits 0, and `add --help` adds a task titled `--help`.
- ✅ **Storage failures.** A missing directory gives `ENOENT` and is not created; a directory as the file gives `EISDIR`; a wrong shape gives `cannot read <path>: nextId must be a positive integer`; exhausted ids give `no more task ids available`; a FIFO is refused promptly as `not a regular file`.
- ✅ **Linked bin.** `npm link` into an isolated prefix gives a symlinked `todo` whose `--help` is byte-identical to the direct output. Add and list work through it, and the prefix is removed cleanly.
- ✅ **Hardened install.** `npm ci --include=optional --ignore-scripts` installs `@esbuild/linux-x64@0.21.5`, and the full suite still passes 211 with 13 skipped.
- ⚠ **Windows: never exercised at runtime.** `.cmd`/`.ps1` shims, `MoveFileExW` replacement and the 8.3 alias refusal are untested.
- ⚠ **macOS, and Node 20.x, 24 and 26: never exercised at runtime.**

# 5. Compliance & Quality Review

## 5.1 Compliance Matrix

| AAP Deliverable | Benchmark | Evidence | Status | Progress |
|---|---|---|---|---|
| Commands FR-1 to FR-6 (0.1.1, 0.5.4) | Exact output strings and exit codes | `test/cli.test.ts`, runtime session | ✅ Pass | ██████████ 100% |
| Error contract and precedence (0.5.4, 0.5.5) | One translation point, storage errors first, no stack traces, no `process.exit()` | `src/cli.ts:40-61`, "error translation" suite | ✅ Pass | ██████████ 100% |
| Persisted format and atomic save (0.5.2, 0.5.3) | 2-space JSON plus newline, fixed key order, same-directory rename, 0600 mode | `src/store.ts:79-117`, "save and load" and "save failures" suites | ✅ Pass | ██████████ 100% |
| Module interfaces and I/O boundary (0.3.2, 0.5.1) | Exported signatures as specified; `node:fs` only in store, `process` only in cli | `src/*.ts` exports, boundary greps | ✅ Pass | ██████████ 100% |
| Entry guard and npm bin (0.5.6) | Shebang; dispatches only as the entry point, including through a symlink | `src/cli.ts:1,64-68`, "import contract" suite, linked-bin run | ✅ Pass | ██████████ 100% |
| Packaging (0.3.1, 0.4.1, 0.5.6) | `package.json` fields, committed lockfile, strict tsconfig, `.gitignore` | `package.json`, `tsconfig.json`, `npm ci` | ✅ Pass | ██████████ 100% |
| Success criteria 1–7 (0.6.1) | Named tests and checks pass | 211 passed, 0 failed | ✅ Pass (7 of 7) | ██████████ 100% |
| Test isolation (0.6.3) | Per-test temporary directory, no writes in the repository, mock-free command tests | `test/*.test.ts` hooks, `test/commands.test.ts` | ✅ Pass | ██████████ 100% |
| README (0.8.1) | At most 60 lines; all listed content; examples match behaviour | `README.md` (59 lines), transcript replayed | ✅ Pass | ██████████ 100% |
| Footprint (0.9.1, 0.12.2) | Source ≤ ~250 lines, 12 files, no runtime dependencies, 3 dev dependencies | 248 lines, `git ls-files` = 12 | ✅ Pass | ██████████ 100% |
| Code quality (0.12.1) | TSDoc on every export, strict mode, no `any`, no non-null assertions, plain-text output | `src/*.ts`, `tsc` 0 errors | ✅ Pass | ██████████ 100% |
| Portability (0.1.1) | Identical behaviour on Linux, macOS and Windows | Linux only exercised | ⚠ Partial | █████░░░░░ 50% |

## 5.2 AAP & Rule Divergences and Gaps

The AAP records no user rules (AAP 0.10), so every row below is measured against the AAP.

| # | What the AAP/Rule Required | What Was Delivered Instead | Why It Diverged | Impact | Remediation |
|---|---|---|---|---|---|
| 1 | 0.5.6: the entry guard as one inline statement comparing `canonicalPath(process.argv[1])` with the module path | The comparison sits in a non-exported `isEntry()` that treats a throwing canonicalisation as "not the entry" (`src/cli.ts:64-68`) | The 0.5.6/0.6.2 import contract forbids an import that dispatches or aborts, and the literal statement aborts if canonicalisation throws | None for real entry points; importing the module is safer | Accept; no change needed |
| 2 | 0.5.4: `Error: unknown command "<name>"` with the name as typed | CR and LF in the name are printed as `\r` and `\n` (`src/cli.ts:47`); other characters print verbatim | 0.5.4, 0.5.5 and 0.6.2 require every diagnostic to be one stderr line, which a raw line break would split | Output differs only for names containing CR or LF | Owner decision: accept, or widen escaping to all control characters |
| 3 | 0.5.5: stderr is `Error: ` plus the error text verbatim | All translated error text shows CR and LF as `\r` and `\n` (`src/cli.ts:29,33`) | The same one-line requirement applies; parser and system messages can contain line breaks | Multi-line native messages appear escaped on one line | Owner decision: accept |
| 4 | 0.5.5: a non-`Error` value is shown with `String(value)` | A value that `String()` cannot convert prints `unknown error` (`src/cli.ts:31`) | `String(value)` can itself throw, which would escape the single translation point | Affects only exotic thrown values | Accept |
| 5 | 0.5.5: the try block spans `io.cwd`, `resolveStorePath`, `load`, the command and `save`; the clock's place is not stated | The clock is read for every known command in its own guarded step, so a failing clock becomes one `Error:` line (`src/cli.ts:51`) | 0.5.1/0.5.5 require one diagnostic and exit 1 for any failure, and the AAP does not say where the clock fails | `list` also reads the clock, with no visible effect | Accept |
| 6 | 0.3.1/0.5.3: `load` reads with `readFileSync`; outcomes as listed in 0.5.3 | `openSync` (`O_NONBLOCK`), `fstatSync` and chunked `readSync`. A FIFO or device is refused with `cannot read <path>: not a regular file` (`src/store.ts:54-59`) | A FIFO at the task path would block `readFileSync` indefinitely; the non-blocking open refuses it before any read | One extra error outcome not in the 0.5.3 table; every API predates Node 20 | Owner decision: accept the added outcome |
| 7 | 0.5.2/0.5.3: decode the file and classify parse errors as `cannot read` | A strict (`fatal`) UTF-8 decoder classifies invalid UTF-8 as corrupt (`src/store.ts:69`) | A lossy decode followed by a save would rewrite the user's bytes, contrary to the never-overwrite-corrupt guarantee in 0.5.3 | A file with invalid UTF-8 inside a string is now refused rather than silently repaired | Owner decision: accept |
| 8 | 0.5.3: collision check compares basenames after lower-casing and stripping trailing dots and spaces | Also strips default-ignorable code points, compares the end of a symlink chain and the directory identity, and on Windows refuses `::$DATA` and 8.3 short-name aliases (`src/store.ts:86-99`) | Names the filesystem treats as the target (HFS+ ignorables, Windows aliases, a dangling link) would let the temporary file be written in place of the task file | Stronger guard; the Windows branches are untested | Verify on Windows (Section 2.2) |
| 9 | 0.5.5 error table: no suffix error | `save` refuses a suffix outside `[A-Za-z0-9_-]+` with `invalid temporary file suffix <s>` (`src/store.ts:83`) | Keeps every candidate a plain `.todo-<word>.tmp` file beside the target, so the same-directory rename and the collision check hold for any injected suffix | Reachable only through the test seam; the default suffix is always valid | Accept |
| 10 | 0.5.3: serialise with `JSON.stringify(data, null, 2) + "\n"` | Data is first projected onto `nextId`, `tasks`, `id`, `title`, `done`, `createdAt` (`src/store.ts:80-81`) | Enforces the 0.5.2 key order and known-field set whatever object the caller passes | Same bytes for valid data; unknown fields are never written | Accept |
| 11 | 0.6.3: `fs.mkdtempSync(path.join(os.tmpdir(), "todo-test-"))` per test | Directories are made under the verified real path of `os.tmpdir()`, behind about 1,720 lines of Linux mount-aware guards that refuse a temp base inside or backed by the checkout (`test/store.test.ts`, `test/cli.test.ts`, `test/e2e.test.ts` preambles) | Enforces "no test writes inside the repository" even when `TMPDIR` points into the checkout or a bind or overlay mount backs it | The suites refuse to run with such a `TMPDIR`; harness code is about 7× the product source | Owner decision: keep or simplify (Section 2.2) |
| 12 | 0.6.3: `spawnSync(..., { timeout: 10_000 })` with a 30 000 ms test timeout | Each step's timeout is the lesser of 10 000 ms and the test's remaining budget, with `killSignal: "SIGKILL"` (`test/e2e.test.ts:391-404`) | Six 10 s steps could exceed the 30 s test budget, and a child ignoring SIGTERM could outlive the test | Hang bounds are strictly tighter | Accept |
| 13 | 0.6.3: mocks permitted; the only planned use is stream spies in the import-contract test | The store suite uses pass-through `vi.mock("node:fs")` spies to inject failures. The CLI suite uses a `vi.doMock` store seam, `AsyncLocalStorage` scoping and `describe.sequential` | The failure-injection rows (write, sync, close and rename failures) and the import contract cannot be forced with real files alone | Permitted by 0.6.3; adds test complexity | Accept |
| 14 | 0.8.1: README content list, at most 60 lines | Adds a hardened-install paragraph (`npm ci --include=optional --ignore-scripts`), an `npm link` global-prefix warning and a launcher note. Lines 12, 14 and 42 run to roughly 590–850 characters | Install-safety content was added to a 60-physical-line budget, so paragraphs are unwrapped | Accurate, but long lines are hard to read in raw form | Owner decision: accept, or trim content and reflow |
| 15 | 0.12: working estimates of about 80, 95 and 65 lines for `commands.ts`, `store.ts` and `cli.ts` | 62, 118 and 68 lines; total 248 against the ~250 target | The store's load classification and collision guard (rows 6–8) need the extra lines | Total target met; a 2-line margin remains for future change | None; the total target governs |
| 16 | 0.1.1: identical behaviour on Linux, macOS and Windows; 0.6.1: Windows shim checks when verifying on Windows | Implemented with `node:path` and Windows branches, but exercised only on Linux with Node 22.24.0 | Not carried out: the verification environment had no Windows or macOS host, and only one Node version | Windows and macOS behaviour is unproven | Run the gate on Windows, macOS and Node 20/24/26 (Section 2.2, 11h) |

**Divergences needing a decision or human work**

**Row 16, portability gap.** This is the only partially met AAP requirement. `src/store.ts:89-96` and the 12 `win32`-only tests in `test/store.test.ts` encode Windows rename and alias behaviour that has never executed. The `.cmd` and `.ps1` shims that `npm link` creates on Windows have never been run. Release on Linux is safe. Before claiming Windows or macOS support, run `npm ci` and `npm test`, the isolated `npm link` check and the README session on each OS, and on Node 20.x, 24 and 26. Fix any Windows-only failure the skipped rows expose.

**Rows 2 and 3, CR/LF escaping.** The AAP asks for the typed name and the error text verbatim. It also asks for exactly one stderr line per failure, and the delivered code resolves that conflict by escaping only CR and LF (`src/cli.ts:29-33,47`). Tabs, ANSI escapes and other control characters still pass through unchanged. Decide whether this narrow escaping is the policy you want, or whether all C0 control characters should be escaped to protect terminals. Either way, the tests in the "error translation" suite of `test/cli.test.ts` pin the current behaviour.

**Row 6, the `not a regular file` outcome.** `load` opens non-blocking and refuses anything that is neither a file nor a directory (`src/store.ts:54-56`). So pointing `TODO_FILE` at a FIFO makes `todo list` exit 1 promptly instead of hanging. This outcome is not in the AAP 0.5.3 load table or the 0.5.5 error table. Confirm that the wording `cannot read <path>: not a regular file` is acceptable, and that the README's single `cannot read <path>: <reason>` example covers it adequately.

**Row 7, strict UTF-8.** A task file with invalid UTF-8 bytes is reported as corrupt and left untouched (`src/store.ts:69`), where a lenient decode would have loaded it and rewritten it on the next save. This favours the no-silent-rewrite guarantee over availability. A user whose file was edited by a tool that wrote Latin-1 will see `cannot read` until they fix the file by hand. Confirm this trade-off.

**Row 11, test isolation guards.** About 1,720 lines of Linux-specific guard code (procfs mount tables, overlay layers, `O_PATH` identity checks) precede the first `describe` in three suites. They prove that no test writes inside the repository even under hostile `TMPDIR` layouts, but they are about seven times the size of the product source and depend on kernel interfaces. Decide whether to keep them as they are, document them, or reduce them to a simpler check that the temp base lies outside the checkout.

**Row 14, README line length.** `README.md` is 59 physical lines. Lines 12, 14 and 42 each hold a full paragraph, and line 14 runs to about 850 characters. Rendered Markdown reads normally, but raw-text readers and diff tools suffer. Reflowing would exceed the 60-line limit unless content is cut. Decide whether to keep the hardened-install and `npm link` safety text, or shorten it and reflow.

# 6. Risk Assessment

| Risk | Category | Severity | Probability | Mitigation | Status |
|---|---|---|---|---|---|
| Windows behaviour differs from Linux: `MoveFileExW` replacement, 8.3 and `::$DATA` alias refusal (`src/store.ts:89-96`), npm `.cmd`/`.ps1` shims | Technical | Medium | Medium | Run the full gate and the linked-bin checks on Windows before announcing Windows support | Open |
| Case-insensitive APFS/HFS+ handling on macOS is unproven for the collision guard and the entry-point realpath | Technical | Low | Medium | Run the gate on macOS | Open |
| The test harness's Linux mount-aware guards (about 1,720 lines) are brittle. Kernel or container changes, or an unusual `TMPDIR`, can make suites refuse to run. The 248-line source leaves a 2-line margin against the ~250 target | Technical | Medium | Medium | Document the guards and their refusals; decide whether to simplify; treat the source target as guidance when adding features | Open |
| Dev toolchain advisories: `npm audit` lists 3 critical (vitest, vite, tinypool) and 3 moderate (@vitest/mocker, vite-node, esbuild), all dev-only. The fix needs a Vitest major outside the pinned 2.1.9 | Security | Low | Low | No runtime dependencies ship; never start the Vitest UI or Vite dev server; plan a Vitest upgrade with an AAP amendment | Accepted |
| `save` does not check the owner of the task directory, so group-writable or other-user directories are accepted | Security | Low | Low | Keep task files in user-owned directories; the file itself is created 0600 | Accepted |
| There is no directory fsync after rename, so a power loss can drop the most recent save (the file stays either old or new on Linux and macOS) | Operational | Low | Low | Behaviour matches the AAP's stated guarantee; add a directory fsync only if durability becomes a requirement | Accepted |
| `engines.node >=20` admits Node 20, which reached end of life on 2026-04-30. Only Node 22.24.0 was exercised | Operational | Low | Medium | The README recommends 22, 24 or 26; run the gate on each and consider raising the floor | Open |
| npm warns that esbuild's postinstall is not covered by `allowScripts`. A stricter future npm default could block it, so Vitest would fail to start | Integration | Medium | Low | Use the README's hardened install (`npm ci --include=optional --ignore-scripts` with the locked `@esbuild/<platform>` package) or approve the script deliberately | Open |

# 7. Visual Project Status

```mermaid
%%{init: {'theme': 'base', 'themeVariables': {'pie1': '#5B39F3', 'pie2': '#FFFFFF', 'pieStrokeColor': '#B23AF2', 'pieOuterStrokeColor': '#B23AF2'}}}%%
pie title Project Hours Breakdown
    "Completed Work (76h)" : 76
    "Remaining Work (20h)" : 20
```

**Remaining hours by priority** (sums to the 20 hours in Sections 1.2 and 2.2)

| Priority | Hours | Categories |
|---|---|---|
| High | 6 | Windows verification |
| Medium | 10 | macOS verification (3), Node runtime matrix (2), divergence acceptance (3), code review and merge (2) |
| Low | 4 | Test isolation guard scope (2), dev toolchain advisories (2) |
| **Total** | **20** | |

# 8. Summary & Recommendations

The `todo` CLI is delivered as specified on Linux, and the project is **79.2% complete**: 76 of 96 hours. All four commands, the help text, the error contract, the atomic JSON store and the npm-linkable entry point are in place, in 248 lines of strict TypeScript across three modules with a clean I/O boundary. A clean install and `npm test` build with zero type errors and pass 211 tests with 0 failures. The 13 skips are 12 Windows-only rows plus a permission test that passes when run unprivileged. Every AAP success criterion (1–7) is proven, and the README session reproduces byte-for-byte through both `node dist/cli.js` and a linked `todo` bin.

The remaining gap is portability. Of 42 AAP requirements, 41 are met and 1 is partially met: identical behaviour on Linux, macOS and Windows is implemented but exercised only on Linux with Node 22.24.0. Sixteen divergences from the AAP's literal wording are documented in Section 5.2. Most tighten a guarantee the AAP states elsewhere, such as one stderr line per failure, never rewriting a corrupt file, and no test writing inside the repository. Five need an owner's decision: CR/LF escaping (two rows), the `not a regular file` outcome, strict UTF-8, and the README's long lines. A sixth asks whether the large test-isolation harness should be kept as it is.

The critical path to production is 20 hours:

1. Windows verification (6h).
2. macOS and Node 20/24/26 runs (5h).
3. Acceptance of the documented divergences (3h).
4. Code review and merge (2h).
5. Two low-priority clean-ups (4h): the test-guard scope decision, and the dev-toolchain advisory plan.

None of this work touches the shipped behaviour on Linux unless a Windows or macOS run exposes a platform defect.

| Success metric | Target | Observed |
|---|---|---|
| Build type errors | 0 | 0 |
| Test failures | 0 | 0 (211 passed, 13 skipped) |
| Source lines | ≤ ~250 | 248 |
| README lines | ≤ 60 | 59 |
| Runtime dependencies | 0 | 0 |
| Dev dependencies | 3, exact | 3, exact |
| Platforms exercised | Linux, macOS, Windows | Linux |

**Production readiness:** ready for Linux users after code review and merge. Not yet ready to advertise for Windows or macOS until the platform runs in Section 2.2 pass.

# 9. Development Guide

## 9.1 System Prerequisites

- Node.js 20 or later with its bundled npm. Node 22.24.0 and npm 11.21.3 are the verified versions. Prefer a maintained LTS line: 22, 24 or 26.
- Git.
- Linux is the verified OS. macOS and Windows are targets that have not been verified yet (Section 3).
- No database, service, port or environment file is needed.

## 9.2 Environment Setup

All commands run from the repository root. There is no virtual environment: dependencies install into the local `node_modules/`. Never use `npm install -g`.

```bash
node --version    # v20.0.0 or later
npm --version
```

## 9.3 Dependency Installation

Standard install from the committed lockfile, giving 46 packages:

```bash
CI=true npm ci --no-audit --no-fund
```

Hardened install, which runs no dependency install scripts:

```bash
CI=true npm ci --include=optional --ignore-scripts --no-audit --no-fund
npm ls @esbuild/linux-x64     # must list @esbuild/linux-x64@0.21.5, not (empty)
```

npm prints `npm warn install-scripts ... esbuild@0.21.5 (postinstall) not yet covered by allowScripts`. The warning is advisory, and the install succeeds.

## 9.4 Build and Run

```bash
npm run build                 # tsc → dist/cli.js, dist/commands.js, dist/store.js
npx tsc --noEmit -p .         # type-check only
node dist/cli.js --help       # prints usage, exit 0
```

Point `TODO_FILE` at a scratch directory while experimenting, so that no `todos.json` is created in the checkout:

```bash
D=$(mktemp -d)
TODO_FILE=$D/tasks.json node dist/cli.js add "Buy milk"   # Added task 1: Buy milk
TODO_FILE=$D/tasks.json node dist/cli.js list             # [ ] 1 Buy milk
TODO_FILE=$D/tasks.json node dist/cli.js done 1           # Completed task 1
TODO_FILE=$D/tasks.json node dist/cli.js remove 1         # Removed task 1
TODO_FILE=$D/tasks.json node dist/cli.js done 99; echo "exit=$?"   # stderr: Error: no task with id 99, exit=1
```

## 9.5 Linking the `todo` Command

A bare `npm link` writes npm's global prefix (`npm prefix -g`) and replaces any global package named `todo`. For a safe check, link into a throwaway prefix:

```bash
P=$(mktemp -d) && npm_config_prefix=$P npm link && $P/bin/todo --help
node -e "require('fs').rmSync(process.argv[1],{recursive:true,force:true})" $P   # remove the prefix
```

## 9.6 Verification

```bash
# Full gate: clean install, build, all four suites
rm -rf node_modules dist && CI=true npm ci --no-audit --no-fund && CI=true npm test -- --maxWorkers=2 --minWorkers=1
# Expected: "Test Files 4 passed (4)" and "Tests 211 passed | 13 skipped (224)"

# One suite
npx tsc --noEmit -p . && CI=true npx vitest run --maxWorkers=2 --minWorkers=1 test/commands.test.ts   # 48 passed

# Footprint checks
wc -l src/*.ts                # total ≤ ~250 (currently 248)
wc -l README.md               # ≤ 60 (currently 59)
```

`test/e2e.test.ts` launches `dist/cli.js`, so build before running it on its own. `npm test` always builds first.

## 9.7 Troubleshooting

| Symptom | Cause | Resolution |
|---|---|---|
| `Error: dist/cli.js not found: run npm run build` in the end-to-end test | The compiled CLI is missing | Run `npm run build`, or use `npm test`, which builds first |
| Suites fail with `temp base … is inside the checkout` | `TMPDIR` points inside the repository, so the isolation guard refuses it | Point `TMPDIR` at a directory outside the checkout, or run `env -u TMPDIR npm test` to use the system default |
| `error TS18003: No inputs were found` | `src/` is missing (for example, a partial checkout) | Restore `src/*.ts` from git |
| "permission denied is an I/O failure" is skipped | Running as root, where mode `0o000` does not block reads | Expected; run as an unprivileged user to exercise it |
| `npm link` fails with `EEXIST` | Another global package provides a `todo` command | Use the isolated-prefix link in 9.5, or remove the conflicting package |
| `Error: ENOENT: … open '…'` | The directory in `TODO_FILE` does not exist; the CLI never creates directories | Create the directory first |
| `Error: cannot read <path>: <reason>` | The task file is corrupt, the wrong shape, invalid UTF-8 or not a regular file | Fix or move the file; it is never overwritten |

# 10. Appendices

## A. Command Reference

| Command | Purpose |
|---|---|
| `CI=true npm ci --no-audit --no-fund` | Install the exact locked dev dependencies |
| `CI=true npm ci --include=optional --ignore-scripts --no-audit --no-fund` | Hardened install with no install scripts |
| `npm run build` | Compile `src/` to `dist/` with `tsc` |
| `npx tsc --noEmit -p .` | Type-check only |
| `CI=true npm test -- --maxWorkers=2 --minWorkers=1` | Build, then run all Vitest suites |
| `CI=true npx vitest run --maxWorkers=2 --minWorkers=1 test/<suite>.test.ts` | Run one suite |
| `node dist/cli.js <command>` | Run the CLI from the checkout |
| `P=$(mktemp -d) && npm_config_prefix=$P npm link` | Link `todo` into an isolated prefix |

CLI usage:

| Invocation | Success output (stdout, exit 0) |
|---|---|
| `todo add <title...>` | `Added task <id>: <title>` |
| `todo list` | `[ ] <id> <title>` or `[x] <id> <title>` per task, or `No tasks.` |
| `todo done <id>` | `Completed task <id>`, or `Task <id> is already done` |
| `todo remove <id>` | `Removed task <id>` |
| `todo --help` or `todo` | Usage text |

Every error goes to stderr as `Error: <text>` with exit 1. An unknown command is followed by the usage text.

## B. Port Reference

The CLI binds no port and uses no network service.

## C. Key File Locations

| Path | Role |
|---|---|
| `src/commands.ts` | Pure command logic and the `Task`, `TodoData`, `CommandResult` and `Command` types |
| `src/store.ts` | `resolveStorePath`, `load`, `save` and `canonicalPath`; the only `node:fs` user |
| `src/cli.ts` | `USAGE`, `main`, `CliIo` and the entry guard; the only `process` user |
| `test/commands.test.ts` | Command unit suite (48 tests) |
| `test/store.test.ts` | Store suite (130 tests) |
| `test/cli.test.ts` | CLI behaviour, error-case and import-contract suite (45 tests) |
| `test/e2e.test.ts` | Compiled-CLI end-to-end test |
| `package.json`, `package-lock.json` | Manifest and committed lockfile |
| `tsconfig.json` | Strict NodeNext compiler settings |
| `README.md` | User documentation |
| `dist/` | Build output (git-ignored) |

## D. Technology Versions

| Technology | Version |
|---|---|
| Node.js | `>=20` declared; 22.24.0 verified |
| npm | 11.21.3 verified |
| TypeScript | 5.9.3 (exact) |
| Vitest | 2.1.9 (exact); resolves vite 5.4.21, esbuild 0.21.5, rollup 4.71.1 |
| @types/node | 20.19.43 (exact) |
| Module system | ESM (`"type": "module"`), `module`/`moduleResolution` NodeNext, target ES2022 |

## E. Environment Variable Reference

| Variable | Used by | Effect |
|---|---|---|
| `TODO_FILE` | CLI | A non-empty value overrides the task file path. A relative value resolves against the working directory, and the directory must exist |
| `TMPDIR` | Test suites | Base for per-test temporary directories; refused if it lies inside the checkout |
| `CI` | npm, Vitest | `CI=true` disables interactive and watch behaviour |
| `npm_config_prefix` | `npm link` | Redirects the link to an isolated prefix |
| `ESBUILD_BINARY_PATH` | esbuild (hardened install) | Points esbuild at a binary when its platform package is absent, as described in the README |

## F. Developer Tools Guide

- Inject dependencies rather than mocking globals. `main(argv, io)` takes a `CliIo` (`env`, `cwd`, `stdout`, `stderr`, `now`), and `save(file, data, suffix)` takes a suffix generator. Tests use both for determinism.
- Keep `src/commands.ts` import-free and its tests mock-free, using deep-frozen inputs.
- Check the I/O boundary after edits:

```bash
grep -n "node:fs" src/*.ts        # only src/store.ts
grep -n "process" src/*.ts        # only src/cli.ts
grep -c "^import" src/commands.ts # 0
```

## G. Glossary

| Term | Meaning |
|---|---|
| Task file | The JSON file holding `nextId` and `tasks`; `todos.json` by default |
| `nextId` | The next id to assign. It only increases, so ids are never reused |
| Temporary candidate | `.todo-<12 hex>.tmp` beside the task file, written and then renamed over it |
| Collision guard | The check that refuses a temporary name the filesystem could treat as the task file itself |
| Entry guard | The last statement of `src/cli.ts`, which runs `main` only when the module is the launched program |
| Import contract | Importing `dist/cli.js` or `src/cli.ts` never dispatches a command |
