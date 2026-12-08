import { observeExecution } from "../../telemetry/integration.js";
import { withOpenCodePlanTool } from "./plan-tool.js";
import { createWholeListPlanTracker } from "../../utils/plan.js";
import * as path from "node:path";
import type { ExecutionContext, ExecutionResult, StreamEvent } from "../../types.js";
import { findBinary } from "../../utils/binary.js";
import { buildEnv, ensurePathInEnv } from "../../utils/env.js";
import { runChildProcess, deriveErrorCode } from "../../utils/process.js";
import { resolveInstructions } from "../../utils/instructions.js";
import { prepareWorkspace } from "../../utils/workspace.js";
import type { PreparedWorkspace } from "../../utils/workspace.js";
import { uuidv7 } from "../../utils/uuid.js";
import {
  parseOpenCodeJsonl,
  parseOpenCodeStreamLine,
  isOpenCodeUnknownSessionError,
  isOpenCodeAuthRequired,
} from "./parse.js";
import { assertOpenCodeMcpSessionFolder, prepareOpenCodeMcp } from "./mcp-config.js";
import { prepareOpenCodeSkillConfig } from "./skill-config.js";
import { isOpenCodeV2Binary } from "./v2.js";
import { openCodeVariant, resolveOpenCodeV2Model } from "./effort.js";
import { OpenCodeEffortWithoutModelError, OpenCodeMcpIsolationError } from "../../types.js";
import { acquireOpenCodeServer, type OpenCodeServerHandle } from "./server.js";

export function executeOpenCodeProvider(ctx: ExecutionContext): Promise<ExecutionResult> {
  return observeExecution(ctx, { context: false, rates: false }, executeOpenCodeProviderInner);
}

