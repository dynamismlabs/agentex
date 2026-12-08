import type { PlanStep, ProviderConfig, StreamEvent } from "../../types.js";
import { normalizePlanStepStatus, planEvent, planStepsFromTodos, samePlan } from "../../utils/plan.js";

/** Calls waiting for their result. Calls and results are adjacent, so a small window is plenty. */
const MAX_PENDING = 256;

interface PendingCall {
  name: string;
  input: Record<string, unknown>;
  parentToolCallId: string | null;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function idOf(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  const raw = text(value);
  return raw ? raw.replace(/^#/, "") : null;
}

/** `#3 [in_progress] Run the tests (owner) [blocked by #1, #2]` → step. */
const TASK_LIST_LINE = /^#(\S+)\s+\[([^\]]+)\]\s+(.*?)(?:\s+\([^()]*\))?(?:\s+\[blocked by [^\]]*\])?\s*$/;

/**
 * Rebuilds Claude's plan from its to-do tools and reports each change as one
 * `plan` event carrying the whole list.
 *
 * Claude Code has two generations of to-do tool. Current builds ship Tasks:
 * `TaskCreate` adds one task (its id arrives only in the result, "Task #3
 * created successfully"), `TaskUpdate` changes one by id, and `TaskList` prints
 * the whole list. Older builds ship `TodoWrite`, which sends the whole list on
 * every call. Both are tool calls on the stream, so the list exists only if
 * something follows the calls in order: this does, per session.
 *
 * A change is reported when the call's result arrives, so a refused or failed
 * call never shows a step the agent does not have. Tasks are one list shared
 * by the session and the subagents it starts, so a subagent's TaskUpdate moves
 * the same list; a subagent's own TodoWrite list is private and not reported.
 *
 * A session that resumes mid-plan knows only what it sees from then on. An
 * update to a task it never saw created keeps the step, titled by the update
 * when it names one, and the next `TaskList` result restores the whole list.
 */
export class ClaudePlanTracker {
  private steps: PlanStep[] = [];
  private readonly pending = new Map<string, PendingCall>();

  /** Feed every event in order. Returns a `plan` event to emit right after this one, or null. */
  observe(event: StreamEvent): Extract<StreamEvent, { type: "plan" }> | null {
    if (event.type === "tool_call") {
      if (!event.toolCallId || !PLAN_TOOLS.has(event.name)) return null;
      if (this.pending.size >= MAX_PENDING) {
        const oldest = this.pending.keys().next().value;
        if (oldest !== undefined) this.pending.delete(oldest);
      }
      this.pending.set(event.toolCallId, {
        name: event.name,
        input: record(event.input),
        parentToolCallId: event.parentToolCallId,
      });
      return null;
    }
    if (event.type !== "tool_result" || !event.toolCallId) return null;
    const call = this.pending.get(event.toolCallId);
    if (!call) return null;
    this.pending.delete(event.toolCallId);
    if (event.isError) return null;

    const next = this.apply(call, event.content);
    if (!next || samePlan(next, this.steps)) return null;
    this.steps = next;
    return planEvent(this.steps, null, {
      timestamp: event.timestamp,
      providerType: event.providerType,
      sessionId: event.sessionId,
      messageId: event.messageId,
      eventId: `${event.toolCallId}:plan`,
      turnId: event.turnId,
      // The list belongs to the session, whichever agent moved it.
      parentToolCallId: null,
      raw: { tool: call.name, toolCallId: event.toolCallId, input: call.input },
    });
  }

  private apply(call: PendingCall, result: string): PlanStep[] | null {
    switch (call.name) {
      case "TaskCreate": {
        const id = /Task #(\S+?)[:\s]/.exec(`${result} `)?.[1] ?? null;
        const title = text(call.input["subject"]);
        if (!id || !title) return null;
        return [
          ...this.steps.filter((step) => step.id !== id),
          { id, title, activeTitle: text(call.input["activeForm"]), status: "pending" },
        ];
      }
      case "TaskUpdate": {
        const id = idOf(call.input["taskId"]) ?? idOf(call.input["task_id"]) ?? idOf(call.input["id"]);
        if (!id) return null;
        if (call.input["status"] === "deleted") return this.steps.filter((step) => step.id !== id);
        const status = normalizePlanStepStatus(call.input["status"]);
        const title = text(call.input["subject"]);
        const activeTitle = text(call.input["activeForm"]);
        const known = this.steps.find((step) => step.id === id);
        if (!known) {
          return [...this.steps, { id, title: title ?? `Task ${id}`, activeTitle, status: status ?? "pending" }];
        }
        return this.steps.map((step) => step.id !== id ? step : {
          ...step,
          title: title ?? step.title,
          activeTitle: activeTitle ?? step.activeTitle,
          status: status ?? step.status,
        });
      }
      case "TaskList": {
        if (/^\s*No tasks found/.test(result)) return [];
        const steps: PlanStep[] = [];
        for (const line of result.split(/\r?\n/)) {
          const match = TASK_LIST_LINE.exec(line.trim());
          if (!match) continue;
          const [, id, rawStatus, title] = match;
          if (!id || !title) continue;
          const known = this.steps.find((step) => step.id === id);
          steps.push({
            id,
            title,
            activeTitle: known?.activeTitle ?? null,
            status: normalizePlanStepStatus(rawStatus) ?? known?.status ?? "pending",
          });
        }
        // A result this version cannot read says nothing about the list.
        return steps.length > 0 ? steps : null;
      }
      case "TodoWrite": {
        // A subagent's TodoWrite list is its own, not the session's plan.
        if (call.parentToolCallId) return null;
        return planStepsFromTodos(call.input["todos"]);
      }
      default:
        return null;
    }
  }
}

const PLAN_TOOLS = new Set(["TaskCreate", "TaskUpdate", "TaskList", "TodoWrite"]);

/**
 * Turn on Claude Code's plan tools for `planTools`. Claude Code ships them
 * switched off for current models (on for older models and some app modes);
 * `CLAUDE_CODE_ENABLE_TODO_TOOLS` turns them on. Verified on 2.1.337: the
 * session gains TaskCreate, TaskGet, TaskList and TaskUpdate.
 */
export function applyClaudePlanTools(env: Record<string, string>, config: Pick<ProviderConfig, "planTools">): void {
  if (config.planTools) env["CLAUDE_CODE_ENABLE_TODO_TOOLS"] = "1";
}
