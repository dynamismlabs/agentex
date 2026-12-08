import { describe, it, expect } from "vitest";
import {
  parseCodexJsonl,
  parseCodexStreamLine,
  stripCodexRolloutNoise,
  isCodexAuthRequired,
  codexMcpToolName,
} from "../../../src/providers/codex/parse.js";
import {
  CODEX_SUCCESS_OUTPUT,
  CODEX_AUTH_STDERR,
  CODEX_ERROR_OUTPUT,
  CODEX_TURN_FAILED_OUTPUT,
  CODEX_MALFORMED_OUTPUT,
  CODEX_COMMAND_EXECUTION_OUTPUT,
  CODEX_COMMAND_FAILURE_OUTPUT,
  CODEX_FUNCTION_CALL_OUTPUT,
  CODEX_FUNCTION_CALL_FAILURE_OUTPUT,
  CODEX_ROLLOUT_NOISE,
} from "../../fixtures/jsonl-samples.js";

describe("parseCodexJsonl", () => {
  it("extracts all fields from success output", () => {
    const result = parseCodexJsonl(CODEX_SUCCESS_OUTPUT);
    expect(result.sessionId).toBe("thread-xyz-1");
    // Codex JSONL never emits model; executors must fall back to the request.
    expect(result.model).toBeNull();
    expect(result.usage).toEqual({ inputTokens: 80, outputTokens: 20 });
    expect(result.summary).toBe("Task completed by Codex.");
    expect(result.isError).toBe(false);
    expect(result.costUsd).toBeNull();
  });

  it("detects error events", () => {
    const result = parseCodexJsonl(CODEX_ERROR_OUTPUT);
    expect(result.isError).toBe(true);
    expect(result.errorMessage).toBe("Something went wrong");
  });

  it("detects turn.failed events", () => {
    const result = parseCodexJsonl(CODEX_TURN_FAILED_OUTPUT);
    expect(result.isError).toBe(true);
    expect(result.errorMessage).toBe("Turn failed due to error");
  });

  it("skips malformed lines", () => {
    const result = parseCodexJsonl(CODEX_MALFORMED_OUTPUT);
    expect(result.sessionId).toBe("thread-mal-1");
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
  });

  it("handles empty stdout", () => {
    const result = parseCodexJsonl("");
    expect(result.sessionId).toBeNull();
    expect(result.usage).toBeNull();
    expect(result.summary).toBeNull();
  });
});

