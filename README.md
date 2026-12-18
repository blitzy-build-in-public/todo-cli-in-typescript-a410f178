# todo

A small command-line to-do list for Node.js that keeps tasks in a local JSON file. It requires Node.js 20 or later, with the npm it bundles; Node.js 20 reached end of life on 2026-04-30, so a maintained LTS line (22, 24 or 26) is recommended.

## Install and build

```sh
npm install
npm run build
```

For a hardened install, run `npm ci --include=optional --ignore-scripts` in place of `npm install`. It installs exactly the committed `package-lock.json`, checks each package against its recorded integrity and runs no dependency install scripts, so esbuild's postinstall cannot fall back to downloading an unverified binary. esbuild, which Vitest uses, then needs its locked `@esbuild/<platform>` package: confirm it was installed into this checkout with `npm ls @esbuild/<platform>`, for example `npm ls @esbuild/linux-x64`, which must list the package rather than `(empty)`, and if it is absent, stop rather than enable install scripts. Leave `ESBUILD_BINARY_PATH` unset unless it names an esbuild binary whose source and integrity you have verified.

Then `npm link` makes the `todo` command available. It writes npm's global prefix, shown by `npm prefix -g`: there it silently replaces a global package named `todo`, and it fails with `EEXIST` if another package's `todo` command is present. Without linking, `node dist/cli.js` works in its place from the checkout only, for example `node dist/cli.js list`. From another working directory, stay in it and pass the absolute path to `dist/cli.js`, for example `node /path/to/todo/dist/cli.js list`, because the default task file and a relative `TODO_FILE` resolve against the current directory. To link without touching the global prefix, set npm's prefix to a fresh directory you own through the environment, for example `npm_config_prefix=<dir> npm link` from a POSIX shell, then run `<dir>/bin/todo` in place of `todo` (`<dir>\todo.cmd` on Windows).

## Usage

- `todo add <title...>`: add a task. The arguments are joined with single spaces and trimmed.
- `todo list`: list tasks in ascending id order, `[ ]` when open and `[x]` when done, or `No tasks.` when there are none.
- `todo done <id>`: mark a task as done. A task that is already done prints `Task <id> is already done`.
- `todo remove <id>`: remove a task. Its id is not recycled, provided commands run one at a time and nothing else edits the file.
- `todo --help`, or `todo` with no command: show the usage text.

A session in an empty directory, with `TODO_FILE` unset:

```console
$ todo add "Buy milk"
Added task 1: Buy milk
$ todo add "Call Sam"
Added task 2: Call Sam
$ todo done 1
Completed task 1
$ todo list
[x] 1 Buy milk
[ ] 2 Call Sam
$ todo remove 2
Removed task 2
$ todo list
[x] 1 Buy milk
```

Success output goes to stdout with exit code 0. Command and storage errors go to stderr with exit code 1: for example, `todo done 99` run after the session above, in the same directory, where the task file is usable and holds no task 99, prints `Error: no task with id 99`, and other messages include `Error: title is required`, `Error: id must be a positive integer` and `Error: unknown command "<name>"` followed by the usage text. A known command loads the task file first, so a storage failure such as `Error: cannot read <path>: <reason>` is reported before any argument or id error.

## Storage

Tasks are stored in `todos.json` in the current directory, created on the first change; `list` alone never creates it. Setting `TODO_FILE` to a non-empty path overrides that location. A relative path resolves against the current directory, and the directory must already exist. From a POSIX shell in an empty directory:

```console
$ TODO_FILE=tasks.json todo add "Buy milk"
Added task 1: Buy milk
$ TODO_FILE=tasks.json todo list
[ ] 1 Buy milk
```

`tasks.json`, not `todos.json`, now holds the task. PowerShell and cmd users set the variable with their shell's own syntax before running `todo`. Each save writes a temporary file beside the task file and renames it over the target, so an interrupted save never leaves a half-written task file. When commands run one at a time and nothing else edits the file, ids are never reused, and a corrupt file is reported and left untouched.

## Tests

`npm test` builds with `tsc` and then runs the Vitest suites.