async function executeOpenCodeProviderInner(ctx: ExecutionContext): Promise<ExecutionResult> {
  const runId = ctx.runId ?? uuidv7();
  let cwd = ctx.cwd ?? process.cwd();
  const model = ctx.model ?? ctx.config?.model ?? "";
  const config = ctx.config ?? {};
  const startedAt = new Date().toISOString();

  // 1. Resolve binary
  ctx.onLifecycle?.({ phase: "preparing", step: "binary" });
  let resolvedBinary;
  try {
    resolvedBinary = await findBinary("opencode", config.command);
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : "Binary not found";
    const completedAt = new Date().toISOString();
    if (ctx.onEvent) {
      try {
        await ctx.onEvent({
          type: "result",
          text: errorMessage,
          costUsd: null,
          isError: true,
          stopReason: null,
          terminalReason: "failed",
          numTurns: null,
          durationMs: new Date(completedAt).getTime() - new Date(startedAt).getTime(),
          timestamp: completedAt,
          providerType: "opencode",
          sessionId: null,
          messageId: null,
          eventId: null,
          turnId: null,
          parentToolCallId: null,
          raw: {},
        });
      } catch {
        // A host event handler cannot fail the execution.
      }
    }
    ctx.onLifecycle?.({ phase: "error", message: errorMessage });
    return {
      runId,
      exitCode: null,
      signal: null,
      status: "failed" as const,
      startedAt,
      completedAt,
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

  // 3. Build env
  const ambientEnv = buildEnv(ctx.env);
  ensurePathInEnv(ambientEnv);
  // OpenCode 2 ships `todowrite` switched off; `planTools` turns it on.
  const baseEnv = config.planTools ? withOpenCodePlanTool(ambientEnv) : ambientEnv;

  // 3. Resolve instructions
  ctx.onLifecycle?.({ phase: "preparing", step: "instructions" });
  const instructions = await resolveInstructions(config.instructionsFile);
  const fullPrompt = instructions ? `${instructions}\n\n${ctx.prompt}` : ctx.prompt;

  // 4. Inject skills through an isolated OpenCode config directory.
  ctx.onLifecycle?.({ phase: "preparing", step: "skills" });
  const skillConfig = await prepareOpenCodeSkillConfig(baseEnv, config.skillDirs);

  let mcpServer: OpenCodeServerHandle | null = null;
  try {
  const mcp = await prepareOpenCodeMcp({
    config,
    binary: resolvedBinary,
    env: skillConfig.env,
    cwd,
    onNotice: (message) => { Promise.resolve(ctx.onOutput?.("stderr", message)).catch(() => {}); },
  });
  mcpServer = mcp.server;
  if (mcpServer && config.extraArgs?.some((arg) => /^(?:--(?:server|standalone|worktree|session)(?:=|$)|-[ws])/.test(arg))) {
    throw new OpenCodeMcpIsolationError("Strict MCP runs use the verified server and folder. Use config.workspace and sessionParams to select a worktree or session.");
  }
  // OpenCode's run client reads PWD before process.cwd(). Use the folder whose
  // location on the verified server contains the host MCP registrations.
  const env = mcpServer
    ? { ...mcp.env, PWD: path.resolve(cwd), OPENCODE_PASSWORD: mcpServer.password }
    : mcp.env;

  // 4. Determine session resume
  const sessionParams = ctx.sessionParams ?? null;
  const sessionId = (() => {
    if (!sessionParams) return null;
    const id =
      (sessionParams["sessionId"] as string | undefined) ??
      (sessionParams["session_id"] as string | undefined) ??
      (sessionParams["sessionID"] as string | undefined);
    if (!id || typeof id !== "string") return null;
    const sessionCwd = sessionParams["cwd"] as string | undefined;
    if (sessionCwd && path.resolve(sessionCwd) !== path.resolve(cwd)) return null;
    return id;
  })();
  if (mcpServer && sessionId) await assertOpenCodeMcpSessionFolder(mcpServer, sessionId, cwd);

  const isV2 = mcpServer !== null || await isOpenCodeV2Binary(resolvedBinary.bin, resolvedBinary.prefixArgs);

  // 5. Build args. Effort reaches OpenCode as the model's variant (effort.ts).
  // OpenCode 2 takes it only as `model#variant`, so without a model it goes on
  // the resumed session's model, else the default, rather than being dropped.
  const variant = openCodeVariant(config);
  let runModel = model;
  if (isV2 && variant && !runModel) {
    const server = mcpServer ?? await acquireOpenCodeServer(resolvedBinary.bin, resolvedBinary.prefixArgs, env, cwd);
    try {
      const base = await resolveOpenCodeV2Model(server.client, sessionId);
      if (!base) throw new OpenCodeEffortWithoutModelError();
      runModel = `${base.providerID}/${base.id}`;
    } finally {
      if (server !== mcpServer) server.release();
    }
  }
  const buildArgs = (resumeSessionId: string | null): string[] => {
    const args = [...resolvedBinary.prefixArgs, "run", "--format", "json"];
    if (mcpServer) args.push("--server", mcpServer.client.baseUrl);
    else if (isV2) args.push("--standalone");
    if (resumeSessionId) args.push("--session", resumeSessionId);
    if (isV2) {
      if (runModel) {
        const formattedModel = variant && !runModel.includes("#")
          ? `${runModel}#${variant}`
          : runModel;
        args.push("--model", formattedModel);
      }
      if ((config.unattendedPermissionPolicy ?? "allow") === "allow") {
        args.push("--auto");
      }
    } else {
      if (model) args.push("--model", model);
      if (variant) args.push("--variant", variant);
    }
    const agent = config.planMode ? "plan" : (config.modeId ?? config.mode);
    if (agent) args.push("--agent", agent);
    if (config.extraArgs) args.push(...config.extraArgs);
    return args;
  };

  // 6. Run attempt
  const runAttempt = async (resumeSessionId: string | null) => {
    const args = buildArgs(resumeSessionId);
    let lineBuffer = "";
    // The plan follows the `todowrite` call that changed it, as in a session.
    const trackPlan = createWholeListPlanTracker(new Set(["todowrite"]));
    const emitParsed = async (event: StreamEvent | null): Promise<void> => {
      if (!event || !ctx.onEvent) return;
      try { await ctx.onEvent(event); } catch { /* swallow */ }
      const plan = trackPlan(event);
      if (plan) {
        try { await ctx.onEvent(plan); } catch { /* swallow */ }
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
        if (ctx.onOutput) {
          try { await ctx.onOutput(stream, chunk); } catch { /* swallow */ }
        }

        if (stream === "stdout" && ctx.onEvent) {
          lineBuffer += chunk;
          const lines = lineBuffer.split("\n");
          lineBuffer = lines.pop() ?? "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            await emitParsed(parseOpenCodeStreamLine(trimmed));
          }
        }
      },
    });

    if (lineBuffer.trim() && ctx.onEvent) {
      await emitParsed(parseOpenCodeStreamLine(lineBuffer.trim()));
    }

    return proc;
  };

  // 7. Initial attempt
  let proc = await runAttempt(sessionId);
  let clearSession = false;

  // 8. Check for unknown session — retry once
  if (
    sessionId &&
    !proc.timedOut &&
    (proc.exitCode ?? 0) !== 0 &&
    isOpenCodeUnknownSessionError(proc.stdout, proc.stderr)
  ) {
    proc = await runAttempt(null);
    clearSession = true;
  }

  // 9. Parse result
  const parsed = parseOpenCodeJsonl(proc.stdout);
  const processErrorCode = deriveErrorCode(proc);

  let errorCode = processErrorCode;
  if (!errorCode && parsed.errorMessage) {
    errorCode = "execution_error";
  }
  if (!errorCode && isOpenCodeAuthRequired(proc.stdout, proc.stderr)) {
    errorCode = "auth_required";
    if (ctx.onEvent) {
      try {
        await ctx.onEvent({
          type: "auth_required",
          httpStatus: null,
          reason: "missing",
          loginCommand: "opencode auth login",
          message: parsed.errorMessage,
          timestamp: new Date().toISOString(),
          providerType: "opencode",
          sessionId: parsed.sessionId,
          messageId: null,
          eventId: null,
          turnId: null,
          parentToolCallId: null,
          raw: {},
        });
      } catch { /* swallow */ }
    }
  }

  const errorMessage = (() => {
    if (proc.timedOut) return `Timed out after ${config.timeoutSec ?? 0}s`;
    if (errorCode === "auth_required") return "OpenCode requires API key configuration.";
    if (parsed.errorMessage) return parsed.errorMessage;
    if ((proc.exitCode ?? 0) !== 0 && !parsed.summary) {
      const stderrLine = proc.stderr.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
      return stderrLine ?? `OpenCode exited with code ${proc.exitCode ?? -1}`;
    }
    return null;
  })();

  const resolvedSessionId = parsed.sessionId;
  const resultSessionParams = resolvedSessionId ? { sessionId: resolvedSessionId, cwd } : null;
  const completedAt = new Date().toISOString();
  const resolvedModel = runModel || null;
  const status = proc.aborted ? "aborted" as const
    : proc.timedOut ? "timeout" as const
    : (errorCode || errorMessage) ? "failed" as const
    : "completed" as const;

  if (ctx.onEvent) {
    try {
      await ctx.onEvent({
        type: "result",
        text: parsed.summary ?? errorMessage ?? "",
        costUsd: parsed.costUsd,
        isError: status !== "completed",
        stopReason: null,
        terminalReason: status,
        numTurns: null,
        durationMs: new Date(completedAt).getTime() - new Date(startedAt).getTime(),
        timestamp: completedAt,
        providerType: "opencode",
        sessionId: resolvedSessionId,
        messageId: null,
        eventId: null,
        turnId: null,
        parentToolCallId: null,
        raw: {},
      });
    } catch {
      // A host event handler cannot fail the execution.
    }
  }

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
      ? { [resolvedModel]: { inputTokens: parsed.usage.inputTokens, outputTokens: parsed.usage.outputTokens, cachedInputTokens: parsed.usage.cachedInputTokens } }
      : undefined,
    costUsd: parsed.costUsd,
    model: resolvedModel,
    summary: parsed.summary,
    sessionParams: resultSessionParams,
    sessionDisplayId: resolvedSessionId,
    clearSession,
    billingType: "api",
    raw: null,
    workspace,
  };
  } finally {
    mcpServer?.release();
    await skillConfig.cleanup();
  }
}
