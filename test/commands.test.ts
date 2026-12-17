import { describe, it, expect } from "vitest";
import { commands, type CommandResult, type Task, type TodoData } from "../src/commands.js";

const NOW = "2026-12-16T21:31:00.000Z";

/** Id arguments that `done` and `remove` must reject, each labelled for the test name. */
const INVALID_IDS: [label: string, args: string[]][] = [
  ["no id", []],
  ["abc", ["abc"]],
  ["1.5", ["1.5"]],
  ["0", ["0"]],
  ["-1", ["-1"]],
  ["01", ["01"]],
  ["+1", ["+1"]],
  ["1e3", ["1e3"]],
  ["two ids", ["1", "2"]],
  ["unsafe 9007199254740992", ["9007199254740992"]],
];

/** Ids that pass the id rule but name no task in the fixture, including the largest safe integer. */
const UNKNOWN_IDS = ["99", "9007199254740991"];

function task(id: number, title: string, done: boolean, createdAt = "2026-01-01T00:00:00.000Z"): Task {
  return { id, title, done, createdAt };
}

/** Deep-freezes `data`. ES modules run in strict mode, so any mutation by a command throws and fails the test. */
function frozen(data: TodoData): TodoData {
  data.tasks.forEach((t) => Object.freeze(t));
  Object.freeze(data.tasks);
  return Object.freeze(data);
}

function fixtureData(): TodoData {
  return { nextId: 3, tasks: [task(1, "Buy milk", true), task(2, "Call Sam", false)] };
}

function fixture(): TodoData {
  return frozen(fixtureData());
}

function success(result: CommandResult): Extract<CommandResult, { ok: true }> {
  if (!result.ok) throw new Error("expected ok result, got: " + result.error);
  return result;
}

describe("add", () => {
  it("joins arguments with single spaces and trims the title", () => {
    const joined = success(commands.add(fixture(), ["  Buy", "milk  "], NOW));
    expect(joined.data.tasks.at(-1)?.title).toBe("Buy milk");
    expect(joined.output).toBe("Added task 3: Buy milk");

    const kept = success(commands.add(fixture(), ["Buy  milk"], NOW));
    expect(kept.data.tasks.at(-1)?.title).toBe("Buy  milk");
    expect(kept.output).toBe("Added task 3: Buy  milk");
  });

  it("assigns nextId as the id and increments nextId", () => {
    const result = success(commands.add(fixture(), ["Water plants"], NOW));
    expect(result.data.tasks.map((t) => t.id)).toEqual([1, 2, 3]);
    expect(result.data.nextId).toBe(4);
  });

  it("creates an undone task stamped with now", () => {
    const result = success(commands.add(fixture(), ["Water plants"], NOW));
    expect(result.changed).toBe(true);
    expect(result.data.tasks.at(-1)).toEqual(task(3, "Water plants", false, NOW));
  });

  it("never reuses the id of a removed highest-id task", () => {
    const removed = success(commands.remove(fixture(), ["2"], NOW));
    const added = success(commands.add(frozen(removed.data), ["Again"], NOW));
    expect(added.output).toBe("Added task 3: Again");
    expect(added.data.tasks.map((t) => t.id)).toEqual([1, 3]);
    expect(added.data.nextId).toBe(4);
  });

  it.each<[label: string, args: string[]]>([
    ["no arguments", []],
    ["spaces only", ["   "]],
    ["empty and space", ["", " "]],
  ])("rejects an empty or whitespace-only title: %s", (_label, args) => {
    expect(commands.add(fixture(), args, NOW)).toEqual({ ok: false, error: "title is required" });
  });

  it("allocates the last safe id and then reports exhaustion", () => {
    const last = success(commands.add(frozen({ nextId: 9007199254740990, tasks: [] }), ["Last"], NOW));
    expect(last.data).toEqual({ nextId: 9007199254740991, tasks: [task(9007199254740990, "Last", false, NOW)] });

    expect(commands.add(frozen(last.data), ["One more"], NOW)).toEqual({
      ok: false,
      error: "no more task ids available",
    });
  });

  it("checks the title before exhaustion", () => {
    const data = frozen({ nextId: Number.MAX_SAFE_INTEGER, tasks: [] });
    expect(commands.add(data, ["  "], NOW)).toEqual({ ok: false, error: "title is required" });
  });
});

