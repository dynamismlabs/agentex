import { describe, expect, it } from "vitest";
import { ClaudePlanTracker } from "../../../src/providers/claude/plan.js";
import type { StreamEvent } from "../../../src/types.js";

const base = {
  timestamp: "2026-12-08T00:00:00.000Z",
  providerType: "claude",
  sessionId: "s1",
  messageId: null,
  eventId: null,
  turnId: null,
  raw: {},
};

function call(id: string, name: string, input: Record<string, unknown>, parentToolCallId: string | null = null): StreamEvent {
  return { type: "tool_call", toolCallId: id, name, input, ...base, parentToolCallId };
}

function result(id: string, content: string, isError = false): StreamEvent {
  return { type: "tool_result", toolCallId: id, toolName: null, content, isError, exitCode: null, ...base, parentToolCallId: null };
}

/** Run calls and results through one tracker; return each plan it reported. */
function plans(tracker: ClaudePlanTracker, events: StreamEvent[]) {
  return events.flatMap((e) => {
    const plan = tracker.observe(e);
    return plan ? [plan] : [];
  });
}

describe("ClaudePlanTracker", () => {
  it("adds a task once its result names the id", () => {
    const tracker = new ClaudePlanTracker();
    const out = plans(tracker, [
      call("c1", "TaskCreate", { subject: "Run the tests", description: "all of them", activeForm: "Running the tests" }),
      result("c1", "Task #1 created successfully: Run the tests"),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      type: "plan",
      steps: [{ id: "1", title: "Run the tests", activeTitle: "Running the tests", status: "pending" }],
      explanation: null,
      eventId: "c1:plan",
      parentToolCallId: null,
    });
  });

  it("reports nothing for a call that has not returned, or that failed", () => {
    const tracker = new ClaudePlanTracker();
    expect(plans(tracker, [call("c1", "TaskCreate", { subject: "A" })])).toEqual([]);
    expect(plans(tracker, [result("c1", "<tool_use_error>nope</tool_use_error>", true)])).toEqual([]);
  });

  it("moves a step through its statuses and drops a deleted one", () => {
    const tracker = new ClaudePlanTracker();
    const out = plans(tracker, [
      call("a", "TaskCreate", { subject: "Find the bug" }), result("a", "Task #1 created successfully: Find the bug"),
      call("b", "TaskCreate", { subject: "Fix it" }), result("b", "Task #2 created successfully: Fix it"),
      call("c", "TaskUpdate", { taskId: "1", status: "in_progress" }), result("c", "Updated task #1 status"),
      call("d", "TaskUpdate", { taskId: "1", status: "completed" }), result("d", "Updated task #1 status"),
      call("e", "TaskUpdate", { taskId: "2", subject: "Fix it properly", status: "in_progress", activeForm: "Fixing it" }), result("e", "Updated task #2 subject, status"),
      call("f", "TaskUpdate", { taskId: "2", status: "deleted" }), result("f", "Updated task #2 deleted"),
    ]);
    expect(out.map((p) => p.type === "plan" && p.steps.map((s) => `${s.id}:${s.status}:${s.title}`))).toEqual([
      ["1:pending:Find the bug"],
      ["1:pending:Find the bug", "2:pending:Fix it"],
      ["1:in_progress:Find the bug", "2:pending:Fix it"],
      ["1:completed:Find the bug", "2:pending:Fix it"],
      ["1:completed:Find the bug", "2:in_progress:Fix it properly"],
      ["1:completed:Find the bug"],
    ]);
    expect(out[4]!.type === "plan" && out[4]!.steps[1]!.activeTitle).toBe("Fixing it");
  });

  it("does not report an update that changed nothing", () => {
    const tracker = new ClaudePlanTracker();
    const out = plans(tracker, [
      call("a", "TaskCreate", { subject: "A" }), result("a", "Task #1 created successfully: A"),
      call("b", "TaskUpdate", { taskId: "1", owner: "helper" }), result("b", "Updated task #1 owner"),
    ]);
    expect(out).toHaveLength(1);
  });

  it("keeps an update to a task it never saw created, so a resumed session still shows it", () => {
    const tracker = new ClaudePlanTracker();
    const out = plans(tracker, [call("a", "TaskUpdate", { taskId: "4", status: "in_progress" }), result("a", "Updated task #4 status")]);
    expect(out[0]).toMatchObject({ steps: [{ id: "4", title: "Task 4", status: "in_progress" }] });
  });

  it("rebuilds the whole list from TaskList, keeping known in-progress labels", () => {
    const tracker = new ClaudePlanTracker();
    const out = plans(tracker, [
      call("a", "TaskCreate", { subject: "Write it", activeForm: "Writing it" }), result("a", "Task #1 created successfully: Write it"),
      call("b", "TaskList", {}),
      result("b", "#1 [in_progress] Write it\n#2 [pending] Test it (helper) [blocked by #1]\n#3 [completed] Plan it"),
    ]);
    expect(out[1]).toMatchObject({
      steps: [
        { id: "1", title: "Write it", activeTitle: "Writing it", status: "in_progress" },
        { id: "2", title: "Test it", activeTitle: null, status: "pending" },
        { id: "3", title: "Plan it", status: "completed" },
      ],
    });
    expect(plans(tracker, [call("c", "TaskList", {}), result("c", "No tasks found")])[0]).toMatchObject({ steps: [] });
  });

  it("ignores a TaskList result it cannot read", () => {
    const tracker = new ClaudePlanTracker();
    expect(plans(tracker, [call("a", "TaskList", {}), result("a", "something else entirely")])).toEqual([]);
  });

  it("takes TodoWrite's whole list from the agent, but not a subagent's private list", () => {
    const tracker = new ClaudePlanTracker();
    const todos = [
      { content: "Read the code", status: "completed", activeForm: "Reading the code" },
      { content: "Change it", status: "in_progress", activeForm: "Changing it" },
    ];
    expect(plans(tracker, [call("a", "TodoWrite", { todos }, "toolu_parent"), result("a", "ok")])).toEqual([]);
    const out = plans(tracker, [call("b", "TodoWrite", { todos }), result("b", "Todos have been modified successfully")]);
    expect(out[0]).toMatchObject({
      steps: [
        { id: "1", title: "Read the code", activeTitle: "Reading the code", status: "completed" },
        { id: "2", title: "Change it", activeTitle: "Changing it", status: "in_progress" },
      ],
    });
  });

  it("counts a subagent's TaskUpdate, since Tasks are one list shared by the session", () => {
    const tracker = new ClaudePlanTracker();
    plans(tracker, [call("a", "TaskCreate", { subject: "Review" }), result("a", "Task #1 created successfully: Review")]);
    const out = plans(tracker, [call("b", "TaskUpdate", { taskId: "1", status: "completed" }, "toolu_reviewer"), result("b", "Updated task #1 status")]);
    expect(out[0]).toMatchObject({ steps: [{ id: "1", status: "completed" }], parentToolCallId: null });
  });

  it("leaves other tools alone", () => {
    const tracker = new ClaudePlanTracker();
    expect(plans(tracker, [call("a", "Bash", { command: "ls" }), result("a", "Task #1 created successfully")])).toEqual([]);
  });
});
