import { normalizeTitle, throwIfTitleAborted, type NativeTitleOptions } from "../../titles.js";
import { codexPlanToolArgs } from "./plan-tool.js";
import { readLatestCodexTelemetry } from "../../telemetry/codex-durable.js";
import { assertCodexModelTier, codexServiceTierArgs, codexTierId, validateCodexServiceTier } from "./service-tier.js";
import { ServiceTierObserver, serviceTierEvent, ServiceTierConfigurationError } from "../../utils/service-tier.js";
import { TelemetryStore } from "../../telemetry/store.js";
import { codexRateLimits } from "./transcript-normalize.js";
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import type {
  BackgroundTaskReport,
  AgentSession,
  ElicitationResponse,
  CancelResult,
  ClearGoalResult,
  GoalOptions,
  GoalState,
  StopTaskResult,
  SendHandle,
  SendOptions,
  SessionContext,
  SessionRecord,
  SessionState,
  SetGoalResult,
  StreamEvent,
  TurnResult,
  TokenUsage,
  UserInputResponse,
} from "../../types.js";
import { GoalController, normalizeCodexGoalRecord, isTerminalGoalStatus } from "../../goals/index.js";
import { codexGoalCapability } from "./goal-capability.js";
import { createSessionRecord } from "../../sessions/record.js";
import { findBinary } from "../../utils/binary.js";
import { buildEnv, ensurePathInEnv } from "../../utils/env.js";
import { translateEndpoint } from "../../utils/endpoint.js";
import { resolveInstructions } from "../../utils/instructions.js";
import { createToolNameTracker } from "../../utils/tool-names.js";
import { parseCodexStreamLines, parseCodexStreamEvent, codexBackgroundTaskReport, codexMcpToolName, isCodexUnknownSessionError } from "./parse.js";
import { withPlanModePreamble } from "./plan-mode.js";
import { scanCodexSessionUsage } from "./usage-scanner.js";
import { codexSessionCodec } from "./codec.js";
import { parseCollaborationModes, resolveCollaborationModeParam } from "./modes.js";
import {
  codexPermissionConfigArgs,
  codexPermissionThreadParams,
  codexThreadPermissions,
  type CodexThreadPermissions,
} from "./permissions.js";
import { prepareCodexMcp, splitCodexExtraArgs } from "./mcp.js";
import { cleanupCodexSkills, prepareCodexSkills, type CodexSkills } from "./skills.js";

/**
 * Extract a resume thread id from session params (reusing the codec's
 * sessionId / session_id / thread_id alias handling), or null to start fresh.
 */
function readCodexResumeId(
  sessionParams: Record<string, unknown> | null | undefined,
): string | null {
  const decoded = codexSessionCodec.deserialize(sessionParams ?? null);
  const id = decoded?.["sessionId"];
  return typeof id === "string" && id.length > 0 ? id : null;
}

/** One structured question Codex asks via `requestUserInput`, normalized to the
 *  cross-provider AskUserQuestion shape so callers can reuse parseAskUserQuestion. */
interface CodexQuestion {
  id: string;
  header: string;
  question: string;
  options: { label: string; description?: string }[];
  multiSelect?: boolean;
}

/** Pull and normalize the question list out of a `requestUserInput` params blob.
 *  Tolerant of missing/extra fields — drops anything without an id and at least
 *  a question or a header (Codex sometimes sends header-only prompts). */
function parseCodexQuestions(params: Record<string, unknown>): CodexQuestion[] {
  const raw = Array.isArray(params["questions"]) ? params["questions"] : [];
  const out: CodexQuestion[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const q = item as Record<string, unknown>;
    const id = typeof q["id"] === "string" ? q["id"] : "";
    const questionText = typeof q["question"] === "string" ? q["question"] : "";
    const header = typeof q["header"] === "string" ? q["header"] : "";
    if (!id || (!questionText && !header)) continue;
    // Fall back to the header as the prompt text so the bridged AskUserQuestion is
    // never empty and the host can key its answer off the same `question` value.
    const question = questionText || header;
    const options = Array.isArray(q["options"])
      ? q["options"]
          .filter((o): o is Record<string, unknown> => typeof o === "object" && o !== null)
          .map((o) => ({
            label: typeof o["label"] === "string" ? o["label"] : "",
            ...(typeof o["description"] === "string" && o["description"]
              ? { description: o["description"] as string }
              : {}),
          }))
          .filter((o) => o.label.length > 0)
      : [];
    out.push({
      id,
      header,
      question,
      options,
      ...(q["multiSelect"] === true ? { multiSelect: true } : {}),
    });
  }
  return out;
}

function normalizeAnswerValues(raw: unknown): string[] {
  if (typeof raw === "string") return raw.length > 0 ? [raw] : [];
  if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === "string" && v.length > 0);
  return [];
}

/** Translate a host AskUserQuestion answer (keyed by question text or header)
 *  into the Codex `requestUserInput` response shape:
 *  `{ [questionId]: { answers: string[] } }`. A denied response yields {}. */
function buildCodexUserInputAnswers(
  questions: CodexQuestion[],
  resp: UserInputResponse,
): Record<string, { answers: string[] }> {
  const out: Record<string, { answers: string[] }> = {};
  if (!resp.allow) return out;
  const updated =
    resp.updatedInput && typeof resp.updatedInput["answers"] === "object"
      ? (resp.updatedInput["answers"] as Record<string, unknown>)
      : null;
  if (!updated) return out;
  for (const q of questions) {
    const raw = updated[q.question] ?? updated[q.header];
    const values = normalizeAnswerValues(raw);
    if (values.length > 0) out[q.id] = { answers: values };
  }
  return out;
}

/** An MCP tool call Codex has started and not finished (`item/started`, `mcpToolCall`). */
interface InFlightMcpCall {
  itemId: string;
  threadId: string | null;
  server: string;
  tool: string;
  arguments: unknown;
}

/**
 * One line for an MCP tool approval from Codex's `tool_params_display`
 * (`[{ name, display_name, value }]`), e.g.
 * `Repository: acme/web · Branch name: fix/login · Base ref: main`.
 */
