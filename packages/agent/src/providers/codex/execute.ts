import { readLatestCodexTelemetry } from "../../telemetry/codex-durable.js";
import { codexPlanToolArgs } from "./plan-tool.js";
import { observeExecution } from "../../telemetry/integration.js";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ExecutionContext, ExecutionResult, ProviderConfig } from "../../types.js";
import { findBinary } from "../../utils/binary.js";
import { buildEnv, ensurePathInEnv } from "../../utils/env.js";
import { translateEndpoint } from "../../utils/endpoint.js";
import { runChildProcess, deriveErrorCode } from "../../utils/process.js";
import { detectAuth } from "../../utils/auth.js";
import { resolveInstructions } from "../../utils/instructions.js";
import { createToolNameTracker } from "../../utils/tool-names.js";
import { prepareWorkspace } from "../../utils/workspace.js";
import type { PreparedWorkspace } from "../../utils/workspace.js";
import { uuidv7 } from "../../utils/uuid.js";
import {
  parseCodexJsonl,
  parseCodexStreamLines,
  stripCodexRolloutNoise,
  isCodexAuthRequired,
  isCodexUnknownSessionError,
} from "./parse.js";
import { withPlanModePreamble } from "./plan-mode.js";
import { scanCodexSessionUsage } from "./usage-scanner.js";
import { prepareCodexMcp, splitCodexExtraArgs } from "./mcp.js";
import { codexSessionCodec } from "./codec.js";
import { observeServiceTierExecution } from "../../utils/service-tier.js";

export function executeCodexProvider(ctx: ExecutionContext): Promise<ExecutionResult> {
  return observeServiceTierExecution(ctx, executeCodexWithTelemetry);
}

function executeCodexWithTelemetry(ctx: ExecutionContext): Promise<ExecutionResult> {
  return observeExecution(ctx, { context: true, rates: true }, executeCodexProviderInner, async (result, store) => {
    if (result.sessionDisplayId) {
      for (const event of await readLatestCodexTelemetry(result.sessionDisplayId, ctx.env)) {
        // Historical rollouts have no reliable auth identity. Only quota data
        // observed during this execution belongs to its effective auth context.
        if (event.type === "rate_limits" && Date.parse(event.timestamp) < Date.parse(result.startedAt)) continue;
        store.observe(event);
        try { await ctx.onEvent?.(event); } catch { /* Subscriber errors do not affect execution. */ }
      }
    }
  });
}

