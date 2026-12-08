import { describe, expect, it } from "vitest";
import { createWholeListPlanTracker, normalizePlanStepStatus, planStepsFromTodos } from "../../src/utils/plan.js";
import type { StreamEvent } from "../../src/types.js";

describe("normalizePlanStepStatus", () => {
  it.each([
    ["pending", "pending"], ["in_progress", "in_progress"], ["inProgress", "in_progress"],
    ["completed", "completed"], ["cancelled", "cancelled"], ["canceled", "cancelled"],
  ])("%s → %s", (raw, expected) => {
    expect(normalizePlanStepStatus(raw)).toBe(expected);
  });

  it("is null for what it does not model", () => {
    expect(normalizePlanStepStatus("deleted")).toBeNull();
    expect(normalizePlanStepStatus(3)).toBeNull();
  });
});

describe("planStepsFromTodos", () => {
  it("reads OpenCode's todowrite list", () => {
    expect(planStepsFromTodos([
      { content: "Ask a helper for a word", status: "in_progress" },
      { content: "Reply with the word", status: "pending", id: "t2" },
    ])).toEqual([
      { id: "1", title: "Ask a helper for a word", activeTitle: null, status: "in_progress" },
      { id: "t2", title: "Reply with the word", activeTitle: null, status: "pending" },
    ]);
  });

  it("reads Codex's update_plan list", () => {
    expect(planStepsFromTodos([{ step: "Find it", status: "completed" }, { step: "Fix it", status: "inProgress" }]))
      .toMatchObject([{ title: "Find it", status: "completed" }, { title: "Fix it", status: "in_progress" }]);
  });

  it("reads codex exec's todo_list items", () => {
    expect(planStepsFromTodos([{ text: "Record the plan", completed: true }, { text: "Reply", completed: false }]))
      .toMatchObject([{ title: "Record the plan", status: "completed" }, { title: "Reply", status: "pending" }]);
  });

  it("drops untitled items and reads an unknown status as pending", () => {
    expect(planStepsFromTodos([{ status: "pending" }, { content: "Keep", status: "weird" }]))
      .toEqual([{ id: "2", title: "Keep", activeTitle: null, status: "pending" }]);
  });

  it("is null for something that is not a list", () => {
    expect(planStepsFromTodos({ todos: [] })).toBeNull();
  });
});

describe("createWholeListPlanTracker", () => {
  const base = { timestamp: "t", providerType: "opencode", sessionId: "s", messageId: null, eventId: null, turnId: null };
  const call = (id: string, todos: unknown, parentToolCallId: string | null = null): StreamEvent =>
    ({ type: "tool_call", toolCallId: id, name: "todowrite", input: { todos }, ...base, parentToolCallId, raw: {} });
  const result = (id: string, raw: Record<string, unknown> = {}, isError = false): StreamEvent =>
    ({ type: "tool_result", toolCallId: id, toolName: "todowrite", content: "Todos updated", isError, exitCode: null, ...base, parentToolCallId: null, raw });

  it("reports the list once the call succeeds, preferring the list the provider confirmed", () => {
    const track = createWholeListPlanTracker(new Set(["todowrite"]));
    expect(track(call("c1", [{ content: "A", status: "pending" }]))).toBeNull();
    const plan = track(result("c1", { data: { metadata: { todos: [{ content: "A", status: "in_progress" }] } } }));
    expect(plan).toMatchObject({ type: "plan", steps: [{ title: "A", status: "in_progress" }], eventId: "c1:plan" });
  });

  it("skips failed calls, unchanged lists and a subagent's own list", () => {
    const track = createWholeListPlanTracker(new Set(["todowrite"]));
    track(call("c1", [{ content: "A", status: "pending" }]));
    expect(track(result("c1", {}, true))).toBeNull();
    track(call("c2", [{ content: "A", status: "pending" }]));
    expect(track(result("c2"))).not.toBeNull();
    track(call("c3", [{ content: "A", status: "pending" }]));
    expect(track(result("c3"))).toBeNull();
    track(call("c4", [{ content: "B", status: "pending" }], "parent"));
    expect(track(result("c4"))).toBeNull();
  });

  it("reads a finished part with no call before it, as opencode run sends one", () => {
    const track = createWholeListPlanTracker(new Set(["todowrite"]));
    const part = (todos: unknown) => ({ part: { tool: "todowrite", state: {
      status: "completed", input: { todos }, metadata: { metadata: { todos } },
    } } });
    expect(track(result("r1", part([{ content: "A", status: "in_progress" }])))).toMatchObject({
      type: "plan", steps: [{ title: "A", status: "in_progress" }], eventId: "r1:plan",
    });
    // Another tool's result, or a subagent's own list, is not the plan.
    expect(track({ ...result("r2", part([{ content: "B", status: "pending" }])), toolName: "read" } as StreamEvent)).toBeNull();
    expect(track({ ...result("r3", part([{ content: "B", status: "pending" }])), parentToolCallId: "parent" } as StreamEvent)).toBeNull();
  });
});
