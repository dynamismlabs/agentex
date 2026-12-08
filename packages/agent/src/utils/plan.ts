import type { BaseStreamEventFields, PlanStep, PlanStepStatus, StreamEvent } from "../types.js";

/**
 * A provider's step status in the neutral vocabulary, or null for a value this
 * version does not model. Covers Claude (`in_progress`), Codex (`inProgress`)
 * and OpenCode (`cancelled`) spellings.
 */
export function normalizePlanStepStatus(value: unknown): PlanStepStatus | null {
  if (typeof value !== "string") return null;
  switch (value.replace(/[\s_-]/g, "").toLowerCase()) {
    case "pending":
    case "todo":
    case "notstarted":
      return "pending";
    case "inprogress":
    case "active":
    case "running":
      return "in_progress";
    case "completed":
    case "complete":
    case "done":
      return "completed";
    case "cancelled":
    case "canceled":
    case "skipped":
      return "cancelled";
    default:
      return null;
  }
}

/** A `plan` event for `steps`, sharing the triggering event's base fields. */
export function planEvent(
  steps: PlanStep[],
  explanation: string | null,
  base: BaseStreamEventFields,
): Extract<StreamEvent, { type: "plan" }> {
  return { type: "plan", steps: steps.map((step) => ({ ...step })), explanation, ...base };
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Steps from a whole-list payload: OpenCode's `todowrite` `todos`
 * (`content`/`status`/`id`) and Claude's older `TodoWrite` (`content`/
 * `status`/`activeForm`). Items without text are dropped; an unknown status
 * reads as pending rather than dropping the step.
 */
export function planStepsFromTodos(todos: unknown): PlanStep[] | null {
  if (!Array.isArray(todos)) return null;
  const steps: PlanStep[] = [];
  todos.forEach((item, index) => {
    const todo = record(item);
    const title = text(todo?.["content"]) ?? text(todo?.["title"]) ?? text(todo?.["text"]) ?? text(todo?.["step"]);
    if (!todo || !title) return;
    const completed = todo["completed"] === true ? "completed" : null;
    steps.push({
      id: text(todo["id"]) ?? String(index + 1),
      title,
      activeTitle: text(todo["activeForm"]) ?? text(todo["active_form"]),
      status: normalizePlanStepStatus(todo["status"]) ?? completed ?? "pending",
    });
  });
  return steps;
}

/** Whether two step lists say the same thing, so an unchanged list is not re-reported. */
export function samePlan(a: readonly PlanStep[], b: readonly PlanStep[]): boolean {
  return a.length === b.length && a.every((step, i) => {
    const other = b[i]!;
    return step.id === other.id && step.title === other.title
      && step.activeTitle === other.activeTitle && step.status === other.status;
  });
}

/**
 * Plan tracking for whole-list tools (OpenCode's `todowrite`): each call's
 * `todos` is the entire list. Feed every event in order; returns the `plan`
 * event to emit after a successful call that changed the list, else null.
 *
 * Reads the list the provider confirmed when present, else the call's own
 * input. A subagent's list (`parentToolCallId` set) is its own, not the
 * session's plan.
 *
 * Two shapes, both verified on OpenCode 2.4.1. The server's event feed sends
 * the call, then a success record with `data.metadata.todos`. `opencode run
 * --format json` sends one finished `tool_use` part only, with the call's
 * input and the confirmed list both under `part.state`, so a result with no
 * call before it is read from there.
 */
export function createWholeListPlanTracker(
  toolNames: ReadonlySet<string>,
): (event: StreamEvent) => Extract<StreamEvent, { type: "plan" }> | null {
  const inputs = new Map<string, unknown>();
  let current: PlanStep[] = [];
  return (event) => {
    if (event.type === "tool_call") {
      if (event.toolCallId && toolNames.has(event.name) && !event.parentToolCallId) {
        if (inputs.size >= 256) {
          const oldest = inputs.keys().next().value;
          if (oldest !== undefined) inputs.delete(oldest);
        }
        inputs.set(event.toolCallId, record(event.input)?.["todos"]);
      }
      return null;
    }
    if (event.type !== "tool_result" || !event.toolCallId) return null;
    const seen = inputs.has(event.toolCallId);
    // A finished part with no call before it (`opencode run`).
    const finishedOnly = !seen && !!event.toolName && toolNames.has(event.toolName) && !event.parentToolCallId;
    if (!seen && !finishedOnly) return null;
    const state = record(record(record(event.raw)?.["part"])?.["state"]);
    const input = seen ? inputs.get(event.toolCallId) : record(state?.["input"])?.["todos"];
    inputs.delete(event.toolCallId);
    if (event.isError) return null;
    const stateMeta = record(state?.["metadata"]);
    const confirmed = record(record(record(event.raw)?.["data"])?.["metadata"])?.["todos"]
      ?? record(stateMeta?.["metadata"])?.["todos"]
      ?? stateMeta?.["todos"];
    const steps = planStepsFromTodos(confirmed ?? input);
    if (!steps || samePlan(steps, current)) return null;
    current = steps;
    return planEvent(steps, null, {
      timestamp: event.timestamp,
      providerType: event.providerType,
      sessionId: event.sessionId,
      messageId: event.messageId,
      eventId: `${event.toolCallId}:plan`,
      turnId: event.turnId,
      parentToolCallId: null,
      raw: { toolCallId: event.toolCallId, todos: confirmed ?? input ?? null },
    });
  };
}