async function executeCodexProviderInner(ctx: ExecutionContext): Promise<ExecutionResult> {
  if (ctx.config?.serviceTier !== undefined) return (await import("./execute-session.js")).executeCodexSession(ctx);
  const runId = ctx.runId ?? uuidv7();
  const model = ctx.model ?? ctx.config?.model;
  const config = ctx.config ?? {};
  const hasMcpConfig = config.mcpServers !== undefined || config.strictMcpConfig === true;
  const restoredCwd = hasMcpConfig ? codexSessionCodec.deserialize(ctx.sessionParams)?.["cwd"] : undefined;
  let cwd = ctx.cwd ?? (typeof restoredCwd === "string" ? restoredCwd : process.cwd());
  const startedAt = new Date().toISOString();

  // 1. Resolve binary
  ctx.onLifecycle?.({ phase: "preparing", step: "binary" });
  let resolvedBinary;
  try {
    resolvedBinary = await findBinary("codex", config.command);
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : "Binary not found";
    ctx.onLifecycle?.({ phase: "error", message: errorMessage });
    return {
      runId,
      exitCode: null,
      signal: null,
      status: "failed" as const,
      startedAt,
      completedAt: new Date().toISOString(),
      durationMs: Date.now() - new Date(startedAt).getTime(),
      errorMessage,
      errorCode: "binary_not_found",
      costUsd: null,
      model: null,
      summary: null,
      sessionParams: null,
      sessionDisplayId: null,
      clearSession: false,
      billingType: null,
    };
  }

  // 2. Workspace isolation
  let workspace: PreparedWorkspace | undefined;
  if (config.workspace) {
    ctx.onLifecycle?.({ phase: "preparing", step: "workspace" });
    workspace = await prepareWorkspace(cwd, config.workspace);
    cwd = workspace.cwd;
  }

  // 3. Build env & resolve instructions
  ctx.onLifecycle?.({ phase: "preparing", step: "instructions" });
  const env = buildEnv(ctx.env);
  ensurePathInEnv(env);
  // Custom endpoint (BYOK / gateway / alt model) — codex needs both a
  // synthesized model_providers block (`-c` args, added in buildArgs) and the
  // key in env. `unset` is empty for codex (the ambient key never routes here).
  const endpointTx = translateEndpoint("codex", config.endpoint);
  Object.assign(env, endpointTx.env);
  for (const key of endpointTx.unset) delete env[key];

  // A run with skills goes through `codex app-server`, the only way to give
  // Codex skills for one run without writing them where every session finds
  // them (see ./skills.ts). Loaded lazily: it pulls in the session module.
  if (config.skillDirs && config.skillDirs.length > 0) {
    const { executeCodexOnAppServer } = await import("./app-server-execute.js");
    return executeCodexOnAppServer(ctx, {
      runId,
      startedAt,
      cwd,
      model: model ?? null,
      workspace,
      billingType: await codexBillingType(config, env),
      resumeId: codexResumeId(ctx.sessionParams ?? null, cwd),
    });
  }

  let extra: ReturnType<typeof splitCodexExtraArgs>;
  let mcp: Awaited<ReturnType<typeof prepareCodexMcp>>;
  try {
    extra = splitCodexExtraArgs(config.extraArgs);
    extra.configArgs.push(...codexPlanToolArgs(config));
    mcp = await prepareCodexMcp(config, resolvedBinary, [...endpointTx.args, ...extra.configArgs], cwd, env);
  }
  catch (error) {
    await workspace?.cleanup({ deleteBranch: true }).catch(() => { /* best effort before startup */ });
    throw error;
  }
  Object.assign(env, mcp.env);

  // 3. Resolve instructions. In plan mode, prepend a preamble that tells the
  //    agent to investigate-and-propose rather than attempt-and-fail — Codex
  //    has no native plan-mode UX, so the system prompt is what makes plan
  //    mode actually work as a planning flow.
  const baseInstructions = await resolveInstructions(config.instructionsFile);
  const instructions = config.planMode
    ? withPlanModePreamble(baseInstructions)
    : baseInstructions;
  const fullPrompt = instructions ? `${instructions}\n\n${ctx.prompt}` : ctx.prompt;

  ctx.onLifecycle?.({ phase: "preparing", step: "auth" });
  const billingType = await codexBillingType(config, env);

  // 4. Determine session resume
  const sessionId = codexResumeId(ctx.sessionParams ?? null, cwd);

  // 5. Build args
  const buildArgs = (resumeSessionId: string | null): string[] => {
    const args = [...resolvedBinary.prefixArgs];
    if (config.search) args.push("--search");
    args.push(...endpointTx.args, ...extra.configArgs, ...mcp.args);
    args.push("exec", "--json");
    // planMode and skipPermissions are mutually exclusive — planMode wins.
    if (config.planMode) {
      args.push("--sandbox", "read-only");
    } else if (config.skipPermissions) {
      args.push("--dangerously-bypass-approvals-and-sandbox");
    }
    if (model) args.push("--model", model);
    if (config.effort) args.push("-c", `model_reasoning_effort=${JSON.stringify(config.effort)}`);
    args.push(...extra.runtimeArgs);
    if (resumeSessionId) {
      args.push("resume", resumeSessionId, "-");
    } else {
      args.push("-");
    }
    return args;
  };

  // 6. Run attempt
  const runAttempt = async (resumeSessionId: string | null) => {
    const args = buildArgs(resumeSessionId);
    let lineBuffer = "";
    // Track thread_id across lines — Codex only emits it once (thread.started)
    // but downstream events need it attached for DB correlation.
    let streamThreadId: string | null = resumeSessionId;
    // Correlates tool_call → tool_result so emitted tool_result events carry
    // toolName. One tracker per attempt (a retry restarts the stream).
    const trackToolName = createToolNameTracker();
    // Children still running when the one-shot process ends. `execute()` has no
    // session to reconcile against, so without a terminal edge here a host that
    // trusts `capabilities.backgroundTaskEvents` shows those children as
    // running forever. The session path does the same on shutdown.
    const openTasks = new Map<string, { description: string | null; parentTaskId: string | null }>();

    const handleLine = async (trimmed: string) => {
      if (!trimmed) return;
      if (streamThreadId === null) {
        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>;
          if (parsed && parsed["type"] === "thread.started" && typeof parsed["thread_id"] === "string") {
            streamThreadId = parsed["thread_id"];
          }
        } catch { /* ignore */ }
      }
      if (!ctx.onEvent) return;
      for (const event of parseCodexStreamLines(trimmed, streamThreadId)) {
        if (event.type === "background_task") {
          if (event.phase === "completed") openTasks.delete(event.taskId);
          else openTasks.set(event.taskId, {
            description: event.description,
            parentTaskId: event.parentTaskId,
          });
        }
        try { await ctx.onEvent(trackToolName(event)); } catch { /* swallow */ }
      }
    };

    ctx.onLifecycle?.({ phase: "spawning" });
    const proc = await runChildProcess({
      runId,
      command: resolvedBinary.bin,
      args,
      cwd,
      env,
      stdin: fullPrompt,
      timeoutSec: config.timeoutSec,
      graceSec: config.graceSec,
      onStart: (pid) => {
        ctx.onLifecycle?.({ phase: "running", pid });
        ctx.onStart?.(pid);
      },
      signal: ctx.signal,
      onOutput: async (stream, chunk) => {
        if (stream === "stderr") {
          // Filter rollout noise before forwarding
          const cleaned = stripCodexRolloutNoise(chunk);
          if (cleaned.trim() && ctx.onOutput) {
            try { await ctx.onOutput(stream, cleaned); } catch { /* swallow */ }
          }
        } else {
          if (ctx.onOutput) {
            try { await ctx.onOutput(stream, chunk); } catch { /* swallow */ }
          }

          // Parse stdout lines for stream events
          lineBuffer += chunk;
          const lines = lineBuffer.split("\n");
          lineBuffer = lines.pop() ?? "";
          for (const line of lines) {
            await handleLine(line.trim());
          }
        }
      },
    });

    if (lineBuffer.trim()) {
      await handleLine(lineBuffer.trim());
    }

    for (const [taskId, task] of openTasks) {
      if (!ctx.onEvent) break;
      try {
        await ctx.onEvent({
          type: "background_task",
          taskId,
          taskType: "subagent",
          // A Codex subagent is its own thread beside the root one.
          backgrounded: true,
          phase: "completed",
          // "stopped", not "completed": the run ended while this child was
          // still going. Claiming success for work we never saw finish would
          // be worse than reporting that it was cut short.
          status: "stopped",
          description: task.description,
          summary: null,
          // Cut short, so there is no result to hand back.
          toolUseId: null,
          report: null,
          parentTaskId: task.parentTaskId,
          timestamp: new Date().toISOString(),
          providerType: "codex",
          sessionId: streamThreadId,
          messageId: null,
          eventId: streamThreadId ? `codex:${streamThreadId}:background-task:${taskId}:exit` : null,
          turnId: null,
          parentToolCallId: null,
          raw: { reason: "process_exit" },
        });
      } catch { /* swallow */ }
    }
    openTasks.clear();

    return proc;
  };

  // 7. Initial attempt
  let proc = await runAttempt(sessionId);
  let clearSession = false;

  // Check for unknown session — retry once
  if (
    sessionId &&
    !proc.timedOut &&
    (proc.exitCode ?? 0) !== 0 &&
    isCodexUnknownSessionError(proc.stdout, proc.stderr)
  ) {
    proc = await runAttempt(null);
    clearSession = true;
  }

  const parsed = parseCodexJsonl(proc.stdout);
  const processErrorCode = deriveErrorCode(proc);

  let errorCode = processErrorCode;
  if (!errorCode && isCodexAuthRequired(proc.stdout, proc.stderr)) {
    errorCode = "auth_required";
    // Codex emits `type: "error"` / `type: "turn.failed"` events but those
    // are generic — the auth-vs-rate-limit distinction lives in the text.
    // Surface an auth_required stream event so consumers wired to onEvent
    // get the same uniform signal as Claude.
    if (ctx.onEvent) {
      try {
        await ctx.onEvent({
          type: "auth_required",
          httpStatus: null,
          reason: parsed.errorMessage && /invalid.*api.*key/i.test(parsed.errorMessage) ? "invalid" : "missing",
          loginCommand: "codex login",
          message: parsed.errorMessage,
          timestamp: new Date().toISOString(),
          providerType: "codex",
          sessionId: parsed.sessionId,
          messageId: null,
          eventId: null,
          turnId: null,
          parentToolCallId: null,
          raw: parsed.finalEvent ?? {},
        });
      } catch { /* swallow */ }
    }
  }

  const errorMessage = (() => {
    if (proc.timedOut) return `Timed out after ${config.timeoutSec ?? 0}s`;
    if (errorCode === "auth_required") return "Codex requires OPENAI_API_KEY.";
    if ((proc.exitCode ?? 0) !== 0) {
      return parsed.errorMessage ?? stripCodexRolloutNoise(proc.stderr).split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? `Codex exited with code ${proc.exitCode ?? -1}`;
    }
    if (parsed.isError) return parsed.errorMessage;
    return null;
  })();

  const resolvedSessionId = parsed.sessionId;
  const resultSessionParams = resolvedSessionId
    ? { sessionId: resolvedSessionId, cwd }
    : null;

  const completedAt = new Date().toISOString();
  const resolvedModel = parsed.model ?? model ?? null;
  const status = proc.aborted ? "aborted" as const
    : proc.timedOut ? "timeout" as const
    : (errorCode || errorMessage) ? "failed" as const
    : "completed" as const;

  if (status === "completed") {
    ctx.onLifecycle?.({ phase: "completed" });
  } else if (status === "aborted") {
    ctx.onLifecycle?.({ phase: "cancelled" });
  } else {
    ctx.onLifecycle?.({ phase: "error", message: errorMessage ?? "Unknown error" });
  }

  return {
    runId,
    exitCode: proc.exitCode,
    signal: proc.signal ?? null,
    status,
    startedAt,
    completedAt,
    durationMs: new Date(completedAt).getTime() - new Date(startedAt).getTime(),
    errorMessage,
    errorCode,
    usage: parsed.usage && resolvedModel
      ? { [resolvedModel]: {
          inputTokens: parsed.usage.inputTokens,
          outputTokens: parsed.usage.outputTokens,
          ...(parsed.usage.cachedInputTokens !== undefined ? { cachedInputTokens: parsed.usage.cachedInputTokens } : {}),
        } }
      : await scanCodexSessionUsage({
          startedAfter: new Date(startedAt),
          threadId: resolvedSessionId ?? undefined,
          codexHome: path.resolve(cwd, env["CODEX_HOME"] ?? path.join(env["HOME"] ?? env["USERPROFILE"] ?? os.homedir(), ".codex")),
        }),
    costUsd: null,
    model: resolvedModel,
    summary: parsed.summary,
    sessionParams: resultSessionParams,
    sessionDisplayId: resolvedSessionId,
    clearSession,
    billingType,
    raw: parsed.finalEvent,
    workspace,
  };
}