describe("parseCodexStreamLine", () => {
  it("returns system event from thread.started", () => {
    const line = JSON.stringify({ type: "thread.started", thread_id: "thread-abc" });
    const event = parseCodexStreamLine(line);
    expect(event).not.toBeNull();
    expect(event!.type).toBe("system");
    if (event?.type === "system") {
      expect(event.subtype).toBe("init");
      expect(event.sessionId).toBe("thread-abc");
      expect(event.model).toBeNull();
    }
  });

  it("returns tool_call from item.started with command_execution", () => {
    const line = JSON.stringify({
      type: "item.started",
      item: {
        type: "command_execution",
        command: '/bin/bash -lc "ls -la"',
        status: "in_progress",
      },
    });
    const event = parseCodexStreamLine(line);
    expect(event).not.toBeNull();
    expect(event!.type).toBe("tool_call");
    if (event?.type === "tool_call") {
      expect(event.name).toBe("command_execution");
      expect(event.input).toBe('/bin/bash -lc "ls -la"');
    }
  });

  it("includes callId on command_execution tool_call when item has id", () => {
    const line = JSON.stringify({
      type: "item.started",
      item: {
        type: "command_execution",
        id: "cmd-start-001",
        command: '/bin/bash -lc "echo hello"',
        status: "in_progress",
      },
    });
    const event = parseCodexStreamLine(line);
    expect(event).not.toBeNull();
    if (event?.type === "tool_call") {
      expect(event.toolCallId).toBe("cmd-start-001");
    }
  });

  it("returns tool_call from item.started with function_call", () => {
    const line = JSON.stringify({
      type: "item.started",
      item: {
        type: "function_call",
        id: "fc-001",
        name: "read_file",
        arguments: JSON.stringify({ path: "/tmp/test.txt" }),
        status: "in_progress",
      },
    });
    const event = parseCodexStreamLine(line);
    expect(event).not.toBeNull();
    expect(event!.type).toBe("tool_call");
    if (event?.type === "tool_call") {
      expect(event.toolCallId).toBe("fc-001");
      expect(event.name).toBe("read_file");
      expect(event.input).toBe(JSON.stringify({ path: "/tmp/test.txt" }));
    }
  });

  it("returns tool_call from item.started with function_call using call_id", () => {
    const line = JSON.stringify({
      type: "item.started",
      item: {
        type: "function_call",
        call_id: "fc-alt-001",
        name: "write_file",
        input: { path: "/tmp/out.txt", content: "data" },
        status: "in_progress",
      },
    });
    const event = parseCodexStreamLine(line);
    expect(event).not.toBeNull();
    if (event?.type === "tool_call") {
      expect(event.toolCallId).toBe("fc-alt-001");
      expect(event.name).toBe("write_file");
    }
  });

  it("returns tool_result from item.completed with function_call (success)", () => {
    const line = JSON.stringify({
      type: "item.completed",
      item: {
        type: "function_call",
        id: "fc-001",
        name: "read_file",
        output: "file contents here",
        status: "completed",
      },
    });
    const event = parseCodexStreamLine(line);
    expect(event).not.toBeNull();
    expect(event!.type).toBe("tool_result");
    if (event?.type === "tool_result") {
      expect(event.toolCallId).toBe("fc-001");
      expect(event.content).toBe("file contents here");
      expect(event.isError).toBe(false);
    }
  });

  it("returns tool_result from item.completed with function_call (failed)", () => {
    const line = JSON.stringify({
      type: "item.completed",
      item: {
        type: "function_call",
        call_id: "fc-002",
        name: "write_file",
        result: "Permission denied",
        status: "failed",
      },
    });
    const event = parseCodexStreamLine(line);
    expect(event).not.toBeNull();
    expect(event!.type).toBe("tool_result");
    if (event?.type === "tool_result") {
      expect(event.toolCallId).toBe("fc-002");
      expect(event.content).toBe("Permission denied");
      expect(event.isError).toBe(true);
    }
  });

  it("returns tool_result from item.completed with command_execution (success)", () => {
    const line = JSON.stringify({
      type: "item.completed",
      item: {
        type: "command_execution",
        id: "cmd-001",
        command: '/bin/bash -lc "ls"',
        aggregated_output: "file1.txt\nfile2.txt",
        exit_code: 0,
        status: "completed",
      },
    });
    const event = parseCodexStreamLine(line);
    expect(event).not.toBeNull();
    expect(event!.type).toBe("tool_result");
    if (event?.type === "tool_result") {
      expect(event.toolCallId).toBe("cmd-001");
      expect(event.content).toBe("file1.txt\nfile2.txt");
      expect(event.isError).toBe(false);
    }
  });

  it("returns tool_result with isError=true for non-zero exit code", () => {
    const line = JSON.stringify({
      type: "item.completed",
      item: {
        type: "command_execution",
        id: "cmd-002",
        command: '/bin/bash -lc "cat /nonexistent"',
        aggregated_output: "cat: /nonexistent: No such file or directory",
        exit_code: 1,
        status: "completed",
      },
    });
    const event = parseCodexStreamLine(line);
    expect(event).not.toBeNull();
    if (event?.type === "tool_result") {
      expect(event.isError).toBe(true);
    }
  });

  it("still returns assistant event from agent_message", () => {
    const line = JSON.stringify({
      type: "item.completed",
      item: {
        type: "agent_message",
        phase: "commentary",
        content: [{ type: "output_text", text: "Done." }],
      },
    });
    const event = parseCodexStreamLine(line);
    expect(event).not.toBeNull();
    expect(event!.type).toBe("assistant");
    if (event?.type === "assistant") {
      expect(event.text).toBe("Done.");
      expect(event.phase).toBe("commentary");
    }
  });

  it("returns an `unknown` event for unrecognized types (forward-compat)", () => {
    const line = JSON.stringify({ type: "unknown_event" });
    const event = parseCodexStreamLine(line);
    expect(event).not.toBeNull();
    expect(event!.type).toBe("unknown");
    if (event?.type === "unknown") {
      expect(event.subtype).toBe("unknown_event");
    }
  });

  it("unknown variant threads through the provided sessionId and preserves raw", () => {
    const rawEvent = { type: "some_new_codex_event", future_field: 42 };
    const event = parseCodexStreamLine(JSON.stringify(rawEvent), "thread-abc-xyz");
    expect(event).not.toBeNull();
    expect(event!.type).toBe("unknown");
    if (event?.type === "unknown") {
      expect(event.subtype).toBe("some_new_codex_event");
      expect(event.sessionId).toBe("thread-abc-xyz");
      expect(event.eventId).toBeNull();            // Codex never emits per-event uuids
      expect(event.turnId).toBeNull();             // NDJSON path: no turn scope
      expect(event.providerType).toBe("codex");
      expect(event.raw).toEqual(rawEvent);
    }
  });

  it("NDJSON reasoning item emits a thinking event", () => {
    const line = JSON.stringify({
      type: "item.completed",
      item: {
        type: "reasoning",
        id: "rs_abc",
        summary: [{ type: "summary_text", text: "Thinking about it..." }],
        content: [],
      },
    });
    const event = parseCodexStreamLine(line, "thread-1");
    expect(event).not.toBeNull();
    expect(event!.type).toBe("thinking");
    if (event?.type === "thinking") {
      expect(event.text).toBe("Thinking about it...");
      expect(event.messageId).toBe("rs_abc");
      expect(event.sessionId).toBe("thread-1");
      expect(event.turnId).toBeNull();
    }
  });
});

