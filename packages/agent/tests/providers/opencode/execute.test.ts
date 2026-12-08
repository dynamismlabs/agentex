import { describe, it, expect } from "vitest";
import * as path from "node:path";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { executeOpenCodeProvider } from "../../../src/providers/opencode/execute.js";
import type { ExecutionContext, StreamEvent } from "../../../src/types.js";

const MOCK_OPENCODE = path.resolve(import.meta.dirname, "../../fixtures/mock-opencode.sh");
const CWD = process.cwd();

function makeCtx(overrides: Partial<ExecutionContext> = {}): ExecutionContext {
  return {
    runId: "test-opencode-run",
    prompt: "Hello opencode test",
    cwd: CWD,
    ...overrides,
  };
}

describe("executeOpenCodeProvider", () => {
  it("handles successful execution", async () => {
    const events: StreamEvent[] = [];
    const outputs: Array<{ stream: string; chunk: string }> = [];

    const result = await executeOpenCodeProvider(makeCtx({
      config: { command: MOCK_OPENCODE },
      env: { MOCK_BEHAVIOR: "success" },
      onEvent: (event) => { events.push(event); },
      onOutput: (stream, chunk) => { outputs.push({ stream, chunk }); },
    }));

    expect(result.exitCode).toBe(0);
    expect(result.status).toBe("completed");
    expect(result.sessionParams).toBeDefined();
    expect(result.sessionParams?.["sessionId"]).toBe("mock-oc-sess-1");
    expect(result.summary).toContain("Processed");
    expect(result.errorCode).toBeNull();
    expect(result.billingType).toBe("api");
    expect(events.length).toBeGreaterThan(0);
    expect(events.filter((event) => event.type === "result")).toHaveLength(1);
    expect(events.some((event) => event.type === "unknown" && event.subtype === "step_finish")).toBe(true);
    expect(outputs.length).toBeGreaterThan(0);
  });

  it("reports the plan in a one-shot run, from opencode run's finished todowrite parts", async () => {
    // Recorded from `opencode run --format json --standalone` on OpenCode 2.4.1
    // with the todo tool on: each todowrite arrives once, already finished.
    const events: StreamEvent[] = [];
    const result = await executeOpenCodeProvider(makeCtx({
      config: { command: MOCK_OPENCODE, planTools: true },
      env: { MOCK_BEHAVIOR: "replay", MOCK_REPLAY_FILE: path.resolve(import.meta.dirname, "../../fixtures/opencode-run-todowrite.jsonl") },
      onEvent: (event) => { events.push(event); },
    }));
    expect(result.status).toBe("completed");
    const plans = events.filter((e): e is Extract<StreamEvent, { type: "plan" }> => e.type === "plan");
    expect(plans.map((p) => p.steps.map((s) => `${s.status}:${s.title}`))).toEqual([
      ["in_progress:Say hi", "pending:Say bye"],
      ["completed:Say hi", "completed:Say bye"],
    ]);
    const first = events.findIndex((e) => e.type === "plan");
    expect(events[first - 1]).toMatchObject({ type: "tool_result", toolName: "todowrite" });
  });

  it("handles timeout", async () => {
    const result = await executeOpenCodeProvider(makeCtx({
      config: { command: MOCK_OPENCODE, timeoutSec: 1, graceSec: 1 },
      env: { MOCK_BEHAVIOR: "timeout" },
    }));

    expect(result.status).toBe("timeout");
    expect(result.errorCode).toBe("timeout");
  }, 10_000);

  it("handles auth required", async () => {
    const result = await executeOpenCodeProvider(makeCtx({
      config: { command: MOCK_OPENCODE },
      env: { MOCK_BEHAVIOR: "auth_required" },
    }));

    expect(result.errorCode).toBe("auth_required");
  });

  it("handles generic error", async () => {
    const result = await executeOpenCodeProvider(makeCtx({
      config: { command: MOCK_OPENCODE },
      env: { MOCK_BEHAVIOR: "error" },
    }));

    expect(result.exitCode).not.toBe(0);
  });

  it("handles binary not found", async () => {
    const events: StreamEvent[] = [];
    const result = await executeOpenCodeProvider(makeCtx({
      config: { command: "/nonexistent/opencode-binary" },
      onEvent: (event) => events.push(event),
    }));

    expect(result.errorCode).toBe("binary_not_found");
    expect(events.filter((event) => event.type === "result")).toHaveLength(1);
  });

  it("passes variant and agent separately from the model", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "agentex-opencode-args-"));
    const argsFile = path.join(dir, "args.jsonl");
    await executeOpenCodeProvider(makeCtx({
      cwd: dir,
      model: "anthropic/claude",
      config: { command: MOCK_OPENCODE, modelVariant: "high", modeId: "build" },
      env: { MOCK_BEHAVIOR: "success", MOCK_DUMP_ARGS_TO: argsFile },
    }));
    const args = JSON.parse((await readFile(argsFile, "utf8")).trim()) as string[];
    expect(args).toEqual(expect.arrayContaining([
      "--model", "anthropic/claude", "--variant", "high", "--agent", "build",
    ]));
  });

  it("sends effort as the model's variant, and a set modelVariant wins", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "agentex-opencode-effort-"));
    const argsFor = async (config: Record<string, unknown>, name: string) => {
      const argsFile = path.join(dir, `${name}.jsonl`);
      await executeOpenCodeProvider(makeCtx({
        cwd: dir,
        model: "anthropic/claude",
        config: { command: MOCK_OPENCODE, ...config },
        env: { MOCK_BEHAVIOR: "success", MOCK_DUMP_ARGS_TO: argsFile },
      }));
      return JSON.parse((await readFile(argsFile, "utf8")).trim()) as string[];
    };
    expect(await argsFor({ effort: "xhigh" }, "effort")).toEqual(expect.arrayContaining(["--variant", "xhigh"]));
    const both = await argsFor({ effort: "xhigh", modelVariant: "thinking" }, "both");
    expect(both).toEqual(expect.arrayContaining(["--variant", "thinking"]));
    expect(both).not.toContain("xhigh");
    expect(await argsFor({}, "none")).not.toContain("--variant");
  });
});