function describeMcpToolParams(display: unknown): string | undefined {
  if (!Array.isArray(display)) return undefined;
  const parts: string[] = [];
  for (const entry of display) {
    if (typeof entry !== "object" || entry === null) continue;
    const param = entry as Record<string, unknown>;
    const label = str(param, "display_name") || str(param, "name");
    if (!label) continue;
    const raw = param["value"];
    const value = typeof raw === "string" ? raw : JSON.stringify(raw);
    if (value === undefined) continue;
    parts.push(`${label}: ${value.length > 120 ? `${value.slice(0, 117)}...` : value}`);
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** The elicitation reply Codex expects: `action`, plus `content` only on an accept. */
function elicitationReply(resp: ElicitationResponse): Record<string, unknown> {
  return {
    action: resp.action,
    ...(resp.action === "accept" && resp.content ? { content: resp.content } : {}),
  };
}

/** JSON with object keys sorted, so two argument objects compare by value. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : v) ?? "";
}

/** A pending `send()` whose `result` Promise hasn't settled yet. */
interface PendingResult {
  resolve: (result: TurnResult) => void;
  reject: (err: Error) => void;
  /** Set once the entry has been settled (by result, timeout, abort, or
   *  reject) so the other paths skip it — prevents double-handling. */
  settled?: boolean;
  /** Tear down this send's timeout timer / abort listener. */
  cleanup?: () => void;
  /**
   * Turn generation this send joined. Result delivery drains only the
   * generation it belongs to, so a send that starts a NEW turn while the
   * previous turn's result is still draining cannot be settled by it.
   */
  generation: number;
}

interface TrackedBackgroundTask {
  taskId: string;
  description: string | null;
  summary: string | null;
  parentTaskId: string | null;
  terminal: boolean;
  generation: number;
  activeTurnId: string | null;
}

interface CodexBackgroundTaskState {
  terminal: boolean;
  status: "running" | "completed" | "failed" | "stopped";
  summary: string | null;
}

const BACKGROUND_TASK_POLL_INTERVAL_MS = 2_000;
const BACKGROUND_TASK_READ_TIMEOUT_MS = 5_000;

/** Identity latch for the root turn currently represented by this session. */
/**
 * One turn's outcome, frozen at the terminal frame.
 *
 * Delivery is asynchronous (event chain, and an on-disk usage scan when the
 * stream carried no usage), so reading the live accumulators at delivery time
 * reads whatever turn is running *then*. Snapshotting decouples the two: the
 * accumulators reset immediately and belong to the next turn from that moment.
 */
interface TurnOutcome {
  serviceTier?: import("../../types.js").ServiceTierState;
  summary: string | null;
  isError: boolean;
  errorMessage: string | null;
  wasInterrupted: boolean;
}

interface ActiveTurnReady {
  promise: Promise<string | null>;
  resolve: (turnId: string | null) => void;
  reject: (err: Error) => void;
  settled: boolean;
  /** Monotonic id for this turn, used to fence late result delivery. */
  generation: number;
}

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 helpers
// ---------------------------------------------------------------------------

function parseJson(line: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(line);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch { /* skip */ }
  return null;
}

function str(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  return typeof v === "string" ? v : "";
}

function num(obj: Record<string, unknown>, key: string): number {
  const v = obj[key];
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function asObj(parent: Record<string, unknown>, key: string): Record<string, unknown> {
  const v = parent[key];
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function obj(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
    : [];
}

function codexAgentState(value: unknown): CodexBackgroundTaskState {
  const state = obj(value);
  const nativeStatus = str(state, "status");
  const summary = str(state, "message") || null;
  if (nativeStatus === "completed") return { terminal: true, status: "completed", summary };
  if (nativeStatus === "errored" || nativeStatus === "notFound") {
    return { terminal: true, status: "failed", summary };
  }
  if (nativeStatus === "interrupted" || nativeStatus === "shutdown") {
    return { terminal: true, status: "stopped", summary };
  }
  return { terminal: false, status: "running", summary };
}

/** Discriminated incoming message from the Codex CLI. */
type IncomingMessage =
  | { kind: "response"; id: number; result?: Record<string, unknown>; error?: { code: number; message: string } }
  | { kind: "request"; id: number; method: string; params: Record<string, unknown> }
  | { kind: "notification"; method: string; params: Record<string, unknown> }
  | { kind: "legacy_event"; event: Record<string, unknown> };

function classifyMessage(msg: Record<string, unknown>): IncomingMessage | null {
  // Detect JSON-RPC by *structure*, not by the `jsonrpc:"2.0"` discriminator.
  // codex-cli 0.130.0's `app-server` emits responses without the `jsonrpc`
  // field (technically non-compliant with the spec, but it's what ships).
  // Heuristic: a message is JSON-RPC if it has any of (jsonrpc, id, method).
  const hasJsonRpc = msg["jsonrpc"] === "2.0";
  const hasId = "id" in msg && (typeof msg["id"] === "number" || typeof msg["id"] === "string");
  const hasMethod = "method" in msg && typeof msg["method"] === "string";
  const hasResult = "result" in msg;
  const hasError = "error" in msg;

  if (hasJsonRpc || hasId || hasMethod) {
    const id = hasId
      ? (typeof msg["id"] === "number" ? msg["id"] : parseInt(String(msg["id"]), 10))
      : null;

    if (hasId && hasMethod) {
      return { kind: "request", id: id!, method: msg["method"] as string, params: asObj(msg, "params") };
    }
    if (hasId && (hasResult || hasError)) {
      const errRaw = msg["error"];
      const error = typeof errRaw === "object" && errRaw !== null
        ? { code: num(errRaw as Record<string, unknown>, "code"), message: str(errRaw as Record<string, unknown>, "message") }
        : undefined;
      const result = typeof msg["result"] === "object" && msg["result"] !== null
        ? (msg["result"] as Record<string, unknown>)
        : undefined;
      return { kind: "response", id: id!, result, error };
    }
    if (hasMethod) {
      return { kind: "notification", method: msg["method"] as string, params: asObj(msg, "params") };
    }
  }

  // Legacy NDJSON events (from `codex exec --json` format) — have a `type` field
  if (typeof msg["type"] === "string") {
    return { kind: "legacy_event", event: msg };
  }

  return null;
}

// ---------------------------------------------------------------------------
// createCodexSession
// ---------------------------------------------------------------------------

/** How long the handshake waits for `skills/extraRoots/set` before going on without the skills. */
const SKILL_ROOTS_TIMEOUT_MS = 5_000;

export function createCodexSession(ctx: SessionContext): Promise<AgentSession> {
  return startCodexSession(ctx);
}

/** How a one-shot run with skills starts its session (see ./app-server-execute.ts). */
export interface CodexSessionStartOptions {
  /** `never` gives the run `codex exec`'s policy: nobody is there to answer an approval. */
  approvalPolicy?: "never";
  /** Overrides the sandbox `config` picks, for `codex exec`'s `--sandbox`. */
  sandbox?: CodexThreadPermissions["sandbox"];
  /** Start the thread ephemeral, for `codex exec`'s `--ephemeral`. */
  ephemeral?: boolean;
  /**
   * Stops a startup in progress: the process is killed, the skills removed,
   * and the start rejects. Unlike `ctx.signal`, which closes a started session.
   */
  startupSignal?: AbortSignal;
}

/**
 * `createCodexSession`, typed as the implementation, for one-shot runs with
 * skills that drive it directly. Without an approval handler a session would
 * accept every approval, so those runs pass `approvalPolicy: "never"`.
 */
export async function startCodexSession(
  ctx: SessionContext,
  options: CodexSessionStartOptions = {},
): Promise<CodexSessionImpl> {
  ctx.signal?.throwIfAborted();
  options.startupSignal?.throwIfAborted();
  const config = ctx.config ?? {};
  const permissions: CodexThreadPermissions = {
    ...codexThreadPermissions(config),
    ...(options.approvalPolicy ? { approvalPolicy: options.approvalPolicy } : {}),
    ...(options.sandbox ? { sandbox: options.sandbox } : {}),
  };
  const hasMcpConfig = config.mcpServers !== undefined || config.strictMcpConfig === true;
  const restoredCwd = hasMcpConfig || config.serviceTier !== undefined ? codexSessionCodec.deserialize(ctx.sessionParams)?.["cwd"] : undefined;
  const cwd = ctx.cwd ?? (typeof restoredCwd === "string" ? restoredCwd : process.cwd());

  // Resolve binary
  const resolved = await findBinary("codex", config.command);

  // Build env
  const env = buildEnv(ctx.env);
  ensurePathInEnv(env);
  // Custom endpoint (BYOK / gateway / alt model) — codex needs both a
  // synthesized model_providers block (`-c` args, added below) and the key in env.
  // `unset` is empty for codex (the ambient key never routes to the endpoint).
  const endpointTx = translateEndpoint("codex", config.endpoint);
  Object.assign(env, endpointTx.env);
  for (const key of endpointTx.unset) delete env[key];
  const extra = splitCodexExtraArgs(config.extraArgs);
  extra.configArgs.push(...codexPlanToolArgs(config));
  extra.configArgs.push(...codexServiceTierArgs(config, extra.configArgs));
  const mcp = await prepareCodexMcp(config, resolved, [...endpointTx.args, ...extra.configArgs], cwd, env);
  Object.assign(env, mcp.env);
  await validateCodexServiceTier(config, resolved, [...endpointTx.args, ...extra.configArgs], cwd, env, ctx.signal);

  // Resolve instructions. In plan mode, prepend a preamble so the agent
  // investigates-and-proposes rather than attempting writes that the sandbox
  // will reject. See ./plan-mode.ts for rationale.
  const baseInstructions = await resolveInstructions(config.instructionsFile);
  const instructions = config.planMode
    ? withPlanModePreamble(baseInstructions)
    : baseInstructions;

  // Spawn Codex in interactive JSON-RPC mode via the `app-server` subcommand
  // (codex-cli 0.130.0+; the old top-level `--json` flag was removed).
  //
  // Approval policy and sandbox go in as root `-c` overrides, BEFORE the
  // subcommand: app-server ignores `--sandbox` and
  // `--dangerously-bypass-approvals-and-sandbox` (see ./permissions.ts). The
  // handshake repeats them on the thread itself.
  // Native config flags precede the subcommand; runtime extraArgs follow it.
  const args = [...resolved.prefixArgs];
  args.push(...codexPermissionConfigArgs(permissions));
  // Custom endpoint model_providers overrides are top-level `-c` options, placed
  // with the other top-level flags before the `app-server` subcommand (the
  // position that is always valid for global options).
  if (endpointTx.args.length > 0) args.push(...endpointTx.args);
  args.push(...extra.configArgs, ...mcp.args);
  args.push("app-server");
  args.push(...extra.runtimeArgs);

  // Stage only after other preparation succeeds; cancellation before spawn
  // still owns cleanup even though no session exists yet.
  let skills: CodexSkills | null = null;
  try {
    skills = await prepareCodexSkills(config.skillDirs, cwd);
  } catch { /* non-fatal */ }
  try {
    ctx.signal?.throwIfAborted();
    options.startupSignal?.throwIfAborted();
  } catch (error) {
    await cleanupCodexSkills(skills);
    throw error;
  }
  ctx.onLifecycle?.({ phase: "spawning" });
  const proc = spawn(resolved.bin, args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (proc.pid !== undefined) ctx.onLifecycle?.({ phase: "running", pid: proc.pid });

  if (!proc.stdin || !proc.stdout || !proc.stderr) {
    await cleanupCodexSkills(skills);
    throw new Error("Failed to open stdio on Codex process");
  }

  const session = new CodexSessionImpl(proc, ctx, cwd, config.model ?? null, instructions, skills, permissions, options.ephemeral ?? false);

  // Cancellation must own the process before any startup RPC can block.
  const onAbort = () => { void session.close(); };
  const detachAbort = () => ctx.signal?.removeEventListener("abort", onAbort);
  proc.once("exit", detachAbort);
  proc.once("error", detachAbort);
  ctx.signal?.addEventListener("abort", onAbort, { once: true });
  if (ctx.signal?.aborted) onAbort();

  // Perform JSON-RPC initialize handshake + thread/start
  // Closing rejects every pending request, so a stopped startup throws out of
  // the handshake and lands in the catch below.
  const stopStartup = () => void session.close();
  const startupSignal = options.startupSignal;
  if (startupSignal?.aborted) stopStartup();
  else startupSignal?.addEventListener("abort", stopStartup, { once: true });
  try { await session.handshake(); }
  catch (error) {
    await session.close().catch(() => { /* best effort after failed startup */ });
    throw error;
  }
  finally {
    startupSignal?.removeEventListener("abort", stopStartup);
  }

  return session;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

/**
 * @internal Re-exported for existing import sites; the const now lives in the
 * leaf `goal-capability.ts` so `index.ts` can read it without loading this
 * heavy session module (spec §5.1).
 */
export { codexGoalCapability } from "./goal-capability.js";

export class CodexSessionImpl implements AgentSession {
  private readonly speed: ServiceTierObserver;
  get serviceTier() { return this.speed.snapshot(); }
  private _state: SessionState = "idle";
  /**
   * The root thread represented by this AgentSession. Codex app-server also
   * reports child-agent threads on the same stdout connection, so this id is
   * pinned once discovered and must never be promoted to a child thread.
   */
  private _threadId: string | null = null;
  /** Thread id to resume (from ctx.sessionParams); null starts a fresh thread. */
  private readonly _resumeThreadId: string | null;
  /** Expected root during handshake, cleared when resume falls back to fresh. */
  private _expectedThreadId: string | null;
  private _lineBuffer = "";
  private _nextId = 1;

  // Pending outgoing RPC responses (keyed by request id)
  private _pendingRpc = new Map<number, {
    resolve: (result: Record<string, unknown>) => void;
    reject: (err: Error) => void;
  }>();

  // Pending result-resolvers. With concurrent send, multiple in-flight send()
  // Promises may share a single result event (when the CLI coalesces them
  // into one turn) or get distinct results across turns. On each
  // turn.completed / turn.failed we drain the entire list — every pending
  // Promise resolves with the same TurnResult.
  private _pendingResults: PendingResult[] = [];

  /** Result Promises for sends that haven't settled, tracked so `drain()` can
   *  await the in-flight turn(s) before closing. */
  private _inFlight = new Set<Promise<TurnResult>>();

  /** Set by `drain()`: new `send()` calls are refused while true. */
  private _draining = false;
  /** Shared promise so concurrent / repeated `drain()` calls coalesce. */
  private _drainPromise: Promise<void> | null = null;
  /** Includes cleanup when a stdin failure starts closing before the host does. */
  private _closePromise: Promise<void> | null = null;

  /**
   * Root turn targeted by `interrupt()`. The id is learned asynchronously from
   * the leader `turn/start` response or the root `turn/started` notification.
   * Concurrent sends reuse this latch so a queued response cannot replace the
   * actual active turn.
   */
  private _activeTurnId: string | null = null;
  private _activeTurnReady: ActiveTurnReady | null = null;
  /** Incremented per turn latch. Never reused, so staleness is decidable. */
  private _turnGeneration = 0;
  /** Successful repeated interrupts coalesce until the terminal notification. */
  private _interruptPromise: Promise<void> | null = null;
  /** Prevents a late interrupt request after the terminal frame was observed. */
  private _turnTerminalObserved = false;

  /** Stamps `tool_result.toolName` by correlating with prior `tool_call`s. */
  private readonly _trackToolName = createToolNameTracker();

  /** MCP tool calls started and not yet completed, by item id, for pairing approvals. */
  private readonly _mcpCallsInFlight = new Map<string, InFlightMcpCall>();

  // Per-turn accumulators. Cleared after each result delivery so a subsequent
  // turn's events don't inherit stale values.
  private _turnSummary: string | null = null;
  private _turnUsage: TokenUsage | null = null;
  private _totalUsage: TokenUsage | null = null;
  private _selectedModel: string | null = null;
  private _turnModel: string | null = null;
  private _turnIsError = false;
  private _turnWasInterrupted = false;
  private _turnErrorMessage: string | null = null;
  private _turnStartedAt: Date | null = null;

  /** Child-agent lifecycle is informational and never participates in root turn settlement. */
  private readonly _backgroundTasks = new Map<string, TrackedBackgroundTask>();
  private readonly _backgroundTaskIdsByPath = new Map<string, string>();
  /** One protocol-native thread/read poller per child when Codex does not multiplex its notifications. */
  private readonly _backgroundTaskPollers = new Map<string, {
    generation: number;
    promise: Promise<void>;
  }>();
  /** Cancellable retry delay for each poller. Cleared when the session closes. */
  private readonly _backgroundTaskPollTimers = new Map<string, {
    timer: ReturnType<typeof setTimeout>;
    resolve: () => void;
  }>();

  /**
   * Serial dispatch chain for `onEvent`. Each dispatched event appends a
   * handler invocation; the chain enforces in-order delivery and lets
   * `send()` await all handlers for the turn before resolving. Approval
   * RPCs stay synchronous and are not gated on this chain.
   */
  private _eventChain: Promise<void> = Promise.resolve();

  /** Session-scoped goal engine (best-effort native thread goal + emulation). */
  private readonly _goals: GoalController;

  private readonly telemetry = new TelemetryStore("unknown", "unknown");
  readonly contextUsage = this.telemetry.context;
  readonly rateLimits = this.telemetry.rateLimits;

  constructor(
    private readonly proc: ChildProcess,
    private readonly ctx: SessionContext,
    private readonly cwd: string,
    private readonly model: string | null,
    private readonly instructions: string | null,
    /** The chat's staged skills. Handed over in the handshake, removed on close. */
    private readonly skills: CodexSkills | null = null,
    /** Approval policy and sandbox for the root thread. */
    private readonly permissions: CodexThreadPermissions = codexThreadPermissions(ctx.config),
    /** Start the root thread ephemeral. */
    private readonly ephemeral: boolean = false,
  ) {
    this.speed = new ServiceTierObserver(ctx.config?.serviceTier);
    this._resumeThreadId = readCodexResumeId(ctx.sessionParams);
    this._expectedThreadId = this._resumeThreadId;

    this.telemetry.setRateLimitRefresh(async () => {
      const authRevision = this.telemetry.rateLimitScopeVersion;
      if (this.ctx.config?.endpoint) {
        this.telemetry.setRateLimitSupport("unsupported", "Custom endpoints do not expose Codex account capacity");
        return;
      }
      const account = await this.boundedRpcRequest("account/read", { refreshToken: false }, 5000);
      if (authRevision !== this.telemetry.rateLimitScopeVersion) return;
      const authType = str(asObj(account, "account"), "type");
      if (!["chatgpt"].includes(authType)) {
        this.telemetry.setRateLimitSupport("unsupported", "Codex account rate limits require service-backed authentication");
        return;
      }
      try {
        const response = await this.boundedRpcRequest("account/rateLimits/read", {}, 10_000);
        if (authRevision !== this.telemetry.rateLimitScopeVersion) return;
        const update = codexRateLimits(response, new Date().toISOString(), "replace");
        if (!update) { this.telemetry.unavailableRates("The selected runtime/auth context returned no account rate-limit data"); return; }
        this.dispatchEvent({ type: "rate_limits", update, timestamp: update.snapshot.observedAt,
          providerType: "codex", sessionId: this._threadId, messageId: null, eventId: null,
          turnId: null, parentToolCallId: null, raw: response });
      } catch (error) {
        if (authRevision !== this.telemetry.rateLimitScopeVersion) return;
        if (/method.*not found|unknown method|unsupported/i.test(error instanceof Error ? error.message : "")) {
          this.telemetry.setRateLimitSupport("unsupported", "Selected Codex runtime does not support account/rateLimits/read");
          return;
        }
        throw error;
      }
    });
    this._goals = new GoalController({
      providerType: "codex",
      capability: codexGoalCapability,
      getSessionId: () => this._threadId,
      send: (m) => this.send(m),
      dispatch: (event) => this.dispatchEvent(event),
      // Best-effort native arm. Goal mode is experimental + feature-gated
      // (`features.goals=true`); on builds without it the RPC errors and the
      // controller falls back to emulation. The method name is unconfirmed
      // (see spec §11) — we try the community spelling.
      armNative: async (objective) => {
        if (!this._threadId) return false;
        try {
          // Verified against codex 0.130.0 app-server: method + flat
          // `{threadId, objective}` params, gated on the `experimentalApi`
          // capability (declared in handshake) AND a build where the
          // `thread_goals` table exists (goals enabled in config.toml). When the
          // table is absent the RPC errors and the controller falls back to
          // emulation.
          await this.goalRpc("thread/goal/set", {
            threadId: this._threadId,
            objective,
          });
          return true;
        } catch {
          return false;
        }
      },
      clearNative: async () => {
        if (!this._threadId) return;
        await this.goalRpc("thread/goal/clear", { threadId: this._threadId }).catch(() => {});
      },
    });

    proc.stdout!.setEncoding("utf-8");
    proc.stdout!.on("data", (chunk: string) => this.handleStdout(chunk));

    proc.stderr!.setEncoding("utf-8");
    proc.stderr!.on("data", (chunk: string) => {
      if (this.ctx.onOutput) {
        try { void this.ctx.onOutput("stderr", chunk); } catch { /* swallow */ }
      }
    });

    // Writable errors (notably EPIPE) are independent of ChildProcess errors
    // and may precede exit. Close the transport and settle all pending RPCs.
    proc.stdin!.on("error", () => {
      void this.close().catch(() => { /* best effort transport cleanup */ });
    });

    proc.on("exit", (code, signal) => {
      if (this._state !== "closed") {
        this.telemetry.close();
        this._state = "closed";
        const message = `Codex process exited unexpectedly (code=${code}, signal=${signal})`;
        this.finalizeActiveBackgroundTasks("failed", message, {
          method: "process/exit",
          code,
          signal,
        });
        this.cancelBackgroundTaskPollTimers();
        const err = new Error(message);
        this.rejectAllPending(err);
        // close() is a no-op once closed, so the skills go now.
        void cleanupCodexSkills(this.skills);
      }
    });

    proc.on("error", (err) => {
      if (this._state !== "closed") {
        this.telemetry.close();
        this._state = "closed";
        this.finalizeActiveBackgroundTasks("failed", err.message, {
          method: "process/error",
          message: err.message,
        });
        this.cancelBackgroundTaskPollTimers();
        this.rejectAllPending(err);
        void cleanupCodexSkills(this.skills);
      }
    });
  }

  private cancelBackgroundTaskPollTimers(): void {
    for (const pending of this._backgroundTaskPollTimers.values()) {
      clearTimeout(pending.timer);
      pending.resolve();
    }
    this._backgroundTaskPollTimers.clear();
  }

  private finalizeActiveBackgroundTasks(
    status: "failed" | "stopped",
    summary: string,
    raw: Record<string, unknown>,
  ): void {
    for (const task of this._backgroundTasks.values()) {
      if (task.terminal) continue;
      this.dispatchEvent(this.backgroundTaskEvent(task.taskId, "completed", status, {
        description: task.description,
        summary,
        parentTaskId: task.parentTaskId,
        eventId: this._threadId
          ? `codex:${this._threadId}:background-task:${task.taskId}:session-${status}:completed`
          : null,
        raw,
      }));
    }
  }

  /**
   * Remove and return the pending sends belonging to one turn generation.
   *
   * `undefined` matches entries with no generation, which is how tests that
   * drive the session without `send()` enqueue resolvers.
   */
  private takePendingResults(generation: number | undefined): PendingResult[] {
    const mine: PendingResult[] = [];
    const others: PendingResult[] = [];
    for (const entry of this._pendingResults) {
      (entry.generation === generation ? mine : others).push(entry);
    }
    this._pendingResults = others;
    return mine;
  }

  /** Reject every pending send() Promise and outgoing JSON-RPC call. */
  private rejectAllPending(err: Error): void {
    const pending = this._pendingResults.splice(0);
    for (const p of pending) {
      if (p.settled) continue;
      p.settled = true;
      p.cleanup?.();
      p.reject(err);
    }
    for (const [, p] of this._pendingRpc) p.reject(err);
    this._pendingRpc.clear();
    this.clearActiveTurn(err);
  }

  get sessionId(): string | null { return this._threadId; }
  get state(): SessionState { return this._state; }

  /** Start the identity latch before writing the leader `turn/start` request. */
  private beginActiveTurn(): ActiveTurnReady {
    this.speed.reset();
    let resolveFn!: (turnId: string | null) => void;
    let rejectFn!: (err: Error) => void;
    const promise = new Promise<string | null>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    // A turn can finish without anyone calling interrupt(). Keep a later
    // process-exit rejection from becoming an unhandled promise rejection.
    void promise.catch(() => {});

    const ready: ActiveTurnReady = {
      promise,
      resolve: resolveFn,
      reject: rejectFn,
      settled: false,
      generation: ++this._turnGeneration,
    };
    this._activeTurnId = null;
    this._activeTurnReady = ready;
    this._interruptPromise = null;
    this._turnTerminalObserved = false;
    this._turnWasInterrupted = false;
    return ready;
  }

  /** First root turn id wins for the current latch. */
  private captureActiveTurnId(turnId: string, expected?: ActiveTurnReady): void {
    const ready = this._activeTurnReady;
    if (!turnId || !ready || ready.settled) return;
    if (expected && ready !== expected) return;
    this._activeTurnId = turnId;
    ready.settled = true;
    ready.resolve(turnId);
  }

  private rejectActiveTurnReady(err: Error, expected: ActiveTurnReady): void {
    if (this._activeTurnReady !== expected || expected.settled) return;
    expected.settled = true;
    expected.reject(err);
  }

  /**
   * Clear the current turn and release an interrupt waiting for its id.
   *
   * `expected` fences the clear against a turn that started after the one being
   * torn down. Without it, a late teardown nulls the latch a newer, running
   * turn is relying on, which is the same silent-Stop failure by another route.
   */
  private clearActiveTurn(err?: Error, expected?: ActiveTurnReady): void {
    const ready = this._activeTurnReady;
    if (expected && ready !== expected) return;
    if (ready && !ready.settled) {
      ready.settled = true;
      if (err) ready.reject(err);
      else ready.resolve(null);
    }
    this._activeTurnId = null;
    this._activeTurnReady = null;
    this._interruptPromise = null;
    this._turnTerminalObserved = false;
  }

  /** Mark root turn termination and release an interrupt still awaiting its id. */
  private markTurnTerminalObserved(): void {
    this._turnTerminalObserved = true;
    const ready = this._activeTurnReady;
    if (ready && !ready.settled) {
      ready.settled = true;
      ready.resolve(null);
    }
  }

  /**
   * Durable identity for persistence + later `attachSession`. Null until Codex
   * has assigned a thread id; serializes `{sessionId, cwd}` through the codec so
   * it round-trips back into `thread/resume`.
   */
  describe(): SessionRecord | null {
    if (!this._threadId) return null;
    const params = codexSessionCodec.serialize({ sessionId: this._threadId, cwd: this.cwd });
    if (!params) return null;
    return createSessionRecord({
      providerType: "codex",
      params,
      cwd: this.cwd,
      displayId: codexSessionCodec.getDisplayId?.(params) ?? null,
    });
  }

  // -------------------------------------------------------------------------
  // JSON-RPC send helpers
  // -------------------------------------------------------------------------

  private rpcRequest(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this._state === "closed") return Promise.reject(new Error("Codex session closed"));
    const id = this._nextId++;
    const msg: Record<string, unknown> = { jsonrpc: "2.0", id, method };
    if (params) msg["params"] = params;
    return new Promise((resolve, reject) => {
      this._pendingRpc.set(id, { resolve, reject });
      this.writeRpcRequest(id, msg);
    });
  }

  async readTitle(options: NativeTitleOptions = {}): Promise<string | null> {
    throwIfTitleAborted(options.signal);
    if (!this._threadId) return null;
    const response = await this.boundedRpcRequest("thread/read", { threadId: this._threadId, includeTurns: false }, options.timeoutMs ?? 5000, options.signal);
    return normalizeTitle(asObj(response, "thread")["name"]);
  }

  async setTitle(title: string, options: NativeTitleOptions = {}): Promise<void> {
    throwIfTitleAborted(options.signal);
    const name = normalizeTitle(title);
    if (!name) throw new TypeError("Title must be nonempty");
    if (!this._threadId || this._state === "closed") throw new Error("Session closed or not initialized");
    await this.boundedRpcRequest("thread/name/set", { threadId: this._threadId, name }, options.timeoutMs ?? 5000, options.signal);
  }

  /** A bounded RPC whose pending-map entry is removed if Codex never replies. */
  private boundedRpcRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = BACKGROUND_TASK_READ_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    throwIfTitleAborted(signal);
    if (this._state === "closed") return Promise.reject(new Error("Codex session closed"));
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        this._pendingRpc.delete(id);
      };
      const abort = () => {
        cleanup();
        reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`codex ${method} timed out`));
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
      this._pendingRpc.set(id, {
        resolve: (result) => { cleanup(); resolve(result); },
        reject: (err) => { cleanup(); reject(err); },
      });
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      this.writeRpcRequest(id, { jsonrpc: "2.0", id, method, params });
    });
  }

  /** Install pending state before writing; a failed write cannot leave a waiter or timer behind. */
  private writeRpcRequest(id: number, msg: Record<string, unknown>): void {
    const failWrite = (error: Error | null | undefined) => {
      if (!error) return;
      const pending = this._pendingRpc.get(id);
      this._pendingRpc.delete(id);
      pending?.reject(error);
    };
    try {
      this.proc.stdin!.write(JSON.stringify(msg) + "\n", failWrite);
    } catch (error) {
      failWrite(error instanceof Error ? error : new Error("Codex RPC write failed"));
    }
  }

  /**
   * Bounded RPC for experimental, best-effort methods (the `thread/goal/*`
   * family). An app-server build that doesn't recognize the method may never
   * reply; without this, `setGoal`/`clearGoal`/resume hydration would hang
   * forever. On timeout we reject (callers treat that as "unsupported" and fall
   * back to emulation / skip). A late reply still resolves the pending entry
   * harmlessly; a never-reply is cleaned up by rejectAllPending on close.
   */
  private goalRpc(method: string, params: Record<string, unknown>, timeoutMs = 5000): Promise<Record<string, unknown>> {
    return Promise.race([
      this.rpcRequest(method, params),
      new Promise<never>((_, reject) => {
        const t = setTimeout(() => reject(new Error(`codex ${method} timed out`)), timeoutMs);
        if (typeof t.unref === "function") t.unref();
      }),
    ]);
  }

  private rpcResponse(id: number, result: Record<string, unknown>): void {
    this.proc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  }

  private rpcError(id: number, code: number, message: string): void {
    this.proc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");
  }

  // -------------------------------------------------------------------------
  // Handshake
  // -------------------------------------------------------------------------

  async handshake(): Promise<void> {
    // 1. initialize. Declare `experimentalApi` so the app-server exposes its
    // experimental method surface — notably `thread/goal/{set,get,clear}`, which
    // the server rejects with "requires experimentalApi capability" otherwise
    // (verified against codex 0.130.0 app-server). This is the same capability
    // the official VS Code client declares; it gates access to experimental RPC
    // methods, not turn semantics.
    await this.startupRpc("initialize", {
      clientInfo: { name: "agentex", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    });

    // 1b. The chat's skills, before any thread exists to use them. They're
    // this process's alone: nothing is written to the project or config.
    if (this.skills) await this.setSkillRoots([this.skills.root]);

    // 2. Resume an existing thread when the caller supplied sessionParams,
    //    otherwise start a fresh one. `thread/resume` continues the SAME thread
    //    with its full context retained — distinct from `thread/fork`, which is
    //    a divergent rewind copy. The thread keeps its original cwd/model, so we
    //    pass only the thread id (+ refreshed developer instructions, and the
    //    approval policy and sandbox this session runs with, which may differ
    //    from the ones the thread was created under). MCP-configured and
    //    typed-tier resumes explicitly select cwd; typed tiers also verify the
    //    native response before inference. Restored sessionParams carry cwd.
    const permissionParams = codexPermissionThreadParams(this.permissions);
    if (this._resumeThreadId) {
      const resumeParams: Record<string, unknown> = { threadId: this._resumeThreadId, ...permissionParams };
      if (this.ctx.config?.serviceTier !== undefined) {
        resumeParams["serviceTier"] = codexTierId(this.ctx.config.serviceTier);
        if (this.model) resumeParams["model"] = this.model;
      }
      if (this.ctx.config?.serviceTier !== undefined || this.ctx.config?.mcpServers !== undefined || this.ctx.config?.strictMcpConfig === true) resumeParams["cwd"] = this.cwd;
      if (this.instructions) resumeParams["developerInstructions"] = this.instructions;
      try {
        const res = await this.startupRpc("thread/resume", resumeParams);
        await this.verifyWorkingDirectory(res);
        await this.observeSelectedServiceTier(res);
        const thread = asObj(res, "thread");
        // thread/resume may echo the thread back or return {}; fall back to the
        // id we resumed with so `sessionId` is always populated.
        this._threadId = str(thread, "id") || str(thread, "sessionId") || this._resumeThreadId;
        this._expectedThreadId = this._threadId;
        // Rehydrate a durable Codex goal so getGoal() reflects it immediately
        // (goals live in SQLite, not the transcript, so a resumed thread would
        // otherwise report null until the next goal notification).
        await this.hydrateGoalFromThread();
        try {
          for (const event of await readLatestCodexTelemetry(this._threadId, this.ctx.env)) {
            // Rollouts do not identify the account that observed historical quotas.
            // Restore session context only; live account data must be observed again.
            if (event.type === "context_usage") this.telemetry.observe(event);
          }
        } catch { /* A missing/pruned native transcript is unavailable telemetry. */ }
        return;
      } catch (err) {
        if (this.ctx.signal?.aborted || this._state === "closed") throw err;
        if (err instanceof ServiceTierConfigurationError) throw err;
        if (this.ctx.config?.serviceTier !== undefined && !isCodexUnknownSessionError("", err instanceof Error ? err.message : String(err))) throw err;
        // A failed resume can emit thread/started before its error response.
        // Clear that provisional identity so the fresh thread's init event is
        // accepted instead of being mistaken for a foreign child thread.
        if (this._threadId === this._expectedThreadId) this._threadId = null;
        this._expectedThreadId = null;
        // The thread is unknown to this codex install (different machine, pruned
        // history). Don't fail the whole session — fall back to a fresh thread
        // and surface the downgrade on stderr. The new id flows back out via
        // the next sessionParams snapshot so callers see the session changed.
        if (this.ctx.onOutput) {
          const reason = err instanceof Error ? err.message : String(err);
          try {
            void this.ctx.onOutput(
              "stderr",
              `agentex: codex thread/resume failed for ${this._resumeThreadId}, starting a fresh thread: ${reason}\n`,
            );
          } catch { /* swallow */ }
        }
      }
    }

    // thread/start (fresh)
    const threadParams: Record<string, unknown> = { cwd: this.cwd, ...permissionParams };
    if (this.ephemeral) threadParams["ephemeral"] = true;
    if (this.ctx.config?.serviceTier !== undefined) threadParams["serviceTier"] = codexTierId(this.ctx.config.serviceTier);
    if (this.model) threadParams["model"] = this.model;
    if (this.instructions) threadParams["developerInstructions"] = this.instructions;

    // Apply a chosen collaboration mode (config.modeId) by resolving it against
    // the live mode list. Only on fresh threads — a resumed thread keeps the
    // mode it was created with. Mode discovery is advisory: a failure or an
    // unknown id just falls through to the default mode.
    const modeId = this.ctx.config?.modeId;
    if (modeId) {
      try {
        // Bound the discovery RPC: an older app-server that ignores
        // `collaborationMode/list` would otherwise hang the whole handshake.
        const modesResponse = await this.boundedRpcRequest("collaborationMode/list", {}, 10_000, this.ctx.signal);
        const collaborationMode = resolveCollaborationModeParam(
          parseCollaborationModes(modesResponse),
          modeId,
        );
        if (collaborationMode) {
          // Avoid sending instructions twice: the caller's top-level
          // `developerInstructions` wins, so drop the mode's copy.
          if (this.instructions) delete collaborationMode.settings["developer_instructions"];
          threadParams["collaborationMode"] = collaborationMode;
        }
      } catch { /* modes are advisory — ignore discovery failures */ }
    }

    const res = await this.startupRpc("thread/start", threadParams);
    await this.verifyWorkingDirectory(res);
    await this.observeSelectedServiceTier(res);
    // codex-cli 0.130.0+ shape: { thread: { id, sessionId, ... }, model, ... }
    const thread = asObj(res, "thread");
    this._threadId = str(thread, "id") || str(thread, "sessionId") || null;
    this._expectedThreadId = this._threadId;
  }

  private startupRpc(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.boundedRpcRequest(method, params, 30_000, this.ctx.signal);
  }

  private async verifyWorkingDirectory(response: Record<string, unknown>): Promise<void> {
    if (this.ctx.config?.serviceTier === undefined) return;
    const cwd = str(response, "cwd");
    // Native paths may be canonicalized (for example /var -> /private/var).
    const canonical = (value: string) => realpath(value).catch(() => resolve(value));
    if (!cwd || await canonical(cwd) !== await canonical(this.cwd)) {
      throw new ServiceTierConfigurationError("unavailable", "Codex did not select the requested working directory; no inference was started");
    }
  }

  private async observeSelectedServiceTier(response: Record<string, unknown>): Promise<void> {
    this._selectedModel = str(response, "model") || this.model;
    const tier = this.ctx.config?.serviceTier;
    if (tier !== undefined && tier !== "default") {
      const entries: unknown[] = [];
      let cursor: string | undefined;
      const cursors = new Set<string>();
      do {
        const page = await this.startupRpc("model/list", { includeHidden: true, ...(cursor ? { cursor } : {}) });
        if (Array.isArray(page["data"])) entries.push(...page["data"]);
        cursor = typeof page["nextCursor"] === "string" && page["nextCursor"] ? page["nextCursor"] : undefined;
        if (cursor && cursors.has(cursor)) throw new ServiceTierConfigurationError("discovery_failed", "Codex returned a repeated model catalog cursor");
        if (cursor) cursors.add(cursor);
      } while (cursor);
      assertCodexModelTier(tier, str(response, "model") || this.model || "", entries);
    }
    if (Object.hasOwn(response, "serviceTier")) {
      const selected = typeof response["serviceTier"] === "string" ? codexTierId(response["serviceTier"]) : "default";
      if (tier !== undefined && selected !== codexTierId(tier)) {
        throw new ServiceTierConfigurationError("unavailable", "Codex did not select the requested service tier; no inference was started");
      }
      this.dispatchEvent(serviceTierEvent("codex", { selected }, str(asObj(response, "thread"), "id") || this._threadId));
    } else if (tier !== undefined) {
      throw new ServiceTierConfigurationError("unsupported_runtime", "Codex did not report its selected service tier; update the CLI");
    }
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  async send(message: string, options?: SendOptions): Promise<SendHandle> {
    return this.sendTurn(message, options);
  }

  /**
   * `send`, with what a one-shot run translates from `codex exec` flags:
   * local images after the text (`--image`) and a schema for the final
   * message (`--output-schema`).
   */
  async sendTurn(
    message: string,
    options?: SendOptions,
    extra: { images?: string[]; outputSchema?: unknown } = {},
  ): Promise<SendHandle> {
    if (this._state === "closed") throw new Error("Session is closed");
    if (this._draining) throw new Error("Session is draining — no new sends accepted");

    // No protocol-level guard — Codex's TUI demonstrates queueing of user
    // messages during an active turn, and our wire test (transcript
    // 019e33c3) confirms two `user_message` events recorded across a
    // long-running turn. We bet on the JSON-RPC layer queueing similarly
    // and pass through. If the second `turn/start` lands during the first
    // turn, the per-turn accumulators continue collecting until the result
    // event fires; the result then drains all pending resolvers.
    // Joining the active turn requires that it still be active. The latch
    // survives the terminal frame until deliverTurnResult() clears it, and that
    // gap is real time: it spans `await this._eventChain` (a host persisting
    // events) and, when turn/completed carried no usage, an on-disk usage scan.
    // A send landing in that gap belongs to a NEW turn — joining the dead one
    // would leave it with no interrupt latch and no turn/start capture, so Stop
    // would find nothing to interrupt and return as if it had succeeded.
    const existingTurnReady = this._activeTurnReady;
    const canJoinActiveTurn = existingTurnReady !== null && !this._turnTerminalObserved;
    const isTurnLeader = !canJoinActiveTurn;
    const turnReady = canJoinActiveTurn ? existingTurnReady! : this.beginActiveTurn();

    if (this._state === "idle") {
      this._state = "thinking";
      this._turnStartedAt = new Date();
    }

    // UUID is for API parity with Claude — Codex's JSON-RPC doesn't carry it
    // through the wire protocol, so cancel(uuid) is a no-op for Codex.
    const uuid = randomUUID();

    // Start a turn — the completion comes via notifications, not the RPC response.
    // codex-cli 0.130.0+ expects `input` as a content-block array, not a plain
    // string. The MCP-style shape: [{type:"text", text:"..."}].
    const turnParams: Record<string, unknown> = {
      input: [
        { type: "text", text: message },
        ...(extra.images ?? []).map((imagePath) => ({ type: "localImage", path: imagePath })),
      ],
    };
    if (extra.outputSchema !== undefined) turnParams["outputSchema"] = extra.outputSchema;
    if (this._threadId) turnParams["threadId"] = this._threadId;
    // Codex app-server accepts model and reasoning effort as turn/start
    // overrides. Selected values become defaults for later turns on the same
    // thread, so forwarding the session config here works for fresh and
    // resumed sessions without mutating the user's global config.toml.
    if (this.model) turnParams["model"] = this.model;
    if (this.ctx.config?.effort) turnParams["effort"] = this.ctx.config.effort;
    if (this.ctx.config?.serviceTier !== undefined) turnParams["serviceTier"] = codexTierId(this.ctx.config.serviceTier);

    let resolveFn!: (r: TurnResult) => void;
    let rejectFn!: (e: Error) => void;
    const result = new Promise<TurnResult>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const entry: PendingResult = {
      resolve: resolveFn,
      reject: rejectFn,
      generation: turnReady.generation,
    };
    this._pendingResults.push(entry);

    // Track the in-flight turn so drain() can await it; drop it on settle.
    this._inFlight.add(result);
    void result.catch(() => {}).finally(() => this._inFlight.delete(result));

    // Per-send timeout / abort, falling back to the session-level
    // ProviderConfig.timeoutSec default when no per-call timeout is given.
    this.armSendDeadline(entry, options);

    const turnStart = this.rpcRequest("turn/start", turnParams);
    if (isTurnLeader) {
      void turnStart.then((response) => {
        const turnId = str(asObj(response, "turn"), "id");
        if (turnId) {
          this.captureActiveTurnId(turnId, turnReady);
        }
        // Some app-server versions may omit the id from the response and send
        // it only in turn/started. Keep the latch open for that notification.
      }).catch((err: unknown) => {
        const error = err instanceof Error ? err : new Error(String(err));
        this.rejectActiveTurnReady(error, turnReady);
        this.settleRejectedTurnStart(entry, error, turnReady);
      });
    } else {
      void turnStart.catch((err: unknown) => {
        this.settleRejectedTurnStart(entry, err instanceof Error ? err : new Error(String(err)), turnReady);
      });
    }

    return { uuid, result };
  }

  /**
   * Wire up this send's timeout and/or abort signal. On fire, the active turn
   * is interrupted (`turn/interrupt`) and the send settles with `timeout` /
   * `aborted`. No-op when neither a timeout nor a signal applies.
   */
  private armSendDeadline(entry: PendingResult, options?: SendOptions): void {
    const timeoutSec = options?.timeoutSec ?? this.ctx.config?.timeoutSec;
    const signal = options?.signal;
    const hasTimeout = typeof timeoutSec === "number" && timeoutSec > 0;
    if (!hasTimeout && !signal) return;

    if (signal?.aborted) {
      queueMicrotask(() => this.settleEarly(entry, "aborted"));
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => this.settleEarly(entry, "aborted");
    if (hasTimeout) {
      timer = setTimeout(() => this.settleEarly(entry, "timeout"), timeoutSec! * 1000);
    }
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    entry.cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    };
  }

  /**
   * The app-server rejected this send's `turn/start`, so it started no turn
   * and no turn/completed will ever settle it: settle it now as failed. A
   * turn no other send is still waiting on, and that never got an id, is
   * released too, so the session takes the next send.
   */
  private settleRejectedTurnStart(entry: PendingResult, err: Error, turnReady: ActiveTurnReady): void {
    if (entry.settled) return;
    entry.settled = true;
    entry.cleanup?.();
    const idx = this._pendingResults.indexOf(entry);
    if (idx >= 0) this._pendingResults.splice(idx, 1);
    const othersWaiting = this._pendingResults.some((pending) => pending.generation === turnReady.generation);
    if (!othersWaiting && this._activeTurnReady === turnReady && this._activeTurnId === null) {
      this.clearActiveTurn(err, turnReady);
      if (this._state !== "closed") this._state = "idle";
    }
    entry.resolve({
      summary: null,
      usage: undefined,
      costUsd: null,
      status: "failed",
      errorCode: "turn_start_failed",
      errorMessage: `Codex rejected the turn: ${err.message}`,
    });
  }

  /**
   * Settle a still-pending send early (timeout or abort). Cancels the active
   * turn best-effort and resolves the send's `result` with a synthetic
   * TurnResult. A no-op if the entry already settled (the real result raced
   * ahead). The late real turn-completion later finds the entry already gone.
   */
  private settleEarly(entry: PendingResult, kind: "timeout" | "aborted"): void {
    if (entry.settled) return;
    entry.settled = true;
    entry.cleanup?.();

    const idx = this._pendingResults.indexOf(entry);
    if (idx >= 0) this._pendingResults.splice(idx, 1);

    // Best-effort cancel of the active turn. With concurrent sends this ends
    // the single shared turn for all of them — see SendOptions JSDoc.
    void this.interrupt().catch(() => {});

    entry.resolve({
      summary: null,
      usage: undefined,
      costUsd: null,
      status: kind,
      errorCode: kind,
      errorMessage: kind === "timeout"
        ? "Turn exceeded its timeout and was interrupted"
        : "Turn was aborted",
    });
  }

  async cancel(_uuid: string): Promise<CancelResult> {
    // Codex's JSON-RPC protocol exposes no per-message cancel — only
    // turn-wide `turn/interrupt` (which is what `interrupt()` calls).
    // capabilities.cancelQueuedMessage is false; this is a documented no-op.
    return { cancelled: false };
  }

  async stopTask(_taskId: string): Promise<StopTaskResult> {
    // Codex has no per-task stop control; capabilities.stopTask is false.
    return { stopped: false };
  }

  setGoal(objective: string, options?: GoalOptions): Promise<SetGoalResult> {
    return this._goals.setGoal(objective, options);
  }

  clearGoal(options?: { reason?: "cleared" | "blocked" }): Promise<ClearGoalResult> {
    return this._goals.clearGoal(options);
  }

  getGoal(): GoalState | null {
    return this._goals.getGoal();
  }

  /**
   * Best-effort: read the durable thread goal (`thread/goal/get`) and hydrate the
   * controller so a resumed session reports it. Silently skips when goals are
   * disabled, the table is absent, or there's no active goal.
   */
  private async hydrateGoalFromThread(): Promise<void> {
    if (!this._threadId) return;
    try {
      const res = await this.goalRpc("thread/goal/get", { threadId: this._threadId });
      const goal = asObj(res, "goal");
      if (Object.keys(goal).length === 0) return;
      const fields = normalizeCodexGoalRecord(goal, "model");
      if (!fields || isTerminalGoalStatus(fields.status)) return;
      const state: GoalState = {
        objective: fields.objective,
        status: fields.status,
        met: fields.met,
        enforced: fields.enforced,
        source: fields.source,
        updatedAt: new Date().toISOString(),
      };
      if (fields.tokensUsed !== undefined) state.tokensUsed = fields.tokensUsed;
      if (fields.timeUsedSeconds !== undefined) state.timeUsedSeconds = fields.timeUsedSeconds;
      if (fields.tokenBudget !== undefined) state.tokenBudget = fields.tokenBudget;
      this._goals.hydrate(state);
    } catch {
      /* goals off / unsupported / no goal — leave getGoal() null */
    }
  }

  async interrupt(): Promise<void> {
    if (this._state === "closed") return;
    const ready = this._activeTurnReady;
    if (!ready || this._turnTerminalObserved) return;
    if (this._interruptPromise) return this._interruptPromise;

    const threadId = this._threadId;
    if (!threadId) {
      throw new Error("Cannot interrupt Codex turn before the root thread id is known");
    }
    this._goals.notifyInterrupted(); // don't let an emulated goal auto-continue

    const interruptPromise = (async () => {
      const turnId = this._activeTurnId ?? await ready.promise;
      // The turn may have completed while interrupt() was waiting for the
      // leader turn/start response. In that race, completion is the success.
      if (!turnId || this._activeTurnReady !== ready || this._turnTerminalObserved) return;
      await this.rpcRequest("turn/interrupt", { threadId, turnId });
    })();
    this._interruptPromise = interruptPromise;

    try {
      await interruptPromise;
    } catch (err) {
      // A rejected control request must reach the host instead of becoming a
      // false successful Stop. Clear only this turn's failed attempt so a
      // subsequent click can retry.
      if (this._activeTurnReady === ready && this._interruptPromise === interruptPromise) {
        this._interruptPromise = null;
      }
      throw err;
    }
  }

  async drain(): Promise<void> {
    if (this._state === "closed") return;
    // Coalesce concurrent / repeated drains onto one promise.
    if (this._drainPromise) return this._drainPromise;
    this._draining = true;
    this._drainPromise = (async () => {
      // Let every in-flight turn settle (resolve or reject) before closing, so
      // a running tool finishes rather than being killed mid-flight.
      await Promise.allSettled([...this._inFlight]);
      await this.close();
    })();
    return this._drainPromise;
  }

  /** The app-server process id. */
  get pid(): number | null {
    return this.proc.pid ?? null;
  }

  /**
   * Give this app-server process extra skill roots. An app-server that
   * doesn't know the method (codex-cli before skills/extraRoots/set) runs
   * the chat without them, and says so on stderr.
   */
  private async setSkillRoots(extraRoots: string[]): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Bounded: the app-server answers at once, and an unanswered call must
      // not hold up the session it only adds skills to.
      await Promise.race([
        this.rpcRequest("skills/extraRoots/set", { extraRoots }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer in ${SKILL_ROOTS_TIMEOUT_MS / 1000}s`)), SKILL_ROOTS_TIMEOUT_MS);
        }),
      ]);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      try {
        void this.ctx.onOutput?.(
          "stderr",
          `agentex: codex skills/extraRoots/set failed, so this chat has no skillDirs: ${reason}\n`,
        );
      } catch { /* swallow */ }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  close(): Promise<void> {
    if (this._closePromise) return this._closePromise;
    if (this._state === "closed") return Promise.resolve();
    return this._closePromise = this.closeTransport();
  }

  private async closeTransport(): Promise<void> {
    this.telemetry.close();
    this._state = "closed";
    this.finalizeActiveBackgroundTasks("stopped", "Codex session closed", {
      method: "session/closed",
    });
    this.cancelBackgroundTaskPollTimers();
    // finalizeActiveBackgroundTasks above has already emitted the terminal
    // edges, so nothing downstream needs these records any more.
    this._backgroundTasks.clear();
    this._backgroundTaskIdsByPath.clear();
    this.rejectAllPending(new Error("Codex session closed"));

    this.proc.stdin!.end();

    // Grace window before SIGKILL is configurable via ProviderConfig.graceSec
    // for sessions running long tools.
    const graceSec = this.ctx.config?.graceSec ?? 5;
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(() => {
        this.proc.kill("SIGKILL");
        resolve();
      }, graceSec * 1000);

      this.proc.on("exit", () => {
        clearTimeout(timeout);
        resolve();
      });

      this.proc.kill("SIGTERM");
    });
    await cleanupCodexSkills(this.skills);
  }

  // -------------------------------------------------------------------------
  // Stdout parsing
  // -------------------------------------------------------------------------

  private handleStdout(chunk: string): void {
    if (this.ctx.onOutput) {
      try { void this.ctx.onOutput("stdout", chunk); } catch { /* swallow */ }
    }

    this._lineBuffer += chunk;
    const lines = this._lineBuffer.split("\n");
    this._lineBuffer = lines.pop() ?? "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      this.handleLine(trimmed);
    }
  }

  private handleLine(line: string): void {
    const raw = parseJson(line);
    if (!raw) return;
    const msg = classifyMessage(raw);
    if (!msg) return;

    switch (msg.kind) {
      case "response":
        this.handleRpcResponse(msg);
        break;
      case "request":
        this.handleServerRequest(msg.id, msg.method, msg.params);
        break;
      case "notification":
        this.handleNotification(msg.method, msg.params, line, raw);
        break;
      case "legacy_event":
        this.handleLegacyEvent(msg.event, line);
        break;
    }
  }

  // -------------------------------------------------------------------------
  // RPC response dispatch
  // -------------------------------------------------------------------------

  private handleRpcResponse(msg: { id: number; result?: Record<string, unknown>; error?: { code: number; message: string } }): void {
    const pending = this._pendingRpc.get(msg.id);
    if (!pending) return;
    this._pendingRpc.delete(msg.id);

    if (msg.error) {
      pending.reject(new Error(`JSON-RPC error ${msg.error.code}: ${msg.error.message}`));
    } else {
      pending.resolve(msg.result ?? {});
    }
  }

  // -------------------------------------------------------------------------
  // Server→client requests (tool approval)
  // -------------------------------------------------------------------------

  private handleServerRequest(id: number, method: string, params: Record<string, unknown>): void {
    if (
      method === "item/commandExecution/requestApproval" ||
      method === "item/fileChange/requestApproval"
    ) {
      void this.handleApproval(id, method, params);
    } else if (method === "item/permissions/requestApproval") {
      void this.handlePermissionsApproval(id, params);
    } else if (
      method === "item/tool/requestUserInput" ||
      method === "tool/requestUserInput"
    ) {
      // `tool/requestUserInput` is the legacy method name on older codex builds.
      void this.handleUserInputRequest(id, params);
    } else if (method === "mcpServer/elicitation/request") {
      void this.handleMcpElicitation(id, params);
    } else {
      // A request this file does not handle. Every server request the protocol
      // defines declares required response fields, so the `{}` this used to
      // send was schema-invalid, and Codex read it as a refusal: that is how
      // MCP tool approvals were silently declined before they were handled
      // here. "Method not found" is the honest answer and fails visibly.
      // What's left is opt-in (`attestation/generate`), never sent to a client
      // that registers no dynamic tools and no external auth (`item/tool/call`,
      // `account/chatgptAuthTokens/refresh`), or v1-only (`applyPatchApproval`,
      // `execCommandApproval`).
      this.rpcError(id, -32601, `agentex does not handle the ${method} request`);
    }
  }

  /**
   * Handle `mcpServer/elicitation/request`. Codex sends two kinds.
   *
   * With `_meta.codex_approval_kind: "mcp_tool_call"` it is a tool permission:
   * an MCP tool (a ChatGPT app such as GitHub, or a server in the user's
   * config.toml) that needs a yes before it runs. Codex asks only while the
   * thread's approval policy is on; under `never` with full access it approves
   * these itself. It goes to `onUserInputRequest` like every other approval.
   *
   * Anything else is an MCP elicitation proper, a form or a URL an MCP server
   * asks the user to fill in or open, and goes to `onElicitation`.
   *
   * The reply must carry `action`. Before this was handled, the generic `{}`
   * reply was read as a decline, so every app write failed as "user rejected
   * MCP tool call" with nobody asked.
   */
  private async handleMcpElicitation(id: number, params: Record<string, unknown>): Promise<void> {
    const meta = asObj(params, "_meta");
    if (str(meta, "codex_approval_kind") === "mcp_tool_call") {
      await this.handleMcpToolApproval(id, params, meta);
    } else {
      await this.handleElicitation(id, params);
    }
  }

  private async handleMcpToolApproval(
    id: number,
    params: Record<string, unknown>,
    meta: Record<string, unknown>,
  ): Promise<void> {
    // Host-owned servers enforce their own tool policy. Codex must not ask the
    // host for a duplicate permission on top of that server-side decision.
    if (this.ctx.config?.mcpServers?.some((server) => server.name === str(params, "serverName"))) {
      this.rpcResponse(id, { action: "accept" });
      return;
    }
    const requestThreadId = str(params, "threadId") || null;
    const foreign = this.isForeignThread(requestThreadId);
    if (!foreign) this._state = "waiting_for_approval";
    const restore = () => { if (!foreign) this.restoreStateAfter("waiting_for_approval"); };

    // No host handler: allowed, like the command and file-change approvals.
    if (!this.ctx.onUserInputRequest) {
      this.rpcResponse(id, { action: "accept" });
      restore();
      return;
    }

    // The request names neither the tool nor the call it gates. The call has
    // already started (Codex reports `item/started` before it asks), so pair
    // the two through the in-flight MCP calls.
    const server = str(params, "serverName");
    const toolParams = meta["tool_params"];
    const call = this.findMcpCallForApproval(requestThreadId, server, toolParams);
    const input = call?.arguments ?? toolParams;

    try {
      const resp = await this.ctx.onUserInputRequest({
        toolName: codexMcpToolName(call?.server ?? server, call?.tool ?? null),
        input: input && typeof input === "object" && !Array.isArray(input)
          ? input as Record<string, unknown>
          : {},
        // The call's item id lines the approval up with its tool_call event,
        // as `itemId` does for command approvals. Without a match, a fresh id:
        // hosts key pending approvals on this, so it must never repeat.
        toolUseId: call?.itemId ?? `codex-mcp-approval-${randomUUID()}`,
        // Codex's own question, e.g. `Allow GitHub to run tool "create_branch"?`.
        title: str(params, "message") || undefined,
        displayName: str(meta, "tool_title") || str(meta, "connector_name") || undefined,
        description: describeMcpToolParams(meta["tool_params_display"]),
        ...(foreign && requestThreadId ? { agentId: requestThreadId } : {}),
      });
      // A plain accept runs this one call. Codex also offers "for this
      // session" and "always" (`_meta.persist`), which agentex's yes/no
      // permission has no way to express, so the host is asked each time.
      this.rpcResponse(id, { action: resp.allow ? "accept" : "decline" });
    } catch {
      this.rpcResponse(id, { action: "decline" });
    }

    restore();
  }

  /** An MCP server's form or URL request, for the host's `onElicitation`. Declined without one. */
  private async handleElicitation(id: number, params: Record<string, unknown>): Promise<void> {
    if (!this.ctx.onElicitation) {
      this.rpcResponse(id, { action: "decline" });
      return;
    }

    const requestThreadId = str(params, "threadId") || null;
    const foreign = this.isForeignThread(requestThreadId);
    if (!foreign) this._state = "waiting_for_input";
    const restore = () => { if (!foreign) this.restoreStateAfter("waiting_for_input"); };

    const url = str(params, "url");
    const elicitationId = str(params, "elicitationId");
    const schema = params["requestedSchema"];
    try {
      const resp = await this.ctx.onElicitation({
        mcpServerName: str(params, "serverName"),
        message: str(params, "message"),
        mode: str(params, "mode") === "url" ? "url" : "form",
        ...(url ? { url } : {}),
        ...(elicitationId ? { elicitationId } : {}),
        ...(schema && typeof schema === "object" && !Array.isArray(schema)
          ? { requestedSchema: schema as Record<string, unknown> }
          : {}),
      });
      this.rpcResponse(id, elicitationReply(resp));
    } catch {
      this.rpcResponse(id, { action: "cancel" });
    }

    restore();
  }

  /**
   * Remember the MCP tool calls Codex has started and not finished, on every
   * thread, so an approval request can be paired with the call it gates.
   */
  private trackMcpToolCall(method: string, params: Record<string, unknown>): void {
    if (method !== "item/started" && method !== "item/completed") return;
    const item = asObj(params, "item");
    if (str(item, "type") !== "mcpToolCall") return;
    const itemId = str(item, "id");
    if (!itemId) return;
    if (method === "item/completed") {
      this._mcpCallsInFlight.delete(itemId);
      return;
    }
    this._mcpCallsInFlight.set(itemId, {
      itemId,
      threadId: str(params, "threadId") || null,
      server: str(item, "server"),
      tool: str(item, "tool"),
      arguments: item["arguments"],
    });
  }

  /**
   * The in-flight call an approval is about: on the asking thread and server,
   * the one whose arguments match the approval's `tool_params`, else the most
   * recently started (Codex asks right after it starts a call).
   */
  private findMcpCallForApproval(
    threadId: string | null,
    server: string,
    toolParams: unknown,
  ): InFlightMcpCall | null {
    const candidates = [...this._mcpCallsInFlight.values()].filter((call) =>
      call.server === server && (!threadId || !call.threadId || call.threadId === threadId));
    if (toolParams !== undefined) {
      const wanted = stableJson(toolParams);
      const exact = candidates.find((call) => stableJson(call.arguments) === wanted);
      if (exact) return exact;
    }
    return candidates.at(-1) ?? null;
  }

  /**
   * Leave a waiting-for-input/approval state correctly. A slow host handler can
   * resolve after the turn already ended (deliverTurnResult → idle), so restore
   * to `thinking` only when a turn is still in flight, else `idle` — never clobber
   * a finished turn back to `thinking`.
   */
  private restoreStateAfter(waitingState: "waiting_for_approval" | "waiting_for_input"): void {
    if (this._state !== waitingState) return;
    this._state = this._pendingResults.length > 0 ? "thinking" : "idle";
  }

  private async handleApproval(id: number, method: string, params: Record<string, unknown>): Promise<void> {
    // A child thread's approval still has to be answered — somebody must decide
    // whether that subagent may run its command — but it is not the root turn's
    // business. Driving root state from it would show the session as blocked on
    // approval when the root turn is running fine, and `restoreStateAfter` would
    // then recompute root state from a child's lifecycle. The protocol makes
    // `threadId` mandatory on every approval, so the attribution is free.
    const requestThreadId = str(params, "threadId") || null;
    const foreign = this.isForeignThread(requestThreadId);
    if (!foreign) this._state = "waiting_for_approval";
    const restore = () => { if (!foreign) this.restoreStateAfter("waiting_for_approval"); };

    // Codex's app-server expects `{ decision: "accept" | "decline" | "cancel" }`
    // (NOT `{ approved: boolean }`). agentex's UserInputResponse has no interrupt
    // concept, so allow → accept and deny → decline.
    if (!this.ctx.onUserInputRequest) {
      this.rpcResponse(id, { decision: "accept" });
      restore();
      return;
    }

    const toolName = method === "item/commandExecution/requestApproval"
      ? "command_execution"
      : "file_change";

    try {
      const resp = await this.ctx.onUserInputRequest({
        toolName,
        input: params,
        // `itemId`, not `id` — the protocol has no `id` here, so this was
        // always "". It is the field that lets a host line an approval up with
        // the tool_call event carrying the same item id.
        toolUseId: str(params, "itemId"),
        // FileChangeRequestApprovalParams carries `grantRoot`, never `path`,
        // so file-change approvals reached hosts with no description at all.
        description: str(params, "command")
          || str(params, "grantRoot")
          || str(params, "reason")
          || undefined,
        // Which subagent is asking. The child thread id is also its
        // `background_task.taskId`, so a host can line the approval up with
        // the task it already renders. Absent for the root turn.
        ...(foreign && requestThreadId ? { agentId: requestThreadId } : {}),
      });
      this.rpcResponse(id, { decision: resp.allow ? "accept" : "decline" });
    } catch {
      this.rpcResponse(id, { decision: "decline" });
    }

    restore();
  }

  /**
   * Handle `item/permissions/requestApproval`.
   *
   * Unlike the accept/decline approvals, the response here IS the grant: the
   * schema requires a `permissions` profile, so the generic "ack with `{}` to
   * unblock the turn" fallback this used to land in was schema-invalid.
   * Granting means echoing back the profile the agent asked for; refusing means
   * an empty profile, which is valid and grants nothing beyond what it already
   * has. With no host handler we refuse, because silently widening a sandbox is
   * not a safe default for an unattended session.
   */
  private async handlePermissionsApproval(id: number, params: Record<string, unknown>): Promise<void> {
    const requestThreadId = str(params, "threadId") || null;
    const foreign = this.isForeignThread(requestThreadId);
    if (!foreign) this._state = "waiting_for_approval";
    const restore = () => { if (!foreign) this.restoreStateAfter("waiting_for_approval"); };
    const requested = asObj(params, "permissions");

    if (!this.ctx.onUserInputRequest) {
      this.rpcResponse(id, { permissions: {} });
      restore();
      return;
    }

    try {
      const resp = await this.ctx.onUserInputRequest({
        toolName: "permissions",
        input: params,
        toolUseId: str(params, "itemId"),
        description: str(params, "reason") || undefined,
        ...(foreign && requestThreadId ? { agentId: requestThreadId } : {}),
      });
      this.rpcResponse(id, { permissions: resp.allow ? requested : {} });
    } catch {
      this.rpcResponse(id, { permissions: {} });
    }

    restore();
  }

  /**
   * Handle a Codex `requestUserInput` server→client request: the agent is asking
   * the user one or more structured questions. Maps onto the cross-provider
   * AskUserQuestion shape so callers reuse `parseAskUserQuestion`, then answers
   * back in Codex's `{ answers: { [questionId]: { answers: string[] } } }` shape.
   */
  private async handleUserInputRequest(id: number, params: Record<string, unknown>): Promise<void> {
    // Same scoping as the approval handlers: a child subagent's question still
    // has to be answered, but it is not the root turn's business. Blocking root
    // state on it shows the session as waiting for input when the root turn is
    // running fine. `ToolRequestUserInputParams` requires `threadId`, so the
    // attribution is read from the wire rather than inferred.
    const requestThreadId = str(params, "threadId") || null;
    const foreign = this.isForeignThread(requestThreadId);
    // Questions are user *input*, not a tool-permission gate — distinct state so a
    // host UI can render a question form vs an approval prompt.
    if (!foreign) this._state = "waiting_for_input";
    const restore = () => { if (!foreign) this.restoreStateAfter("waiting_for_input"); };

    const questions = parseCodexQuestions(params);

    // No host handler, or nothing answerable → return empty answers so the
    // agent proceeds without hanging.
    if (!this.ctx.onUserInputRequest || questions.length === 0) {
      this.rpcResponse(id, { answers: {} });
      restore();
      return;
    }

    try {
      const resp = await this.ctx.onUserInputRequest({
        toolName: "AskUserQuestion",
        input: { questions },
        toolUseId: str(params, "itemId") || "codex-user-input",
        // Which subagent is asking, matching its `background_task.taskId`.
        ...(foreign && requestThreadId ? { agentId: requestThreadId } : {}),
      });
      this.rpcResponse(id, { answers: buildCodexUserInputAnswers(questions, resp) });
    } catch {
      this.rpcResponse(id, { answers: {} });
    }

    restore();
  }

  // -------------------------------------------------------------------------
  // Notification handling (v2 format)
  // -------------------------------------------------------------------------

  /** Extract the thread scope carried by a v2 app-server notification. */
  private notificationThreadId(params: Record<string, unknown>): string | null {
    const thread = asObj(params, "thread");
    return str(params, "threadId") || str(thread, "id") || str(thread, "sessionId") || null;
  }

  /**
   * Whether an explicitly-scoped event belongs to another app-server thread.
   * `_expectedThreadId` protects the resume handshake window before `_threadId`
   * has been populated and is cleared if resume falls back to a fresh thread.
   * Unscoped global notifications remain eligible.
   */
  private isForeignThread(threadId: string | null): boolean {
    const rootThreadId = this._threadId ?? this._expectedThreadId;
    return !!threadId && !!rootThreadId && threadId !== rootThreadId;
  }

  private backgroundTaskParentIdForPath(agentPath: string | null): string | null {
    if (!agentPath) return null;
    const separator = agentPath.lastIndexOf("/");
    if (separator <= 0) return null;
    return this._backgroundTaskIdsByPath.get(agentPath.slice(0, separator)) ?? null;
  }

  private agentMessageText(item: Record<string, unknown>): string | null {
    const direct = str(item, "text");
    if (direct) return direct;
    const content = Array.isArray(item["content"]) ? item["content"] : [];
    for (const entry of content) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
      const block = entry as Record<string, unknown>;
      const text = str(block, "text");
      if (text && (str(block, "type") === "output_text" || str(block, "type") === "text")) {
        return text;
      }
    }
    return null;
  }

  private backgroundTaskEvent(
    taskId: string,
    phase: "started" | "progress" | "completed",
    status: "running" | "completed" | "failed" | "stopped",
    options: {
      description?: string | null;
      summary?: string | null;
      parentTaskId?: string | null;
      turnId?: string | null;
      eventId?: string | null;
      /** Set on the edge that actually hands the child's result back. */
      report?: BackgroundTaskReport | null;
      raw: Record<string, unknown>;
    },
  ): Extract<StreamEvent, { type: "background_task" }> {
    const rootThreadId = this._threadId ?? this._expectedThreadId;
    return {
      type: "background_task",
      taskId,
      taskType: "subagent",
      // A Codex subagent is its own thread beside the root one.
      backgrounded: true,
      phase,
      status,
      description: options.description ?? null,
      summary: options.summary ?? null,
      parentTaskId: options.parentTaskId ?? null,
      // Codex identifies children by thread id, not by the id of the
      // `spawn_agent` call that created them, so there is no tool-call link to
      // report here.
      toolUseId: null,
      // Derived, not passed. Four of the five emitters that reach this helper
      // never set it, and the omission was invisible until a host asked why
      // reconciled completions produced no row.
      report: options.report !== undefined
        ? options.report
        : codexBackgroundTaskReport(phase, status, options.summary ?? null),
      timestamp: new Date().toISOString(),
      providerType: "codex",
      sessionId: rootThreadId,
      messageId: null,
      eventId: options.eventId ?? null,
      turnId: options.turnId ?? null,
      parentToolCallId: null,
      raw: options.raw,
    };
  }

  private reconciledBackgroundTaskRaw(
    threadId: string,
    turn: Record<string, unknown> | null,
  ): Record<string, unknown> {
    const error = turn ? str(asObj(turn, "error"), "message") || null : null;
    return {
      method: "thread/read",
      reconciled: true,
      threadId,
      turnId: turn ? str(turn, "id") || null : null,
      status: turn ? str(turn, "status") || null : null,
      error,
    };
  }

  /**
   * Codex 0.144+ represents collaboration as a root collabAgentToolCall item.
   * A completed spawn call only means the child was created. Register every
   * receiver and then follow the child thread itself for the real terminus.
   */
  /** @returns whether the item produced at least one background-task edge. */
  private handleCollabAgentToolCall(
    item: Record<string, unknown>,
    raw: Record<string, unknown>,
    parentTaskId: string | null,
  ): boolean {
    if (this._state === "closed" || !this.ctx.onEvent) return false;
    let dispatched = false;

    const tool = str(item, "tool");
    const states = asObj(item, "agentsStates");
    const receiverIds = stringArray(item["receiverThreadIds"]);
    const taskIds = [...new Set([...receiverIds, ...Object.keys(states)])];
    const canStart = tool === "spawnAgent";
    const metadataOnly = tool === "resumeAgent" || tool === "sendInput";
    const canStopWithoutState = tool === "closeAgent" && str(item, "status") === "completed";

    for (const taskId of taskIds) {
      const previous = this._backgroundTasks.get(taskId);
      const description = str(item, "prompt") || previous?.description || null;
      const resolvedParentTaskId = previous?.parentTaskId ?? parentTaskId;

      // The child thread's own turn/started notification is the only
      // authoritative reactivation edge. Root resume/send calls can arrive
      // before or after that child turn, so they only enrich an active task.
      if (metadataOnly) {
        if (!previous || previous.terminal) continue;
        if (description && description !== previous.description) {
          this.dispatchEvent(this.backgroundTaskEvent(taskId, "progress", "running", {
            description,
            summary: previous.summary,
            parentTaskId: resolvedParentTaskId,
            eventId: this._threadId
              ? `codex:${this._threadId}:background-task:${taskId}:${str(item, "id") || "metadata"}:progress`
              : null,
            raw,
          }));
          dispatched = true;
        }
        continue;
      }

      if (!previous && !canStart) continue;
      if (!canStart && !canStopWithoutState && !(taskId in states)) continue;

      const hasState = taskId in states;
      const state = !hasState && canStopWithoutState
        ? { terminal: true, status: "stopped" as const, summary: null }
        : codexAgentState(states[taskId]);

      if (!previous) {
        this.dispatchEvent(this.backgroundTaskEvent(taskId, "started", "running", {
          description,
          summary: null,
          parentTaskId: resolvedParentTaskId,
          eventId: this._threadId
            ? `codex:${this._threadId}:background-task:${taskId}:started`
            : null,
          raw,
        }));
        dispatched = true;
      } else if (previous.terminal) {
        continue;
      } else if (description && description !== previous.description) {
        // thread/started can beat the richer root collab item. Preserve one
        // start edge, then publish the prompt as ordinary progress metadata.
        this.dispatchEvent(this.backgroundTaskEvent(taskId, "progress", "running", {
          description,
          summary: previous.summary,
          parentTaskId: resolvedParentTaskId,
          eventId: this._threadId
            ? `codex:${this._threadId}:background-task:${taskId}:${str(item, "id") || "metadata"}:progress`
            : null,
          raw,
        }));
        dispatched = true;
      }

      if (state.terminal) {
        this.dispatchEvent(this.backgroundTaskEvent(taskId, "completed", state.status, {
          description,
          summary: state.summary,
          parentTaskId: resolvedParentTaskId,
          eventId: this._threadId
            ? `codex:${this._threadId}:background-task:${taskId}:${str(item, "id") || "state"}:completed`
            : null,
          raw,
        }));
        dispatched = true;
      }
    }
    return dispatched;
  }

  private waitForBackgroundTaskPoll(pollKey: string): Promise<void> {
    if (this._state === "closed") return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._backgroundTaskPollTimers.delete(pollKey);
        resolve();
      }, BACKGROUND_TASK_POLL_INTERVAL_MS);
      if (typeof timer.unref === "function") timer.unref();
      this._backgroundTaskPollTimers.set(pollKey, { timer, resolve });
    });
  }

  private startBackgroundTaskPoller(taskId: string): void {
    if (this._state === "closed") return;
    const task = this._backgroundTasks.get(taskId);
    if (!task || task.terminal) return;
    const existing = this._backgroundTaskPollers.get(taskId);
    if (existing?.generation === task.generation) return;

    const generation = task.generation;
    const pollKey = `${taskId}:${generation}`;
    let poller!: Promise<void>;
    poller = this.pollBackgroundTask(taskId, generation, pollKey).finally(() => {
      if (this._backgroundTaskPollers.get(taskId)?.promise === poller) {
        this._backgroundTaskPollers.delete(taskId);
      }
      const pending = this._backgroundTaskPollTimers.get(pollKey);
      if (pending) clearTimeout(pending.timer);
      this._backgroundTaskPollTimers.delete(pollKey);
    });
    this._backgroundTaskPollers.set(taskId, { generation, promise: poller });
  }

  private async pollBackgroundTask(
    taskId: string,
    generation: number,
    pollKey: string,
  ): Promise<void> {
    while (this._state !== "closed") {
      const task = this._backgroundTasks.get(taskId);
      if (!task || task.generation !== generation || task.terminal) return;

      try {
        const response = await this.boundedRpcRequest("thread/read", {
          threadId: taskId,
          includeTurns: true,
        });
        if (this.observeBackgroundTaskThread(response, taskId, generation)) return;
      } catch {
        // A child can briefly be pendingInit before thread/read can load it.
      }

      const current = this._backgroundTasks.get(taskId);
      if (!current || current.generation !== generation || current.terminal) return;
      await this.waitForBackgroundTaskPoll(pollKey);
    }
  }

  /** Return true once thread/read proves that the child's latest turn ended. */
  private observeBackgroundTaskThread(
    response: Record<string, unknown>,
    taskId: string,
    generation: number,
  ): boolean {
    const task = this._backgroundTasks.get(taskId);
    if (!task || task.generation !== generation || task.terminal) return true;

    const thread = asObj(response, "thread");
    const turns = Array.isArray(thread["turns"])
      ? thread["turns"].map(obj)
      : [];

    const latestTurn = turns[turns.length - 1];
    if (!latestTurn) {
      const threadStatus = str(asObj(thread, "status"), "type");
      if (threadStatus !== "systemError") return false;
      const failureTurn = { status: "systemError", error: { message: "Subagent failed to initialize" } };
      this.dispatchEvent(this.backgroundTaskEvent(taskId, "completed", "failed", {
        description: task.description,
        summary: "Subagent failed to initialize",
        parentTaskId: task.parentTaskId,
        eventId: this._threadId
          ? `codex:${this._threadId}:background-task:${taskId}:system-error:completed`
          : null,
        raw: this.reconciledBackgroundTaskRaw(taskId, failureTurn),
      }));
      return true;
    }

    const nativeStatus = str(latestTurn, "status");
    if (nativeStatus === "inProgress" || !nativeStatus) return false;

    const turnId = str(latestTurn, "id") || null;
    // The child turn/started notification is authoritative for a reactivated
    // generation. thread/read can briefly lag and still end at an older turn.
    if (task.activeTurnId && turnId !== task.activeTurnId) return false;

    const items = Array.isArray(latestTurn["items"])
      ? latestTurn["items"].map(obj)
      : [];
    let summary: string | null = null;
    for (let index = items.length - 1; index >= 0; index--) {
      const item = items[index]!;
      if (str(item, "type") !== "agentMessage") continue;
      summary = this.agentMessageText(item);
      if (summary) break;
    }
    const errorMessage = str(asObj(latestTurn, "error"), "message") || null;
    const status = nativeStatus === "failed"
      ? "failed"
      : nativeStatus === "interrupted" || nativeStatus === "cancelled"
        ? "stopped"
        : "completed";
    this.dispatchEvent(this.backgroundTaskEvent(taskId, "completed", status, {
      description: task.description,
      summary: summary ?? errorMessage,
      parentTaskId: task.parentTaskId,
      turnId,
      eventId: this._threadId && turnId
        ? `codex:${this._threadId}:background-task:${taskId}:${turnId}:completed`
        : null,
      raw: this.reconciledBackgroundTaskRaw(taskId, latestTurn),
    }));
    return true;
  }

  /**
   * Maintain just enough child metadata to turn a later foreign-thread
   * terminal notification into one provider-neutral task event. This reducer
   * is deliberately separate from every root turn accumulator.
   */
  private observeBackgroundTask(event: Extract<StreamEvent, { type: "background_task" }>): boolean {
    const previous = this._backgroundTasks.get(event.taskId);
    // Codex reports `subAgentActivity:interacted` after it forwards a child's
    // final answer to the parent. The authoritative child turn/completed can
    // arrive first, so suppress that late progress edge instead of resurrecting
    // a task that already reached a terminal state. A later child turn/started
    // explicitly reactivates the record below in handleForeignNotification.
    if (previous?.terminal) return false;
    // collabAgentToolCall and child thread/started can both announce the same
    // spawn. The first edge is sufficient and gives hosts one durable start.
    if (previous && event.phase === "started") return false;

    const description = event.description ?? previous?.description ?? null;
    const summary = event.summary ?? previous?.summary ?? null;
    const parentTaskId = event.parentTaskId
      ?? previous?.parentTaskId
      ?? this.backgroundTaskParentIdForPath(description);

    event.description = description;
    event.summary = summary;
    event.parentTaskId = parentTaskId;

    const terminal = event.phase === "completed";
    this._backgroundTasks.set(event.taskId, {
      taskId: event.taskId,
      // `description` survives termination: the reactivation path in
      // handleForeignNotification reads it precisely BECAUSE the record is
      // terminal, and dropping it lost a reactivated child's label forever.
      // It is one bounded string per child. `summary` is the unbounded one —
      // full agent messages, appended per item — and has no reader that
      // outlives the task, so it is released.
      description,
      summary: terminal ? null : summary,
      parentTaskId,
      terminal,
      generation: previous?.generation ?? 0,
      activeTurnId: terminal ? null : event.turnId ?? previous?.activeTurnId ?? null,
    });
    // Kept past termination too: a grandchild can spawn after its parent has
    // finished, and lineage resolves through this index.
    if (description) this._backgroundTaskIdsByPath.set(description, event.taskId);
    // Every registration route converges here, so this is the one place that
    // can guarantee a reconciliation poller exists. Registering by way of the
    // parser's subAgentActivity branch previously produced a task with no
    // safety net at all, wholly dependent on the child notification arriving.
    //
    // Correctness rests on `startBackgroundTaskPoller` and the poll loop both
    // re-reading the record and bailing when it is terminal — NOT on the
    // microtask. The deferral is an optimization: one wire item can emit
    // several edges in a tick (a collab spawn whose child is already finished
    // dispatches `started` then `completed`), and yielding first means the
    // common case declines before spawning a `thread/read` rather than after.
    // Do not remove the terminal checks on the grounds that this defers.
    if (!terminal) queueMicrotask(() => this.startBackgroundTaskPoller(event.taskId));
    return true;
  }

  /**
   * A Codex app-server connection also publishes child thread notifications.
   * They are useful only as background-task metadata. They must never flow
   * through root state, summary, usage, or `resolveTurn()`.
   */
  private handleForeignNotification(
    method: string,
    params: Record<string, unknown>,
    rawLine: string,
    childThreadId: string,
  ): void {
    if (method === "thread/started") {
      const thread = asObj(params, "thread");
      const parentThreadId = str(thread, "parentThreadId") || str(thread, "parent_thread_id");
      const rootThreadId = this._threadId ?? this._expectedThreadId;
      const parentTask = this._backgroundTasks.get(parentThreadId);
      // App-server can publish child thread/started before the corresponding
      // root subAgentActivity item. Register only descendants of this session,
      // not unrelated foreign threads multiplexed by a future server version.
      if (parentThreadId !== rootThreadId && !parentTask) {
        // Say so. A wire shape that omits parentThreadId takes this branch for
        // every child, which silently disables the whole registration and
        // reconciliation path — the safety net that exists precisely because
        // child notifications cannot be relied on. Degrading quietly here
        // hides the one failure this machinery was built to survive.
        if (!parentThreadId && this.ctx.onOutput) {
          try {
            void this.ctx.onOutput(
              "stderr",
              `agentex: codex child thread ${childThreadId} announced no parent thread id; `
              + "background-task tracking and reconciliation are disabled for it\n",
            );
          } catch { /* swallow */ }
        }
        return;
      }

      const source = asObj(thread, "source");
      const subAgent = Object.keys(asObj(source, "subAgent")).length > 0
        ? asObj(source, "subAgent")
        : asObj(source, "subagent");
      const spawnSource = Object.keys(asObj(subAgent, "threadSpawn")).length > 0
        ? asObj(subAgent, "threadSpawn")
        : asObj(subAgent, "thread_spawn");
      const description = str(spawnSource, "agentPath")
        || str(spawnSource, "agent_path")
        || str(thread, "name")
        || str(thread, "agentNickname")
        || str(thread, "agentRole")
        || null;

      this.dispatchEvent({
        type: "background_task",
        taskId: childThreadId,
        taskType: "subagent",
        // A Codex subagent is its own thread beside the root one.
        backgrounded: true,
        phase: "started",
        status: "running",
        description,
        summary: null,
        toolUseId: null,
        report: null,
        parentTaskId: parentThreadId === rootThreadId ? null : parentThreadId,
        timestamp: new Date().toISOString(),
        providerType: "codex",
        sessionId: rootThreadId,
        messageId: null,
        eventId: rootThreadId
          ? `codex:${rootThreadId}:background-task:${childThreadId}:started`
          : null,
        turnId: null,
        parentToolCallId: null,
        raw: parseJson(rawLine) ?? params,
      });
      return;
    }

    const task = this._backgroundTasks.get(childThreadId);
    if (!task) return;

    if (method === "turn/started") {
      if (!task.terminal) return;
      task.terminal = false;
      task.summary = null;
      task.generation += 1;
      const turn = asObj(params, "turn");
      const turnId = str(turn, "id") || str(params, "turnId") || null;
      const rootThreadId = this._threadId ?? this._expectedThreadId;
      this.dispatchEvent({
        type: "background_task",
        taskId: childThreadId,
        taskType: "subagent",
        // A Codex subagent is its own thread beside the root one.
        backgrounded: true,
        phase: "progress",
        status: "running",
        description: task.description,
        summary: null,
        toolUseId: null,
        report: null,
        parentTaskId: task.parentTaskId,
        timestamp: new Date().toISOString(),
        providerType: "codex",
        sessionId: rootThreadId,
        messageId: null,
        eventId: rootThreadId && turnId
          ? `codex:${rootThreadId}:background-task:${childThreadId}:${turnId}:progress`
          : null,
        turnId,
        parentToolCallId: null,
        raw: parseJson(rawLine) ?? params,
      });
      return;
    }

    if (method === "item/completed") {
      const item = asObj(params, "item");
      const itemType = str(item, "type");
      if (itemType === "collabAgentToolCall") {
        this.handleCollabAgentToolCall(item, parseJson(rawLine) ?? params, childThreadId);
        return;
      }
      if ((itemType === "agentMessage" || itemType === "agent_message") && str(item, "phase") !== "commentary") {
        const summary = this.agentMessageText(item);
        if (summary) task.summary = summary;
      }
      return;
    }

    if (method !== "turn/completed" && method !== "turn/failed") return;

    const turn = asObj(params, "turn");
    const turnId = str(turn, "id") || str(params, "turnId") || null;
    const nativeStatus = method === "turn/failed" ? "failed" : str(turn, "status");
    const status = nativeStatus === "failed"
      ? "failed"
      : nativeStatus === "interrupted" || nativeStatus === "cancelled"
        ? "stopped"
        : "completed";
    const errorMessage = str(asObj(turn, "error"), "message")
      || str(params, "message")
      || str(params, "error");
    const rootThreadId = this._threadId ?? this._expectedThreadId;

    this.dispatchEvent({
      type: "background_task",
      taskId: childThreadId,
      taskType: "subagent",
      // A Codex subagent is its own thread beside the root one.
      backgrounded: true,
      phase: "completed",
      status,
      description: task.description,
      summary: task.summary ?? (errorMessage || null),
      parentTaskId: task.parentTaskId,
      toolUseId: null,
      // The child's turn ended and its result is being handed back — the same
      // edge Claude expresses as `task_notification`. Same rule as every other
      // emitter, so a host can render "one row per delivered result" across
      // providers instead of special-casing each one.
      report: codexBackgroundTaskReport("completed", status, task.summary ?? (errorMessage || null)),
      timestamp: new Date().toISOString(),
      providerType: "codex",
      sessionId: rootThreadId,
      messageId: null,
      eventId: rootThreadId && turnId
        ? `codex:${rootThreadId}:background-task:${childThreadId}:${turnId}:completed`
        : null,
      turnId,
      parentToolCallId: null,
      raw: {
        method,
        reconciled: false,
        threadId: childThreadId,
        turnId,
        status: nativeStatus || null,
        error: errorMessage || null,
      },
    });
  }

  private handleNotification(method: string, params: Record<string, unknown>, rawLine: string, raw: Record<string, unknown>): void {
    if (this._state === "closed") return;
    if (method === "account/updated") this.telemetry.resetRates();
    this.trackMcpToolCall(method, params);
    // codex/event — legacy wrapper
    if (method === "codex/event") {
      const innerMsg = str(params, "msg");
      if (innerMsg) {
        // Try to parse inner message
        const inner = parseJson(innerMsg);
        if (inner) this.handleLegacyEvent(inner, innerMsg);
      }
      return;
    }

    // One Codex app-server connection multiplexes notifications for the root
    // thread and any child agents it spawns. An AgentSession represents only
    // its root thread, so foreign items must not change root state/summary and,
    // most importantly, a child turn/completed must not resolve the root send.
    const notificationThreadId = this.notificationThreadId(params);
    if (this.isForeignThread(notificationThreadId)) {
      this.handleForeignNotification(method, params, rawLine, notificationThreadId!);
      return;
    }

    // Map v2 notification methods to processing
    if (method === "thread/started") {
      // codex-cli 0.130.0+ shape: { thread: { id, sessionId, ... } }
      if (!this._threadId) this._threadId = notificationThreadId;
      this.emitStreamEvent(rawLine, raw);
      return;
    }

    if (method === "turn/started") {
      this.captureActiveTurnId(str(asObj(params, "turn"), "id") || str(params, "turnId"));
      // The parser intentionally suppresses this lifecycle-only event.
      this.emitStreamEvent(rawLine, raw);
      return;
    }

    if (method === "thread/tokenUsage/updated") {
      this.observeTokenUsage(params);
      this.emitStreamEvent(rawLine, raw);
      return;
    }

    if (method === "item/started") {
      this._state = "tool_executing";
      this.emitStreamEvent(rawLine, raw);
      return;
    }

    if (method === "item/completed") {
      this._state = "thinking";
      this.extractSummaryFromItem(params);
      const item = asObj(params, "item");
      if (str(item, "type") === "collabAgentToolCall") {
        // Shapes we model become background_task edges. Anything that produced
        // no edge still reaches the host as a raw `unknown` event rather than
        // vanishing — that escape hatch is how unmodeled wire shapes stay
        // visible, and collab is exactly where new shapes keep appearing.
        if (!this.handleCollabAgentToolCall(item, parseJson(rawLine) ?? params, null)) {
          this.emitStreamEvent(rawLine, raw);
        }
        return;
      }
      this.emitStreamEvent(rawLine, raw);
      return;
    }

    if (method === "turn/completed") {
      this.handleTurnCompleted(params);
      return;
    }

    if (method === "turn/failed") {
      this.markTurnTerminalObserved();
      this._turnIsError = true;
      this._turnErrorMessage = str(params, "message") || str(params, "error") || "Turn failed";
      // Emit before resolve so the result event is queued onto _eventChain
      // before resolveTurn awaits it.
      this.emitStreamEvent(rawLine, raw);
      this.resolveTurn();
      return;
    }

    if (method === "error") {
      // A request/turn error notification (e.g. a 4xx from the model API).
      // Capture the message so the trailing `turn/completed` (status "failed")
      // surfaces it. Don't resolve here: `willRetry: true` means the turn
      // continues, and either way `turn/completed` is the turn terminus.
      const msg = str(asObj(params, "error"), "message") || str(params, "message");
      if (msg) this._turnErrorMessage = msg;
      this.emitStreamEvent(rawLine, raw);
      return;
    }

    // Forward unrecognized notifications
    this.emitStreamEvent(rawLine, raw);
  }

  // -------------------------------------------------------------------------
  // Legacy event handling (NDJSON events with `type` field)
  // -------------------------------------------------------------------------

  private handleLegacyEvent(event: Record<string, unknown>, rawLine: string): void {
    if (this._state === "closed") return;
    const type = str(event, "type");
    const eventThreadId =
      str(event, "thread_id") || str(event, "threadId") || str(event, "session_id") || null;

    // Older NDJSON-shaped events can also carry explicit thread scope. Keep
    // the same root-only invariant when that scope is available.
    if (this.isForeignThread(eventThreadId)) return;

    if (type === "thread.started") {
      if (!this._threadId) this._threadId = eventThreadId;
      this.emitStreamEvent(rawLine);
      return;
    }

    if (type === "item.started") {
      this._state = "tool_executing";
      this.emitStreamEvent(rawLine);
      return;
    }

    if (type === "item.completed") {
      this._state = "thinking";
      this.extractSummaryFromItem(event);
      this.emitStreamEvent(rawLine);
      return;
    }

    if (type === "turn.completed") {
      this.handleTurnCompleted(event);
      return;
    }

    if (type === "turn.failed" || type === "error") {
      this.markTurnTerminalObserved();
      this._turnIsError = true;
      this._turnErrorMessage = str(event, "message") || str(event, "error") || "Turn failed";
      // Emit before resolve so the result event is queued onto _eventChain
      // before resolveTurn awaits it.
      this.emitStreamEvent(rawLine);
      this.resolveTurn();
      return;
    }

    this.emitStreamEvent(rawLine);
  }

  // -------------------------------------------------------------------------
  // Shared helpers
  // -------------------------------------------------------------------------

  private extractSummaryFromItem(params: Record<string, unknown>): void {
    const item = typeof params["item"] === "object" && params["item"] !== null
      ? (params["item"] as Record<string, unknown>)
      : params;

    // v2 app-server items are `agentMessage` (camelCase); legacy NDJSON is
    // `agent_message`. Accept both or v2 turns return a null TurnResult.summary.
    const itemType = str(item, "type");
    if (itemType !== "agent_message" && itemType !== "agentMessage") return;

    // Commentary is progress, not the terminal answer. Keep phase-absent
    // legacy events as a compatibility fallback, while known final_answer
    // items remain eligible for TurnResult.summary.
    if (str(item, "phase") === "commentary") return;

    // Direct text (Codex 0.30+)
    const directText = str(item, "text");
    if (directText) {
      this._turnSummary = directText;
      return;
    }

    // Fallback: content array
    const content = Array.isArray(item["content"]) ? item["content"] : [];
    for (const entry of content) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
      const block = entry as Record<string, unknown>;
      if (str(block, "type") === "output_text") {
        const text = str(block, "text");
        if (text) this._turnSummary = text;
      }
    }
  }

  /** Native totals are cumulative across the thread; charge only this turn's
   * increments. Resume replays establish a baseline, and repeated notifications
   * do not charge the same request twice. Foreign threads were filtered above. */
  private observeTokenUsage(params: Record<string, unknown>): void {
    const native = asObj(params, "tokenUsage");
    const total = this.readTokenUsage(asObj(native, "total"));
    if (!total) return;
    const active = this._activeTurnId === str(params, "turnId") && this._activeTurnReady && !this._turnTerminalObserved;
    if (!active && this._activeTurnId && !this._turnTerminalObserved) return;
    if (active) {
      const previous = this._totalUsage;
      const last = this.readTokenUsage(asObj(native, "last"));
      const reset = previous && (total.inputTokens < previous.inputTokens || total.outputTokens < previous.outputTokens);
      const delta = !previous || reset
        ? (this._resumeThreadId || reset ? last : total)
        : { inputTokens: total.inputTokens - previous.inputTokens, outputTokens: total.outputTokens - previous.outputTokens,
          ...(total.cachedInputTokens !== undefined ? { cachedInputTokens: Math.max(0, total.cachedInputTokens - (previous.cachedInputTokens ?? 0)) } : {}) };
      if (delta) {
        const current = this._turnUsage;
        this._turnUsage = { inputTokens: (current?.inputTokens ?? 0) + delta.inputTokens,
          outputTokens: (current?.outputTokens ?? 0) + delta.outputTokens,
          ...(delta.cachedInputTokens !== undefined || current?.cachedInputTokens !== undefined
            ? { cachedInputTokens: (current?.cachedInputTokens ?? 0) + (delta.cachedInputTokens ?? 0) } : {}) };
      }
    }
    this._totalUsage = total;
  }

  private readTokenUsage(usage: Record<string, unknown>): TokenUsage | null {
    const input = usage["inputTokens"] ?? usage["input_tokens"];
    const output = usage["outputTokens"] ?? usage["output_tokens"];
    const cached = usage["cachedInputTokens"] ?? usage["cached_input_tokens"];
    const valid = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
    if (!valid(input) || !valid(output)) return null;
    return { inputTokens: input, outputTokens: output, ...(valid(cached) ? { cachedInputTokens: cached } : {}) };
  }

  private handleTurnCompleted(params: Record<string, unknown>): void {
    this.markTurnTerminalObserved();
    const usage = typeof params["usage"] === "object" && params["usage"] !== null
      ? (params["usage"] as Record<string, unknown>)
      : null;
    if (usage) this._turnUsage = this.readTokenUsage(usage) ?? this._turnUsage;
    const model = str(params, "model");
    if (model) this._turnModel = model;

    // codex 0.130 signals turn failure via `turn/completed` with
    // `turn.status: "failed"` (carrying `turn.error.message`), not always via a
    // separate `turn/failed`. Detect it so the TurnResult + result event report
    // the error instead of a false "completed".
    const turn = asObj(params, "turn");
    const turnStatus = str(turn, "status");
    if (turnStatus === "interrupted" || turnStatus === "cancelled") {
      this._turnWasInterrupted = true;
    } else if (turnStatus === "failed") {
      this._turnIsError = true;
      const msg = str(asObj(turn, "error"), "message");
      this._turnErrorMessage = msg || this._turnErrorMessage || `Turn ${turnStatus}`;
    }

    // Dispatch the synthesized result event BEFORE resolving the turn, so it
    // is queued onto _eventChain and resolveTurn → deliverTurnResult drains
    // it before the awaiting send() returns. We synthesize here (rather than
    // routing the raw turn/completed line through emitStreamEvent) because
    // parseCodexStreamLine yields `text: ""` for turn.completed — the
    // accumulated `_turnSummary` from item.completed events is the useful
    // payload to carry on the result event.
    this.dispatchEvent({
      type: "result",
      text: this._turnIsError ? (this._turnErrorMessage ?? this._turnSummary ?? "") : (this._turnSummary ?? ""),
      costUsd: null,
      isError: this._turnIsError,
      stopReason: null,
      terminalReason: turnStatus || null,
      numTurns: null,
      durationMs: null,
      timestamp: new Date().toISOString(),
      providerType: "codex",
      sessionId: this._threadId,
      messageId: null,
      eventId: null,
      turnId: null,
      parentToolCallId: null,
      raw: params,
    });

    this.resolveTurn();
  }

  private resolveTurn(): void {
    // Bind delivery to the turn that just terminated. Everything below this
    // point can yield (usage scan, event chain), and a send() arriving in the
    // meantime starts a new turn that must not be settled by this result.
    const delivering = this._activeTurnReady;
    const resolvedModel = this._turnModel ?? this._selectedModel ?? this.model;
    let usage = this._turnUsage && resolvedModel
      ? { [resolvedModel]: { ...this._turnUsage } }
      : undefined;

    // Freeze this turn's outcome and clear the accumulators NOW, while we are
    // still synchronous with the terminal frame. Delivery reads the snapshot,
    // so a turn that starts during the async gap below neither inherits these
    // values nor has its own overwritten. Resetting inside beginActiveTurn()
    // instead would not work: the usage-scan path re-reads state after an
    // await, so the new turn's reset would eat the old turn's summary.
    const outcome: TurnOutcome = {
      serviceTier: this.serviceTier,
      summary: this._turnSummary,
      isError: this._turnIsError,
      errorMessage: this._turnErrorMessage,
      wasInterrupted: this._turnWasInterrupted,
    };
    this._turnSummary = null;
    this._turnUsage = null;
    this._turnModel = null;
    this._turnIsError = false;
    this._turnWasInterrupted = false;
    this._turnErrorMessage = null;
    // Captured before clearing: the usage-scan fallback below still needs it.
    const turnStartedAt = this._turnStartedAt;
    this._turnStartedAt = null;

    // Usage precedence: the `turn.completed` payload is authoritative when
    // present (captured above into _turnUsage). Only when the stream carried no
    // usage do we fall back to scanning Codex's on-disk session logs.
    //
    // RACINESS: the disk scan is best-effort and inherently racy — the rollout
    // file may still be flushing when we read it, so a fallback scan can miss the
    // latest turn or read partially-written totals. We therefore scan ONLY when
    // there is no in-band usage, and never let a scan failure fail the turn
    // (usage simply stays undefined). Prefer the in-band payload always.
    if (!usage && turnStartedAt) {
      const startedAt = turnStartedAt;
      const threadId = this._threadId ?? undefined;
      // Fire-and-forget: scan logs then deliver result
      const env = buildEnv(this.ctx.env);
      const codexHome = resolve(this.cwd, env["CODEX_HOME"] ?? join(env["HOME"] ?? env["USERPROFILE"] ?? homedir(), ".codex"));
      void scanCodexSessionUsage({ startedAfter: startedAt, threadId, codexHome }).then((scanned) => {
        usage = scanned;
      }).catch(() => {
        // Non-fatal — usage stays undefined
      }).finally(() => {
        void this.deliverTurnResult(usage, delivering, outcome);
      });
      return;
    }

    void this.deliverTurnResult(usage, delivering, outcome);
  }

  private async deliverTurnResult(
    usage: Record<string, import("../../types.js").TokenUsage> | undefined,
    delivering: ActiveTurnReady | null,
    outcome: TurnOutcome,
  ): Promise<void> {
    const result: TurnResult = {
      ...(outcome.serviceTier ? { serviceTier: outcome.serviceTier } : {}),
      summary: outcome.summary,
      usage,
      costUsd: null,
      status: outcome.wasInterrupted ? "aborted" : outcome.isError ? "failed" : "completed",
      errorCode: outcome.wasInterrupted ? "aborted" : outcome.isError ? "execution_error" : null,
      errorMessage: outcome.wasInterrupted ? "Turn was interrupted" : outcome.errorMessage,
    };

    // Drain pending onEvent handlers so callers awaiting send() see a settled
    // DB / log / UI state by the time TurnResult resolves. The chain snapshot
    // here covers every event queued up to and including the result event;
    // later events extend the chain but aren't awaited.
    await this._eventChain;

    // The await above yields the event loop; the process may have exited
    // (or the session closed) during that window, in which case the exit
    // handler already rejected the turn and set state to "closed". Don't
    // overwrite that with "idle" — it would falsely advertise a usable
    // session whose stdin is dead.
    if (this._state === "closed") return;

    // A send() that landed while this delivery was suspended has already begun
    // a new turn and owns the session. Its result is still owed to it, so this
    // delivery settles only its OWN generation and touches neither the state
    // nor the interrupt latch the new turn needs to stay stoppable.
    //
    // `delivering === null` must take this branch too. A duplicate terminal
    // frame for an already-delivered turn (codex can report failure through
    // both `turn/completed` with a failed status and a separate `turn/failed`)
    // reaches here with a null latch, and exempting it restored every symptom
    // the fence exists to prevent: silent Stop, idle-while-running, and a
    // stale settle.
    const superseded = this._activeTurnReady !== delivering;

    // Drain the pending send() resolvers belonging to this turn. Several
    // concurrent sends coalesced into one turn share the same TurnResult; a
    // send from a later turn is left in place for its own delivery.
    const pending = this.takePendingResults(delivering?.generation);

    if (!superseded) {
      this._state = "idle";
      // Accumulators were already snapshotted and cleared in resolveTurn().
      this.clearActiveTurn(undefined, delivering ?? undefined);
    }

    for (const p of pending) {
      // Skip sends already settled early by timeout / abort.
      if (p.settled) continue;
      p.settled = true;
      p.cleanup?.();
      p.resolve(result);
    }

    // Advance any emulated goal loop now that the turn has fully settled.
    void this._goals.onTurnSettled(result);
  }

  private emitStreamEvent(rawLine: string, raw?: Record<string, unknown>): void {
    // Observe native state and telemetry even without a subscriber. Reuse the
    // transport's decoded payload when available.
    // Pass current threadId so NDJSON-shaped events (via codex/event wrapper)
    // carry sessionId. v2 notifications parse threadId from params directly
    // and ignore this arg.
    for (const event of raw ? parseCodexStreamEvent(raw, this._threadId) : parseCodexStreamLines(rawLine, this._threadId)) {
      this.dispatchEvent(event);
    }
  }

  /**
   * Queue an event for in-order delivery to `onEvent`. Each call appends a
   * `.then` to `_eventChain` so handler N+1 only starts after handler N's
   * returned promise settles. Errors are swallowed inside the chain so a
   * throwing handler does not break delivery of subsequent events.
   */
  private dispatchEvent(event: StreamEvent): void {
    this.speed.observe(event);
    this.telemetry.observe(event);
    if (event.type === "background_task" && !this.observeBackgroundTask(event)) return;
    // Track native goal_status transitions (keeps getGoal() accurate).
    this._goals.observe(event);
    const cb = this.ctx.onEvent;
    if (!cb) return;
    // Codex emits no native per-event uuid. Where the v2 components exist,
    // synthesize a documented, replay-stable identity so hosts get an
    // idempotency key for live captures:
    //   codex:<threadId>:<turnId>:<itemId>:<eventType>
    // This is an UPSERT key, not a uniqueness guarantee — repeated updates to
    // the same item (e.g. streaming text on one agent_message) intentionally
    // share an id; the last write wins. It also does NOT match the transcript
    // reader's `codex:<sessionId>:<offset>` scheme (different wire vocabulary
    // on disk) — cross-shape dedup remains a host concern.
    const eventThreadId = event.sessionId ?? this._threadId;
    if (!event.eventId && eventThreadId && event.turnId && event.messageId) {
      event.eventId = `codex:${eventThreadId}:${event.turnId}:${event.messageId}:${event.type}`;
    }
    // Enrich synchronously (in stream order) so tool_result events carry the
    // name of the tool_call they answer.
    const enriched = this._trackToolName(event);
    this._eventChain = this._eventChain.then(async () => {
      try { await cb(enriched); } catch { /* swallow */ }
    });
  }
}
