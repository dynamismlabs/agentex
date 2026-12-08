import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { OpenCodeSession } from "../../../src/providers/opencode/http-session.js";
import type { StreamEvent } from "../../../src/types.js";

const ROOT = "ses_da8f8d595ffeBba7j5qtY0iQuH";
const CHILD = "ses_da8f8ca23ffesmfpv857jlalUN";
const SUBAGENT_CALL = "call_01a2570734b875919cff39b5f389c155";

/** A real OpenCode 2.4.1 run: a two-step todowrite plan, one background subagent, its result. */
const fixture = readFileSync(fileURLToPath(new URL("../../fixtures/opencode-v2-subagent-run.jsonl", import.meta.url)), "utf8")
  .trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);

interface Internals {
  _sessionId: string | null;
  _turnActive: boolean;
  state: string;
  drain(): Promise<void>;
  close(): Promise<void>;
  _v2TurnWaiter: { started: boolean; resolve: (value: unknown) => void; promise: Promise<unknown> } | null;
  handleV2Sse(event: Record<string, unknown>): Promise<void>;
}

function session(events: StreamEvent[]): Internals {
  const s = new OpenCodeSession({ onEvent: (e) => { events.push(e); } }) as unknown as Internals;
  s._sessionId = ROOT;
  return s;
}

/** Replay the capture as a host send: the root's first execution is ours. */
async function replay(events: StreamEvent[]): Promise<void> {
  const s = session(events);
  s._turnActive = true;
  s._v2TurnWaiter = { started: false, resolve: () => {}, promise: Promise.resolve() };
  for (const event of fixture) await s.handleV2Sse(event);
}

describe("OpenCode 2 subagents and plans (recorded run)", () => {
  it("reports the subagent's lifecycle, linked to the call that started it", async () => {
    const events: StreamEvent[] = [];
    await replay(events);
    const tasks = events.filter((e): e is Extract<StreamEvent, { type: "background_task" }> => e.type === "background_task");
    expect(tasks.map((t) => [t.phase, t.status, Boolean(t.report)])).toEqual([
      ["started", "running", false],
      ["completed", "completed", true],
      ["completed", "completed", false],
    ]);
    for (const task of tasks) {
      expect(task).toMatchObject({
        taskId: CHILD,
        taskType: "subagent",
        backgrounded: true,
        parentTaskId: null,
        toolUseId: SUBAGENT_CALL,
        sessionId: ROOT,
      });
    }
    expect(tasks[0]!.description).toBe("Pick a word");
    expect(tasks[1]!.report).toEqual({ summary: "blue", outputFile: null, usage: null });
  });

  it("nests the subagent's own steps under the call that started it, never in the parent's conversation", async () => {
    const events: StreamEvent[] = [];
    await replay(events);
    const nested = events.filter((e) => e.parentToolCallId === SUBAGENT_CALL);
    expect(nested.length).toBeGreaterThan(0);
    expect(nested.every((e) => e.type === "assistant" || e.type === "thinking" || e.type.startsWith("tool_"))).toBe(true);
    const nestedText = nested.filter((e) => e.type === "assistant").map((e) => e.type === "assistant" ? e.text : "").join("");
    expect(nestedText).toBe("blue");
    const rootText = events.filter((e) => e.type === "assistant" && !e.parentToolCallId).map((e) => e.type === "assistant" ? e.text : "").join("");
    expect(rootText).toContain("Starting your two steps");
    expect(rootText.endsWith("blue")).toBe(true);
  });

  it("reports the agent's todowrite plan after each call, whole", async () => {
    const events: StreamEvent[] = [];
    await replay(events);
    const plans = events.filter((e): e is Extract<StreamEvent, { type: "plan" }> => e.type === "plan");
    expect(plans.map((p) => p.steps.map((s) => `${s.status}:${s.title}`))).toEqual([
      ["in_progress:Ask a helper for a word", "pending:Reply with the word"],
      ["completed:Ask a helper for a word", "completed:Reply with the word"],
    ]);
    const firstPlan = events.findIndex((e) => e.type === "plan");
    expect(events[firstPlan - 1]).toMatchObject({ type: "tool_result", toolName: "todowrite" });
  });

  it("ignores a job and a delivery that belong to another session", async () => {
    const events: StreamEvent[] = [];
    const s = session(events);
    await s.handleV2Sse({ type: "experimental.job.updated", data: { info: { kind: "subagent", id: "ses_x", sessionID: "ses_other", status: "running" } } });
    await s.handleV2Sse({ type: "session.inbox.enqueued", data: { sessionID: "ses_other", item: { type: "synthetic", payload: {
      text: "<background-result kind=\"subagent\" sessionID=\"ses_x\" state=\"completed\">hi</background-result>",
    } } } });
    expect(events).toEqual([]);
  });

  it("attributes a continued child and its steps to the new call", async () => {
    const events: StreamEvent[] = [];
    const s = session(events);
    await s.handleV2Sse({ type: "session.created", data: { sessionID: CHILD, parentID: ROOT } });
    for (const call of ["call_first", "call_followup"]) {
      await s.handleV2Sse({ type: "session.tool.progress", data: { sessionID: ROOT, id: call, metadata: { sessionID: CHILD } } });
      await s.handleV2Sse({ type: "experimental.job.updated", data: { info: { kind: "subagent", childSessionID: CHILD, sessionID: ROOT, status: "running" } } });
      await s.handleV2Sse({ type: "session.text.delta", data: { sessionID: CHILD, assistantMessageID: call, ordinal: 0, delta: "reply" } });
      await s.handleV2Sse({ type: "experimental.job.updated", data: { info: { kind: "subagent", childSessionID: CHILD, sessionID: ROOT, status: "completed" } } });
    }
    expect(events.filter((e) => e.type === "background_task" && e.phase === "started").map((e) => e.type === "background_task" && e.toolUseId)).toEqual(["call_first", "call_followup"]);
    expect(events.filter((e) => e.type === "assistant").map((e) => e.parentToolCallId)).toEqual(["call_first", "call_followup"]);
  });

  it("follows a child created before the session reconnected", async () => {
    // A session that attaches after the child exists never sees its session.created.
    // The agent continues that child: the call names it, and its reply follows
    // before any job update does.
    const events: StreamEvent[] = [];
    const s = session(events);
    await s.handleV2Sse({ type: "session.tool.progress", data: { sessionID: ROOT, id: "call_followup", metadata: { sessionID: CHILD } } });
    await s.handleV2Sse({ type: "session.text.delta", data: { sessionID: CHILD, assistantMessageID: "m1", ordinal: 0, delta: "still here" } });
    expect(events.filter((e) => e.type === "assistant").map((e) => [e.parentToolCallId, e.type === "assistant" && e.text])).toEqual([["call_followup", "still here"]]);
  });

  it("never adopts a session named by a call on a session it doesn't own", async () => {
    const events: StreamEvent[] = [];
    const s = session(events);
    await s.handleV2Sse({ type: "session.tool.progress", data: { sessionID: "ses_other", id: "call_x", metadata: { sessionID: "ses_theirs" } } });
    await s.handleV2Sse({ type: "session.text.delta", data: { sessionID: "ses_theirs", assistantMessageID: "m", ordinal: 0, delta: "not ours" } });
    expect(events).toEqual([]);
  });
});

