import type { BackgroundTaskStatus, BaseStreamEventFields, StreamEvent } from "../../types.js";

type BackgroundTaskEvent = Extract<StreamEvent, { type: "background_task" }>;

function rec(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function jobStatus(value: unknown): BackgroundTaskStatus | null {
  switch (typeof value === "string" ? value.toLowerCase() : "") {
    case "pending":
    case "queued":
      return "pending";
    case "running":
    case "busy":
      return "running";
    case "completed":
    case "complete":
    case "succeeded":
    case "idle":
      return "completed";
    case "failed":
    case "error":
      return "failed";
    case "cancelled":
    case "canceled":
    case "interrupted":
    case "aborted":
    case "stopped":
      return "stopped";
    default:
      return null;
  }
}

const TERMINAL = new Set<BackgroundTaskStatus>(["completed", "failed", "stopped"]);

/** `<background-result kind="subagent" sessionID="…" state="…" description="…">text</background-result>` */
const BACKGROUND_RESULT = /<background-result\b([^>]*)>([\s\S]*?)<\/background-result>/g;

function attributes(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of raw.matchAll(/([A-Za-z_][\w-]*)="([^"]*)"/g)) out[match[1]!] = match[2]!;
  return out;
}

/**
 * Follows the subagents of one OpenCode 2 session and reports them as
 * `background_task` events.
 *
 * OpenCode 2's `subagent` tool returns at once with the child's session id and
 * runs the child in the background ("Subagents always run in the background",
 * 2.4.1). What follows is all on the server's shared event feed, verified
 * against a live 2.4.1 run:
 *
 * - `session.created` for the child, with `parentID` naming the session that
 *   started it.
 * - `session.tool.progress` on the launching call, whose `metadata.sessionID`
 *   names the child: the link between the call and the child's events.
 * - `experimental.job.updated` with `info.kind: "subagent"`, `info.id` /
 *   `info.childSessionID`, `info.sessionID` (the parent) and `info.status`
 *   (`running`, then `completed`): the lifecycle.
 * - The child's own steps, as ordinary events under the child's session id.
 * - A synthetic inbox item on the parent carrying `<background-result
 *   kind="subagent" sessionID=… state=…>text</background-result>` each time
 *   the child goes idle: the delivery, and the only record with the result.
 *
 * Task ids are the child's session id, so a follow-up to the same child (the
 * tool accepts a `sessionID` to continue one) reports as the same task again.
 */
export class OpenCodeSubagentTracker {
  /** Child session → the session that started it. */
  private readonly parents = new Map<string, string>();
  /** Child session → the tool call that started it. */
  private readonly launches = new Map<string, string>();
  /** Last status reported per task, to tell a first edge and a re-run from progress. */
  private readonly statuses = new Map<string, BackgroundTaskStatus | null>();

  constructor(private readonly rootSessionId: () => string | null) {}

  /** Whether `sessionId` is the root session or one of its (transitive) subagents. */
  owns(sessionId: string | null): boolean {
    return !!sessionId && (sessionId === this.rootSessionId() || this.parents.has(sessionId));
  }

  /** Whether `sessionId` is a subagent of this session. */
  isChild(sessionId: string | null): boolean {
    return !!sessionId && this.parents.has(sessionId);
  }

  /** The tool call that started this child, so its own steps nest under it. Null until known. */
  launchingCall(childSessionId: string): string | null {
    return this.launches.get(childSessionId) ?? null;
  }

  /** `session.created`: remember a child of this session or of one of its subagents. */
  noteSession(data: Record<string, unknown>): void {
    const id = str(data["sessionID"]);
    const parent = str(data["parentID"]);
    if (id && parent && this.owns(parent)) this.parents.set(id, parent);
  }

