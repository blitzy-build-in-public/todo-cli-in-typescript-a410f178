import { describe, it, expect } from "vitest";
import { commands, type CommandResult, type Task, type TodoData } from "../src/commands.js";

const NOW = "2026-12-16T21:31:00.000Z";

/** Id arguments that `done` and `remove` must reject, each labelled for the test name. */
const INVALID_IDS: readonly (readonly [label: string, args: readonly string[]])[] = [
  ["no id", []],
  ["abc", ["abc"]],
  ["1.5", ["1.5"]],
  ["0", ["0"]],
  ["-1", ["-1"]],
  ["01", ["01"]],
  ["+1", ["+1"]],
  ["1e3", ["1e3"]],
  ["leading space", [" 1"]],
  ["trailing space", ["1 "]],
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

  it("assigns nextId as the id, appends an undone task stamped with now and increments nextId", () => {
    expect(commands.add(fixture(), ["Water plants"], NOW)).toEqual({
      ok: true,
      data: {
        nextId: 4,
        tasks: [task(1, "Buy milk", true), task(2, "Call Sam", false), task(3, "Water plants", false, NOW)],
      },
      changed: true,
      output: "Added task 3: Water plants",
    });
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
    expect(last).toEqual({
      ok: true,
      data: { nextId: 9007199254740991, tasks: [task(9007199254740990, "Last", false, NOW)] },
      changed: true,
      output: "Added task 9007199254740990: Last",
    });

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
    const expected: TodoData = {
      nextId: 11,
      tasks: [task(10, "Buy milk", false), task(2, "Water plants", false), task(3, "Call Sam", true)],
    };
    const data = frozen(structuredClone(expected));
    expect(commands.list(data, [], NOW)).toEqual({
      ok: true,
      data: expected,
      changed: false,
      output: "[ ] 2 Water plants\n[x] 3 Call Sam\n[ ] 10 Buy milk",
    });
    expect(data.tasks.map((t) => t.id)).toEqual([10, 2, 3]);
  });

  it("prints No tasks. when there are none", () => {
    const data = frozen({ nextId: 4, tasks: [] });
    expect(commands.list(data, [], NOW)).toEqual({
      ok: true,
      data: { nextId: 4, tasks: [] },
      changed: false,
      output: "No tasks.",
    });
  });

  it("renders line breaks in titles as single spaces", () => {
    const titles = ["Buy\r\nmilk\r\nnow", "a\rb\rc", "c\nd\ne", "x\n\ny", "Call  Sam", "Pay\tbills"];
    const expected: TodoData = { nextId: 7, tasks: titles.map((title, i) => task(i + 1, title, false)) };
    const data = frozen(structuredClone(expected));
    expect(commands.list(data, [], NOW)).toEqual({
      ok: true,
      data: expected,
      changed: false,
      output: "[ ] 1 Buy milk now\n[ ] 2 a b c\n[ ] 3 c d e\n[ ] 4 x  y\n[ ] 5 Call  Sam\n[ ] 6 Pay\tbills",
    });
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
    const data = frozen({
      nextId: 9,
      tasks: [task(7, "Water plants", false), task(3, "Call Sam", false), task(5, "Buy milk", true)],
    });
    const result = success(commands.done(data, ["3"], NOW));
    expect(result).toEqual({
      ok: true,
      data: {
        nextId: 9,
        tasks: [task(7, "Water plants", false), task(3, "Call Sam", true), task(5, "Buy milk", true)],
      },
      changed: true,
      output: "Completed task 3",
    });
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
    expect(commands.done(fixture(), Object.freeze([...args]), NOW)).toEqual({
      ok: false,
      error: "id must be a positive integer",
    });
  });

  it.each(UNKNOWN_IDS)("rejects an unknown id: %s", (id) => {
    expect(commands.done(fixture(), [id], NOW)).toEqual({ ok: false, error: `no task with id ${id}` });
  });
});

describe("remove", () => {
  it("removes the task and keeps nextId", () => {
    const data = frozen({
      nextId: 9,
      tasks: [task(7, "Water plants", false), task(3, "Call Sam", false), task(5, "Buy milk", true)],
    });
    const result = success(commands.remove(data, ["3"], NOW));
    expect(result).toEqual({
      ok: true,
      data: { nextId: 9, tasks: [task(7, "Water plants", false), task(5, "Buy milk", true)] },
      changed: true,
      output: "Removed task 3",
    });
  });

  it.each(INVALID_IDS)("rejects an invalid id: %s", (_label, args) => {
    expect(commands.remove(fixture(), Object.freeze([...args]), NOW)).toEqual({
      ok: false,
      error: "id must be a positive integer",
    });
  });

  it.each(UNKNOWN_IDS)("rejects an unknown id: %s", (id) => {
    expect(commands.remove(fixture(), [id], NOW)).toEqual({ ok: false, error: `no task with id ${id}` });
  });
});

describe("commands table", () => {
  it("exposes exactly the four commands", () => {
    // cli dispatches on Object.hasOwn(commands, name), so any extra own key, enumerable or not, would become a command.
    expect(Object.getOwnPropertyNames(commands).sort()).toEqual(["add", "done", "list", "remove"]);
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