describe("list", () => {
  it("prints tasks in ascending id order", () => {
    const data = frozen({
      nextId: 4,
      tasks: [task(3, "Water plants", false), task(1, "Buy milk", false), task(2, "Call Sam", true)],
    });
    const result = success(commands.list(data, [], NOW));
    expect(result.output).toBe("[ ] 1 Buy milk\n[x] 2 Call Sam\n[ ] 3 Water plants");
    expect(data.tasks.map((t) => t.id)).toEqual([3, 1, 2]);
  });

  it("prints No tasks. when there are none", () => {
    const result = success(commands.list(frozen({ nextId: 1, tasks: [] }), [], NOW));
    expect(result.output).toBe("No tasks.");
  });

  it("renders line breaks in titles as single spaces", () => {
    const titles = ["Buy\r\nmilk", "a\rb", "c\nd"];
    const data = frozen({ nextId: 4, tasks: titles.map((title, i) => task(i + 1, title, false)) });
    const result = success(commands.list(data, [], NOW));
    expect(result.output).toBe("[ ] 1 Buy milk\n[ ] 2 a b\n[ ] 3 c d");
    expect(result.data.tasks.map((t) => t.title)).toEqual(titles);
    expect(data.tasks.map((t) => t.title)).toEqual(titles);
  });

  it("ignores extra arguments and never changes data", () => {
    const data = fixture();
    const result = success(commands.list(data, ["extra"], NOW));
    expect(result.changed).toBe(false);
    expect(result.data).toEqual(data);
    expect(result.output).toBe("[x] 1 Buy milk\n[ ] 2 Call Sam");
  });
});

describe("done", () => {
  it("marks an undone task done", () => {
    const data = fixture();
    const result = success(commands.done(data, ["2"], NOW));
    expect(result.output).toBe("Completed task 2");
    expect(result.changed).toBe(true);
    expect(result.data).toEqual({ nextId: 3, tasks: [task(1, "Buy milk", true), task(2, "Call Sam", true)] });
    expect(data.tasks[1]?.done).toBe(false);
  });

  it("reports an already done task without changing it", () => {
    const data = fixture();
    const result = success(commands.done(data, ["1"], NOW));
    expect(result.output).toBe("Task 1 is already done");
    expect(result.changed).toBe(false);
    expect(result.data).toEqual(data);
  });

  it.each(INVALID_IDS)("rejects an invalid id: %s", (_label, args) => {
    expect(commands.done(fixture(), args, NOW)).toEqual({ ok: false, error: "id must be a positive integer" });
  });

  it.each(UNKNOWN_IDS)("rejects an unknown id: %s", (id) => {
    expect(commands.done(fixture(), [id], NOW)).toEqual({ ok: false, error: `no task with id ${id}` });
  });
});

describe("remove", () => {
  it("removes the task and keeps nextId", () => {
    const result = success(commands.remove(fixture(), ["2"], NOW));
    expect(result.output).toBe("Removed task 2");
    expect(result.changed).toBe(true);
    expect(result.data).toEqual({ nextId: 3, tasks: [task(1, "Buy milk", true)] });
  });

  it.each(INVALID_IDS)("rejects an invalid id: %s", (_label, args) => {
    expect(commands.remove(fixture(), args, NOW)).toEqual({ ok: false, error: "id must be a positive integer" });
  });

  it.each(UNKNOWN_IDS)("rejects an unknown id: %s", (id) => {
    expect(commands.remove(fixture(), [id], NOW)).toEqual({ ok: false, error: `no task with id ${id}` });
  });
});

describe("commands table", () => {
  it("exposes exactly the four commands", () => {
    // cli dispatches on Object.hasOwn(commands, name), so any extra key would become a command.
    expect(Object.keys(commands).sort()).toEqual(["add", "done", "list", "remove"]);
  });

  it.each<[name: keyof typeof commands, args: string[]]>([
    ["add", ["Water", "plants"]],
    ["list", []],
    ["done", ["2"]],
    ["remove", ["1"]],
  ])("%s never mutates its input", (name, args) => {
    const data = fixtureData();
    const snapshot = structuredClone(data);
    success(commands[name](frozen(data), Object.freeze([...args]), NOW));
    expect(data).toEqual(snapshot);
  });
});
