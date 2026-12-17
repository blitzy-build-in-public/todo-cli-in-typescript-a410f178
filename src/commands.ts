/** A stored task. `id` is a positive integer, never reused while commands run one at a time and nothing else
 * edits the file; `createdAt` is an ISO 8601 UTC timestamp. */
export interface Task { id: number; title: string; done: boolean; createdAt: string }

/** The task file's contents. `nextId` is the next id to allocate and is greater than every stored task id. */
export interface TodoData { nextId: number; tasks: Task[] }

/** The outcome of a command. On success, `output` is the message without a trailing newline and `changed` tells
 * the caller to save `data`. On failure, `error` is the message without the `Error: ` prefix. */
export type CommandResult =
  | { ok: true; data: TodoData; changed: boolean; output: string }
  | { ok: false; error: string };

/** A pure command. It never mutates `data` or `args`; `now` is an ISO 8601 UTC timestamp, used only by `add`. */
export type Command = (data: TodoData, args: readonly string[], now: string) => CommandResult;

type TaskLookup = { ok: true; task: Task } | { ok: false; error: string };

function add(data: TodoData, args: readonly string[], now: string): CommandResult {
  const title = args.join(" ").trim();
  if (title === "") return { ok: false, error: "title is required" };
  // Allocation stops here: the highest id ever issued is 9007199254740990 and the highest stored nextId is
  // 9007199254740991, both safe integers that load accepts, so no file is written that load would reject
  // and no id can wrap around to an earlier one.
  if (data.nextId === Number.MAX_SAFE_INTEGER) return { ok: false, error: "no more task ids available" };
  const task: Task = { id: data.nextId, title, done: false, createdAt: now };
  return {
    ok: true,
    data: { nextId: data.nextId + 1, tasks: [...data.tasks, task] },
    changed: true,
    output: `Added task ${task.id}: ${title}`,
  };
}

function list(data: TodoData): CommandResult {
  const lines = [...data.tasks]
    .sort((a, b) => a.id - b.id)
    .map((t) => `${t.done ? "[x]" : "[ ]"} ${t.id} ${t.title.replace(/\r\n|\r|\n/g, " ")}`);
  return { ok: true, data, changed: false, output: lines.length === 0 ? "No tasks." : lines.join("\n") };
}

function parseId(args: readonly string[]): number | undefined {
  const [raw] = args;
  if (args.length !== 1 || raw === undefined || !/^[1-9][0-9]*$/.test(raw)) return undefined;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : undefined;
}

function findTask(data: TodoData, args: readonly string[]): TaskLookup {
  const id = parseId(args);
  if (id === undefined) return { ok: false, error: "id must be a positive integer" };
  const task = data.tasks.find((t) => t.id === id);
  return task === undefined ? { ok: false, error: `no task with id ${id}` } : { ok: true, task };
}

function done(data: TodoData, args: readonly string[]): CommandResult {
  const found = findTask(data, args);
  if (!found.ok) return found;
  const { id } = found.task;
  if (found.task.done) return { ok: true, data, changed: false, output: `Task ${id} is already done` };
  const tasks = data.tasks.map((t) => (t.id === id ? { ...t, done: true } : t));
  return { ok: true, data: { nextId: data.nextId, tasks }, changed: true, output: `Completed task ${id}` };
}

function remove(data: TodoData, args: readonly string[]): CommandResult {
  const found = findTask(data, args);
  if (!found.ok) return found;
  const { id } = found.task;
  const tasks = data.tasks.filter((t) => t.id !== id);
  return { ok: true, data: { nextId: data.nextId, tasks }, changed: true, output: `Removed task ${id}` };
}

/** The command table, keyed by command name. Errors: `add` reports `title is required` or `no more task ids available`;
 * `done` and `remove` report `id must be a positive integer` or `no task with id <id>`. */
export const commands: Readonly<Record<"add" | "list" | "done" | "remove", Command>> = Object.freeze({
  add,
  list,
  done,
  remove,
});