describe("OpenCode 2 turns it starts by itself", () => {
  it("announces the turn, delivers its reply and closes it, when no send of ours is waiting", async () => {
    const events: StreamEvent[] = [];
    const s = session(events);
    await s.handleV2Sse({ type: "session.execution.started", data: { sessionID: ROOT } });
    await s.handleV2Sse({ type: "session.text.delta", data: { sessionID: ROOT, assistantMessageID: "msg_1", ordinal: 0, delta: "The helper said blue." } });
    await s.handleV2Sse({ type: "session.execution.succeeded", data: { sessionID: ROOT } });
    await s.handleV2Sse({ type: "session.idle", data: { sessionID: ROOT } });

    expect(events.map((e) => e.type)).toEqual(["turn_start", "assistant", "result", "turn_end"]);
    expect(events[0]).toMatchObject({ type: "turn_start", trigger: "resume" });
    expect(events[2]).toMatchObject({ type: "result", text: "The helper said blue.", isError: false, messageId: "msg_1", eventId: "msg_1:result" });
    expect(events[3]).toMatchObject({ type: "turn_end", trigger: "resume", reason: "result" });
    expect(events[3]!.type === "turn_end" && events[0]!.type === "turn_start" && events[3]!.turnId).toBe(events[0]!.type === "turn_start" ? events[0]!.turnId : null);
    expect(s._turnActive).toBe(false);
  });

  it("drains a resumed turn only after its result and turn end", async () => {
    const events: StreamEvent[] = [];
    const s = session(events);
    await s.handleV2Sse({ type: "session.execution.started", data: { sessionID: ROOT } });
    let drained = false;
    const pending = s.drain().then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    expect(s.state).toBe("thinking");
    await s.handleV2Sse({ type: "session.text.delta", data: { sessionID: ROOT, assistantMessageID: "msg_resume", ordinal: 0, delta: "Done" } });
    await s.handleV2Sse({ type: "session.execution.succeeded", data: { sessionID: ROOT } });
    await pending;
    expect(s.state).toBe("closed");
    expect(s._turnActive).toBe(false);
    expect(events.map((e) => e.type)).toEqual(["turn_start", "assistant", "result", "turn_end"]);
  });

  it("settles a resumed turn exactly once when explicitly closed", async () => {
    const events: StreamEvent[] = [];
    const s = session(events);
    await s.handleV2Sse({ type: "session.execution.started", data: { sessionID: ROOT } });
    await s.close();
    await s.close();
    expect(s.state).toBe("closed");
    expect(s._turnActive).toBe(false);
    expect(events.map((e) => e.type)).toEqual(["turn_start", "result", "turn_end"]);
    expect(events[1]).toMatchObject({ terminalReason: "aborted" });
    // The session went down under the turn: cut off, not a person's stop (Claude's reason too).
    expect(events[2]).toMatchObject({ reason: "session_closed" });
  });

  it("does not open one for an execution our own send started", async () => {
    const events: StreamEvent[] = [];
    const s = session(events);
    s._turnActive = true;
    s._v2TurnWaiter = { started: false, resolve: () => {}, promise: Promise.resolve() };
    await s.handleV2Sse({ type: "session.execution.started", data: { sessionID: ROOT } });
    await s.handleV2Sse({ type: "session.execution.succeeded", data: { sessionID: ROOT } });
    expect(events.filter((e) => e.type === "turn_start" || e.type === "turn_end")).toEqual([]);
  });

  it("closes a failed one as a failed result", async () => {
    const events: StreamEvent[] = [];
    const s = session(events);
    await s.handleV2Sse({ type: "session.execution.started", data: { sessionID: ROOT } });
    await s.handleV2Sse({ type: "session.execution.failed", data: { sessionID: ROOT, error: { message: "model unavailable" } } });
    expect(events.map((e) => e.type)).toEqual(["turn_start", "result", "turn_end"]);
    expect(events[1]).toMatchObject({ type: "result", isError: true });
  });
});