  /**
   * A tool event on a session this tracker owns. `session.tool.progress` (and
   * a success's `metadata`) names the child the call started; the success text
   * names it too ("…(sessionID: ses_…)"), as a fallback.
   *
   * The call also proves the child is ours: a session that reconnected after
   * the child was created never saw its `session.created`, and would
   * otherwise drop everything the child does from then on.
   */
  noteToolEvent(data: Record<string, unknown>, contentText: string | null): void {
    const callId = str(data["id"]);
    const session = str(data["sessionID"]);
    if (!callId || !this.owns(session)) return;
    const child = str(rec(data["metadata"])?.["sessionID"])
      ?? (contentText ? /sessionID:\s*(ses_[A-Za-z0-9]+)/.exec(contentText)?.[1] ?? null : null);
    if (!child || child === session || child === this.rootSessionId()) return;
    if (!this.parents.has(child)) this.parents.set(child, session!);
    this.launches.set(child, callId);
  }

  /** `experimental.job.updated` → a lifecycle edge, or null when the job is not one of ours. */
  job(info: Record<string, unknown> | null, base: BaseStreamEventFields): BackgroundTaskEvent | null {
    if (!info || str(info["kind"]) !== "subagent") return null;
    const parentSession = str(info["sessionID"]);
    if (!this.owns(parentSession)) return null;
    const taskId = str(info["childSessionID"]) ?? str(info["id"]);
    if (!taskId) return null;
    if (parentSession && !this.parents.has(taskId)) this.parents.set(taskId, parentSession);
    const status = jobStatus(info["status"]);
    return this.edge(taskId, status, {
      description: str(info["description"]) ?? str(info["title"]),
      parentTaskId: parentSession === this.rootSessionId() ? null : parentSession,
      summary: null,
      report: null,
      base,
    });
  }

  /**
   * `session.inbox.enqueued` on a session this tracker owns → one delivery per
   * `<background-result>` it carries. The result goes to the session that
   * started the child, which is how OpenCode hands it back.
   */
  deliveries(data: Record<string, unknown>, base: BaseStreamEventFields): BackgroundTaskEvent[] {
    const item = rec(data["item"]);
    const text = str(rec(item?.["payload"])?.["text"]);
    if (!text || !text.includes("<background-result")) return [];
    const events: BackgroundTaskEvent[] = [];
    for (const match of text.matchAll(BACKGROUND_RESULT)) {
      const attrs = attributes(match[1] ?? "");
      if (attrs["kind"] && attrs["kind"] !== "subagent") continue;
      const taskId = attrs["sessionID"];
      if (!taskId) continue;
      const summary = (match[2] ?? "").trim() || null;
      // A delivery is the child going idle with its output: done, unless the
      // state says it failed or was stopped.
      const reported = jobStatus(attrs["state"]);
      const status: BackgroundTaskStatus = reported && TERMINAL.has(reported) ? reported : "completed";
      const parentSession = str(data["sessionID"]);
      events.push(this.edge(taskId, status, {
        description: attrs["description"] ?? null,
        parentTaskId: parentSession === this.rootSessionId() ? null : parentSession,
        summary,
        report: status === "stopped" ? null : { summary, outputFile: null, usage: null },
        base,
      }));
    }
    return events;
  }

  private edge(
    taskId: string,
    status: BackgroundTaskStatus | null,
    options: {
      description: string | null;
      parentTaskId: string | null;
      summary: string | null;
      report: BackgroundTaskEvent["report"];
      base: BaseStreamEventFields;
    },
  ): BackgroundTaskEvent {
    const previous = this.statuses.get(taskId);
    const known = this.statuses.has(taskId);
    const terminal = status !== null && TERMINAL.has(status);
    // A child continued after it finished runs again: report it as a fresh
    // start, since hosts retire a task on its completed edge.
    const restarted = !terminal && status !== null && known && previous !== null && previous !== undefined && TERMINAL.has(previous);
    if (status !== null) this.statuses.set(taskId, status);
    else if (!known) this.statuses.set(taskId, null);
    return {
      type: "background_task",
      taskId,
      taskType: "subagent",
      // "Subagents always run in the background" (OpenCode 2.4.1).
      backgrounded: true,
      phase: terminal ? "completed" : !known || restarted ? "started" : "progress",
      status,
      description: options.description,
      summary: options.summary,
      parentTaskId: options.parentTaskId,
      toolUseId: this.launches.get(taskId) ?? null,
      report: options.report,
      ...options.base,
    };
  }
}