/**
 * Codex prefers its stored subscription (`codex login`) over OPENAI_API_KEY
 * when both exist, so env-only detection would wrongly predict "api" whenever
 * OPENAI_API_KEY is set. If the subscription file is present, billing is
 * "subscription" regardless. A custom base URL is external/BYOK billing.
 */
async function codexBillingType(config: ProviderConfig, env: Record<string, string>): Promise<ExecutionResult["billingType"]> {
  if (config.endpoint?.baseUrl) return "api";
  const codexAuthPath = path.join(process.env["CODEX_HOME"] || path.join(os.homedir(), ".codex"), "auth.json");
  const hasCodexSubscription = await fs.stat(codexAuthPath).then((s) => s.isFile(), () => false);
  return hasCodexSubscription ? "subscription" : detectAuth("codex", env).billingType;
}

/** The thread to resume, or null when there is none or it ran in another folder. */
function codexResumeId(sessionParams: Record<string, unknown> | null, cwd: string): string | null {
  if (!sessionParams) return null;
  const id =
    (sessionParams["sessionId"] as string | undefined) ??
    (sessionParams["session_id"] as string | undefined) ??
    (sessionParams["thread_id"] as string | undefined);
  if (!id || typeof id !== "string") return null;
  const sessionCwd = sessionParams["cwd"] as string | undefined;
  if (sessionCwd && path.resolve(sessionCwd) !== path.resolve(cwd)) return null;
  return id;
}