describe("parseCodexStreamLine — v2 JSON-RPC (codex --json app-server)", () => {
  it("detects v2 by presence of `method` and routes to the v2 parser", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "thread/started",
      params: {
        thread: {
          id: "019dbae3-f05e-7731-9f92-7288c9ac06d4",
          cwd: "/tmp/probe",
          cliVersion: "0.122.0",
        },
      },
    });
    const event = parseCodexStreamLine(line);
    expect(event).not.toBeNull();
    expect(event!.type).toBe("system");
    if (event?.type === "system") {
      expect(event.sessionId).toBe("019dbae3-f05e-7731-9f92-7288c9ac06d4");
      expect(event.turnId).toBeNull();                        // no turn yet
      expect(event.cwd).toBe("/tmp/probe");
    }
  });

  it("v2 item/completed agentMessage populates sessionId and turnId from params", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "thread-uuid",
        turnId: "turn-uuid",
        item: {
          type: "agentMessage",
          id: "msg_abc123",
          text: "Hello",
          phase: "final_answer",
        },
      },
    });
    const event = parseCodexStreamLine(line);
    expect(event).not.toBeNull();
    expect(event!.type).toBe("assistant");
    if (event?.type === "assistant") {
      expect(event.text).toBe("Hello");
      expect(event.phase).toBe("final_answer");
      expect(event.sessionId).toBe("thread-uuid");
      expect(event.turnId).toBe("turn-uuid");
      expect(event.messageId).toBe("msg_abc123");
    }
  });

  it("v2 agentMessage preserves commentary and omits unknown phases", () => {
    const make = (phase: unknown) => parseCodexStreamLine(JSON.stringify({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "thread-uuid",
        turnId: "turn-uuid",
        item: { type: "agentMessage", id: "msg_1", text: "update", phase },
      },
    }));

    const commentary = make("commentary");
    expect(commentary?.type).toBe("assistant");
    if (commentary?.type === "assistant") expect(commentary.phase).toBe("commentary");

    const unknown = make("future_phase");
    expect(unknown?.type).toBe("assistant");
    if (unknown?.type === "assistant") expect(unknown).not.toHaveProperty("phase");
  });

  it.each([
    ["started", "started", "running"],
    ["interacted", "progress", "running"],
    ["interrupted", "completed", "stopped"],
  ] as const)(
    "v2 subAgentActivity %s normalizes to a background-task lifecycle event",
    (kind, phase, status) => {
      const line = JSON.stringify({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId: "root-thread",
          turnId: "root-turn",
          item: {
            type: "subAgentActivity",
            id: `activity-${kind}`,
            kind,
            agentThreadId: "child-thread",
            agentPath: "/root/reviewer",
          },
        },
      });

      expect(parseCodexStreamLine(line)).toMatchObject({
        type: "background_task",
        taskId: "child-thread",
        taskType: "subagent",
        phase,
        status,
        description: "/root/reviewer",
        summary: null,
        parentTaskId: null,
        sessionId: "root-thread",
        turnId: "root-turn",
      });
    },
  );

  it("normalizes the Codex 0.144 collab spawn item into a running subagent", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "root-thread",
        turnId: "root-turn",
        item: {
          type: "collabAgentToolCall",
          id: "spawn-call",
          tool: "spawnAgent",
          status: "completed",
          senderThreadId: "root-thread",
          receiverThreadIds: ["child-thread"],
          prompt: "Run the lifecycle probe",
          model: "gpt-5.5",
          reasoningEffort: "medium",
          agentsStates: {
            "child-thread": { status: "pendingInit", message: null },
          },
        },
      },
    });

    expect(parseCodexStreamLine(line)).toMatchObject({
      type: "background_task",
      taskId: "child-thread",
      taskType: "subagent",
      phase: "started",
      status: "running",
      description: "Run the lifecycle probe",
      summary: null,
      parentTaskId: null,
      sessionId: "root-thread",
      turnId: "root-turn",
    });
  });

  it("uses terminal collab agent state when Codex includes it", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "root-thread",
        turnId: "root-turn",
        item: {
          type: "collabAgentToolCall",
          id: "wait-call",
          tool: "wait",
          status: "completed",
          senderThreadId: "root-thread",
          receiverThreadIds: ["child-thread"],
          agentsStates: {
            "child-thread": { status: "completed", message: "CHILD_COMPLETE" },
          },
        },
      },
    });

    expect(parseCodexStreamLine(line)).toMatchObject({
      type: "background_task",
      taskId: "child-thread",
      phase: "completed",
      status: "completed",
      summary: "CHILD_COMPLETE",
    });
  });

  it("v2 item/completed reasoning emits a thinking event", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: {
          type: "reasoning",
          id: "rs_xyz",
          summary: [],
          content: [],
        },
      },
    });
    const event = parseCodexStreamLine(line);
    expect(event).not.toBeNull();
    expect(event!.type).toBe("thinking");
    if (event?.type === "thinking") {
      expect(event.messageId).toBe("rs_xyz");
      expect(event.turnId).toBe("turn-1");
    }
  });

  it("v2 turn/completed (status completed) → clean result", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "t", turn: { id: "x", status: "completed", durationMs: 1200 } },
    });
    const event = parseCodexStreamLine(line);
    expect(event?.type).toBe("result");
    if (event?.type === "result") {
      expect(event.isError).toBe(false);
      expect(event.terminalReason).toBe("completed");
    }
  });

  it("v2 turn/completed (status failed) → errored result with the error message", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId: "t", turn: { id: "x", status: "failed", error: { message: "Unsupported service_tier: flex" } } },
    });
    const event = parseCodexStreamLine(line);
    expect(event?.type).toBe("result");
    if (event?.type === "result") {
      expect(event.isError).toBe(true);
      expect(event.terminalReason).toBe("failed");
      expect(event.text).toContain("Unsupported service_tier");
    }
  });

  it("v2 item/started current commandExecution emits tool_call with turnId", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "item/started",
      params: {
        threadId: "t1",
        turnId: "turn-xyz",
        item: {
          type: "commandExecution",
          id: "call_1",
          command: "echo hi",
        },
      },
    });
    const event = parseCodexStreamLine(line);
    expect(event).not.toBeNull();
    expect(event!.type).toBe("tool_call");
    if (event?.type === "tool_call") {
      expect(event.toolCallId).toBe("call_1");
      expect(event.name).toBe("command_execution");
      expect(event.input).toBe("echo hi");
      expect(event.turnId).toBe("turn-xyz");
    }
  });

  it("v2 item/completed current commandExecution maps camelCase output fields", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "t1",
        turnId: "turn-xyz",
        item: {
          type: "commandExecution",
          id: "call_1",
          command: "false",
          status: "failed",
          aggregatedOutput: "command failed",
          exitCode: 1,
        },
      },
    });
    const event = parseCodexStreamLine(line);
    expect(event?.type).toBe("tool_result");
    if (event?.type === "tool_result") {
      expect(event.toolCallId).toBe("call_1");
      expect(event.toolName).toBe("command_execution");
      expect(event.content).toBe("command failed");
      expect(event.exitCode).toBe(1);
      expect(event.isError).toBe(true);
    }
  });

  it("v2 turn/completed emits result with durationMs from turn.durationMs", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: {
        threadId: "t1",
        turn: {
          id: "turn-1",
          status: "completed",
          durationMs: 4029,
        },
      },
    });
    const event = parseCodexStreamLine(line);
    expect(event).not.toBeNull();
    expect(event!.type).toBe("result");
    if (event?.type === "result") {
      expect(event.isError).toBe(false);
      expect(event.durationMs).toBe(4029);
      expect(event.terminalReason).toBe("completed");
      expect(event.turnId).toBe("turn-1");
    }
  });

  it("v2 turn/started is skipped (returns null) — lifecycle marker only", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "turn/started",
      params: { threadId: "t1", turn: { id: "turn-1", status: "inProgress" } },
    });
    expect(parseCodexStreamLine(line)).toBeNull();
  });

  it("v2 userMessage items are skipped — consumer persists user input itself", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "t1",
        turnId: "turn-1",
        item: {
          type: "userMessage",
          id: "um_abc",
          content: [{ type: "text", text: "hi" }],
        },
      },
    });
    expect(parseCodexStreamLine(line)).toBeNull();
  });

  it("v2 item/agentMessage/delta is skipped (block-level streaming only in v1)", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId: "t1", turnId: "turn-1", itemId: "msg_1", delta: "Hel" },
    });
    expect(parseCodexStreamLine(line)).toBeNull();
  });

  it("v2 account/rateLimits/updated emits a rate_limit event", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "account/rateLimits/updated",
      params: {
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: 24 },
        },
      },
    });
    const event = parseCodexStreamLine(line);
    expect(event).not.toBeNull();
    expect(event!.type).toBe("rate_limit");
    if (event?.type === "rate_limit") {
      expect(event.status).toBe("unknown");
      expect(event.limitType).toBe("codex");
    }
  });

  it("v2 pure-telemetry methods are skipped", () => {
    const tokenUsage = JSON.stringify({
      jsonrpc: "2.0",
      method: "thread/tokenUsage/updated",
      params: { threadId: "t1", tokenUsage: {} },
    });
    const status = JSON.stringify({
      jsonrpc: "2.0",
      method: "thread/status/changed",
      params: { threadId: "t1", status: { type: "active" } },
    });
    expect(parseCodexStreamLine(tokenUsage)).toBeNull();
    expect(parseCodexStreamLine(status)).toBeNull();
  });

  it("v2 unknown method surfaces as unknown variant with method as subtype", () => {
    const line = JSON.stringify({
      jsonrpc: "2.0",
      method: "something/brand-new",
      params: { threadId: "t1", whatever: 42 },
    });
    const event = parseCodexStreamLine(line);
    expect(event).not.toBeNull();
    expect(event!.type).toBe("unknown");
    if (event?.type === "unknown") {
      expect(event.subtype).toBe("something/brand-new");
      expect(event.sessionId).toBe("t1");
      expect(event.raw).toMatchObject({ method: "something/brand-new" });
    }
  });

  it("v2 items share the same turnId across the turn (turn-boundary test)", () => {
    const turn1Line = JSON.stringify({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "t1",
        turnId: "turn-A",
        item: { type: "agentMessage", id: "msg_1", text: "first" },
      },
    });
    const turn2Line = JSON.stringify({
      jsonrpc: "2.0",
      method: "item/completed",
      params: {
        threadId: "t1",
        turnId: "turn-B",
        item: { type: "agentMessage", id: "msg_2", text: "second" },
      },
    });
    const e1 = parseCodexStreamLine(turn1Line);
    const e2 = parseCodexStreamLine(turn2Line);
    expect(e1?.turnId).toBe("turn-A");
    expect(e2?.turnId).toBe("turn-B");
    // sessionId stable, messageId unique per item in v2
    expect(e1?.sessionId).toBe(e2?.sessionId);
    expect(e1?.messageId).not.toBe(e2?.messageId);
  });
});

describe("stripCodexRolloutNoise", () => {
  it("removes rollout noise lines", () => {
    const cleaned = stripCodexRolloutNoise(CODEX_ROLLOUT_NOISE);
    expect(cleaned).not.toContain("codex_core::rollout::list");
    expect(cleaned).toContain("actual useful stderr output");
  });

  it("preserves normal lines", () => {
    const normal = "normal output\nmore output";
    expect(stripCodexRolloutNoise(normal)).toBe(normal);
  });
});

describe("isCodexAuthRequired", () => {
  it("detects missing OPENAI_API_KEY", () => {
    expect(isCodexAuthRequired("", CODEX_AUTH_STDERR)).toBe(true);
  });

  it("returns false for normal output", () => {
    expect(isCodexAuthRequired(CODEX_SUCCESS_OUTPUT, "")).toBe(false);
  });
});

describe("MCP tool calls", () => {
  // The app-server shape (codex 0.160 `McpToolCallThreadItem`), here a ChatGPT
  // app call. These used to fall through as `unknown`, so hosts showed no tool
  // row for any MCP or app call a Codex chat made.
  const v2 = (method: "item/started" | "item/completed", item: Record<string, unknown>) =>
    JSON.stringify({ method, params: { threadId: "thr-1", turnId: "turn-1", item } });
  const call = {
    type: "mcpToolCall",
    id: "exec-1",
    server: "codex_apps",
    tool: "github.create_branch",
    arguments: { repository_full_name: "acme/web", branch_name: "fix/login" },
    readOnlyHint: false,
  };

  it("names the call the way the model sees it", () => {
    expect(codexMcpToolName("codex_apps", "github.create_branch")).toBe("mcp__codex_apps__github_create_branch");
    expect(codexMcpToolName("my-server", "lookup")).toBe("mcp__my-server__lookup");
    expect(codexMcpToolName("codex_apps", null)).toBe("mcp__codex_apps");
  });

  it("emits a tool_call when the call starts", () => {
    expect(parseCodexStreamLine(v2("item/started", { ...call, status: "inProgress" }))).toMatchObject({
      type: "tool_call",
      toolCallId: "exec-1",
      name: "mcp__codex_apps__github_create_branch",
      input: { repository_full_name: "acme/web", branch_name: "fix/login" },
      sessionId: "thr-1",
      turnId: "turn-1",
    });
  });

  it("emits the text result when it completes", () => {
    const event = parseCodexStreamLine(v2("item/completed", {
      ...call,
      status: "completed",
      result: { content: [{ type: "text", text: "Created fix/login." }], structuredContent: { ref: "refs/heads/fix/login" } },
    }));
    expect(event).toMatchObject({
      type: "tool_result",
      toolCallId: "exec-1",
      toolName: "mcp__codex_apps__github_create_branch",
      content: "Created fix/login.",
      isError: false,
      exitCode: null,
    });
  });

  it("falls back to structured content when there is no text", () => {
    const event = parseCodexStreamLine(v2("item/completed", {
      ...call,
      status: "completed",
      result: { content: [], structuredContent: { ref: "refs/heads/fix/login" } },
    }));
    expect(event).toMatchObject({ type: "tool_result", content: '{"ref":"refs/heads/fix/login"}', isError: false });
  });

  it("reports a declined call as an error with Codex's message", () => {
    const event = parseCodexStreamLine(v2("item/completed", {
      ...call,
      status: "failed",
      result: null,
      error: { message: "user rejected MCP tool call" },
    }));
    expect(event).toMatchObject({ type: "tool_result", content: "user rejected MCP tool call", isError: true });
  });

  it("reports a failed call whose error is in the result content", () => {
    const event = parseCodexStreamLine(v2("item/completed", {
      ...call,
      tool: "github.fetch_file",
      status: "failed",
      result: { content: [{ type: "text", text: "GitHub API error 404" }] },
    }));
    expect(event).toMatchObject({
      toolName: "mcp__codex_apps__github_fetch_file",
      content: "GitHub API error 404",
      isError: true,
    });
  });

  it("maps the exec format's snake_case items the same way", () => {
    const item = { id: "item_3", type: "mcp_tool_call", server: "docs", tool: "search", arguments: { q: "x" } };
    expect(parseCodexStreamLine(JSON.stringify({ type: "item.started", item: { ...item, status: "in_progress" } }), "thr-2"))
      .toMatchObject({ type: "tool_call", toolCallId: "item_3", name: "mcp__docs__search", input: { q: "x" } });
    expect(parseCodexStreamLine(JSON.stringify({
      type: "item.completed",
      item: { ...item, status: "completed", result: { content: [{ type: "text", text: "3 hits" }], structured_content: null } },
    }), "thr-2")).toMatchObject({ type: "tool_result", toolCallId: "item_3", toolName: "mcp__docs__search", content: "3 hits", isError: false });
  });
});

describe("Codex plans", () => {
  it("turns app-server turn/plan/updated into one plan event with the whole list", () => {
    const event = parseCodexStreamLine(JSON.stringify({
      jsonrpc: "2.0",
      method: "turn/plan/updated",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        explanation: "Found the cause first",
        plan: [
          { step: "Find why late events move a day", status: "completed" },
          { step: "Group by the local day", status: "inProgress" },
          { step: "Open the PR", status: "pending" },
        ],
      },
    }));
    expect(event).toMatchObject({
      type: "plan",
      explanation: "Found the cause first",
      sessionId: "thread-1",
      turnId: "turn-1",
      steps: [
        { id: "1", title: "Find why late events move a day", activeTitle: null, status: "completed" },
        { id: "2", title: "Group by the local day", status: "in_progress" },
        { id: "3", title: "Open the PR", status: "pending" },
      ],
    });
  });

  it("reads codex exec's todo_list item, as written on every edge", () => {
    for (const type of ["item.started", "item.updated", "item.completed"]) {
      const event = parseCodexStreamLine(JSON.stringify({
        type,
        item: { id: "item_1", type: "todo_list", items: [
          { text: "Record the two-step plan", completed: true },
          { text: "Reply with the confirmation", completed: false },
        ] },
      }));
      expect(event).toMatchObject({
        type: "plan",
        steps: [
          { title: "Record the two-step plan", status: "completed" },
          { title: "Reply with the confirmation", status: "pending" },
        ],
      });
    }
  });
});
