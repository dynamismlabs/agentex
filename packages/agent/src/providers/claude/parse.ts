import { isoTime, metadata, nonnegative, record, textValue } from "../../utils/jsonl-lines.js";
import type {
  AuthRequiredReason,
  BaseStreamEventFields,
  ModelUsage,
  ContextUsage, RateLimitApplicability, RateLimitBucket, RateLimitUpdate,
  RateLimitInfo,
  StreamEvent,
} from "../../types.js";
import { normalizeClaudeGoalAttachment, type NormalizedGoalFields } from "../../goals/normalize.js";

const PROVIDER_TYPE = "claude";

/** Shell command users run outside an interactive Claude session to
 * re-authenticate. Surfaced on `auth_required` events. The in-CLI slash
 * command is `/login`; this is the equivalent for hosts that are spawning
 * `claude` as a subprocess and need to prompt the user to log in
 * externally. */
export const CLAUDE_LOGIN_COMMAND = "claude auth login";

export interface ClaudeParsedResult {
  sessionId: string | null;
  model: string | null;
  /**
   * Per-model usage from Claude's `modelUsage` result payload (rich) or
   * synthesized from the final `result.usage` when `modelUsage` is absent.
   */
  modelUsage: Record<string, ModelUsage> | null;
  costUsd: number | null;
  summary: string | null;
  isError: boolean;
  errorCode: string | null;
  /** Populated when the final result event carries these fields. */
  stopReason: string | null;
  terminalReason: string | null;
  numTurns: number | null;
  durationApiMs: number | null;
  permissionDenials: unknown[] | null;
  rateLimits: RateLimitInfo[];
  /** The final `result` event verbatim, or null if none was seen. */
  finalEvent: Record<string, unknown> | null;
}

function parseJson(line: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(line);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Skip malformed lines
  }
  return null;
}

function asString(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseObject(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function baseFieldsFromEvent(
  event: Record<string, unknown>,
  messageId: string | null,
): BaseStreamEventFields {
  return {
    timestamp: isoTime(event["timestamp"]) ?? new Date().toISOString(),
    providerType: PROVIDER_TYPE,
    sessionId: asNullableString(event["session_id"]),
    messageId,
    eventId: asNullableString(event["uuid"]),
    turnId: null, // Claude doesn't model turns explicitly
    parentToolCallId: asNullableString(event["parent_tool_use_id"]),
    raw: event,
  };
}

/** Build a normalized `goal_status` event from Claude goal fields + envelope. */
function goalEventFromFields(
  fields: NormalizedGoalFields,
  event: Record<string, unknown>,
): StreamEvent {
  const ev: Extract<StreamEvent, { type: "goal_status" }> = {
    type: "goal_status",
    objective: fields.objective,
    status: fields.status,
    met: fields.met,
    enforced: fields.enforced,
    source: fields.source,
    ...baseFieldsFromEvent(event, null),
  };
  if (fields.blockedReason !== undefined) ev.blockedReason = fields.blockedReason;
  return ev;
}

function rateLimitFromEvent(event: Record<string, unknown>): RateLimitInfo | null {
  const info = parseObject(event["rate_limit_info"]);
  if (Object.keys(info).length === 0) return null;
  const resetsAt = info["resetsAt"];
  const overageResetsAt = info["overageResetsAt"];
  const resetEpoch =
    typeof resetsAt === "number" && Number.isFinite(resetsAt) ? resetsAt :
    typeof overageResetsAt === "number" && Number.isFinite(overageResetsAt) ? overageResetsAt :
    null;
  return {
    status: asString(info["status"], "unknown"),
    limitType: asNullableString(info["rateLimitType"]),
    resetAt: resetEpoch !== null ? isoTime(resetEpoch, "seconds") ?? null : null,
    overageStatus: asNullableString(info["overageStatus"]),
    isUsingOverage: typeof info["isUsingOverage"] === "boolean" ? info["isUsingOverage"] : null,
  };
}

function modelUsageFromResult(
  result: Record<string, unknown>,
  fallbackModel: string | null,
): Record<string, ModelUsage> | null {
  const perModel = parseObject(result["modelUsage"]);
  const modelKeys = Object.keys(perModel);
  if (modelKeys.length > 0) {
    const out: Record<string, ModelUsage> = {};
    for (const key of modelKeys) {
      const entry = parseObject(perModel[key]);
      const usage: ModelUsage = {
        inputTokens: asNumber(entry["inputTokens"], 0),
        outputTokens: asNumber(entry["outputTokens"], 0),
      };
      const cacheRead = asNumber(entry["cacheReadInputTokens"], 0);
      if (cacheRead > 0) usage.cachedInputTokens = cacheRead;
      const cacheCreation = asNumber(entry["cacheCreationInputTokens"], 0);
      if (cacheCreation > 0) usage.cacheCreationInputTokens = cacheCreation;
      const cost = asNullableNumber(entry["costUSD"]);
      if (cost !== null) usage.costUsd = cost;
      const webSearch = asNumber(entry["webSearchRequests"], 0);
      if (webSearch > 0) usage.webSearchRequests = webSearch;
      const ctxWindow = asNullableNumber(entry["contextWindow"]);
      if (ctxWindow !== null) usage.contextWindow = ctxWindow;
      const maxOut = asNullableNumber(entry["maxOutputTokens"]);
      if (maxOut !== null) usage.maxOutputTokens = maxOut;
      out[key] = usage;
    }
    return out;
  }

  // Fallback: synthesize single-model usage from `result.usage` if present.
  const usageObj = parseObject(result["usage"]);
  if (Object.keys(usageObj).length === 0) return null;
  const model = asNullableString(result["model"]) ?? fallbackModel;
  if (!model) return null;
  const usage: ModelUsage = {
    inputTokens: asNumber(usageObj["input_tokens"], 0),
    outputTokens: asNumber(usageObj["output_tokens"], 0),
  };
  const cacheRead = asNumber(usageObj["cache_read_input_tokens"], 0);
  if (cacheRead > 0) usage.cachedInputTokens = cacheRead;
  const cacheCreation = asNumber(usageObj["cache_creation_input_tokens"], 0);
  if (cacheCreation > 0) usage.cacheCreationInputTokens = cacheCreation;
  return { [model]: usage };
}

export function parseClaudeStreamJson(stdout: string): ClaudeParsedResult {
  let sessionId: string | null = null;
  let model: string | null = null;
  let finalResult: Record<string, unknown> | null = null;
  const assistantTexts: string[] = [];
  const rateLimits: RateLimitInfo[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const event = parseJson(line);
    if (!event) continue;

    const type = asString(event["type"], "");

    if (type === "system" && asString(event["subtype"], "") === "init") {
      sessionId = asNullableString(event["session_id"]) ?? sessionId;
      model = asNullableString(event["model"]) ?? model;
      continue;
    }

    if (type === "rate_limit_event") {
      const info = rateLimitFromEvent(event);
      if (info) rateLimits.push(info);
      continue;
    }

    if (type === "assistant") {
      sessionId = asNullableString(event["session_id"]) ?? sessionId;
      const message = parseObject(event["message"]);
      const content = Array.isArray(message["content"]) ? message["content"] : [];
      for (const entry of content) {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
        const block = entry as Record<string, unknown>;
        if (asString(block["type"], "") === "text") {
          const text = asString(block["text"], "");
          if (text) assistantTexts.push(text);
        }
      }
      continue;
    }

    if (type === "result") {
      finalResult = event;
      sessionId = asNullableString(event["session_id"]) ?? sessionId;
    }
  }

  if (!finalResult) {
    return {
      sessionId,
      model,
      costUsd: null,
      modelUsage: null,
      summary: assistantTexts.join("\n\n").trim() || null,
      isError: false,
      errorCode: null,
      stopReason: null,
      terminalReason: null,
      numTurns: null,
      durationApiMs: null,
      permissionDenials: null,
      rateLimits,
      finalEvent: null,
    };
  }

  const modelUsage = modelUsageFromResult(finalResult, model);
  const costRaw = finalResult["total_cost_usd"];
  const costUsd = typeof costRaw === "number" && Number.isFinite(costRaw) ? costRaw : null;
  const summary = asString(finalResult["result"], assistantTexts.join("\n\n")).trim() || null;
  const isError = finalResult["is_error"] === true;

  let errorCode: string | null = null;
  if (isClaudeMaxTurns(stdout)) {
    errorCode = "max_turns";
  } else if (classifyClaudeAuthFromResult(finalResult)) {
    // Structured signal beats regex — set the canonical errorCode so
    // execute.ts doesn't need a separate regex pass for the same fact.
    errorCode = "auth_required";
  }

  const denials = finalResult["permission_denials"];
  const permissionDenials = Array.isArray(denials) && denials.length > 0 ? denials : null;

  return {
    sessionId,
    model,
    costUsd,
    modelUsage,
    summary,
    isError,
    errorCode,
    stopReason: asNullableString(finalResult["stop_reason"]),
    terminalReason: asNullableString(finalResult["terminal_reason"]),
    numTurns: asNullableNumber(finalResult["num_turns"]),
    durationApiMs: asNullableNumber(finalResult["duration_api_ms"]),
    permissionDenials,
    rateLimits,
    finalEvent: finalResult,
  };
}

export function toStreamEvents(stdout: string): StreamEvent[] {
  const events: StreamEvent[] = [];
  const partial: PartialStreamContext = { messageId: null };
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    events.push(...parseStreamLine(line, partial));
  }
  return events;
}

/**
 * Cross-line context for `--include-partial-messages` streams. The owning
 * message id arrives only on the `message_start` stream_event, so the caller
 * owns one of these per stream and threads it through every `parseStreamLine`
 * call — deltas are then stamped with the `messageId` of the message they
 * belong to, matching the eventual consolidated `assistant` event so hosts can
 * reconcile optimistic delta text against the durable event.
 */
export interface PartialStreamContext {
  messageId: string | null;
}

/**
 * Whether this line's thinking blocks are progress updates.
 *
 * Claude Code asks the API for `thinking.display: "updates"` by default
 * (2.1.3xx on Opus 5.5 and other models that support it). In that mode the
 * reasoning itself always comes back empty, and the notes the model writes
 * between tool calls (what it found, what it will do next) come back as
 * `thinking` blocks with text. Those notes are written for the user, not
 * private reasoning, so they surface as `assistant` text with
 * `phase: "commentary"`, the same shape as Codex's progress messages.
 *
 * Claude Code names the mode on the line itself: `thinking_display` on the
 * live stream (stream-json stdout, `stream_event` wrappers included) and
 * `thinkingDisplay` in the transcript it writes to disk. Any other mode
 * (`"summarized"` mixes reasoning summaries in, older versions returned the
 * full reasoning) or no mode at all keeps the block as `thinking`.
 */
function isProgressUpdateLine(event: Record<string, unknown>): boolean {
  return (event["thinking_display"] ?? event["thinkingDisplay"]) === "updates";
}

/**
 * Map a `stream_event` wrapper line into delta events.
 *
 * Emitted (when carrying text):
 * - `content_block_delta` + `text_delta`     → `assistant_delta`
 * - `content_block_delta` + `thinking_delta` on a progress-update line (see
 *   `isProgressUpdateLine`) → `assistant_delta` with `phase: "commentary"`,
 *   matching the consolidated `assistant` event it becomes
 * - `content_block_delta` + `thinking_delta` otherwise → `thinking_delta`
 *   (best-effort, where a model or mode still streams reasoning text)
 *
 * Known scaffolding (`message_start`/`message_stop` — which also maintain the
 * cross-line message id — `content_block_start`/`stop`, `message_delta`,
 * `signature_delta`, `ping`) is consumed silently rather than spamming one
 * `unknown` event per token. Genuinely unrecognized subtypes still surface as
 * `unknown` for forward-compat.
 */
function parsePartialStreamEvent(
  wrapper: Record<string, unknown>,
  partial: PartialStreamContext | undefined,
): StreamEvent[] {
  const ev =
    typeof wrapper["event"] === "object" && wrapper["event"] !== null && !Array.isArray(wrapper["event"])
      ? (wrapper["event"] as Record<string, unknown>)
      : null;
  if (!ev) return [];
  const evType = asString(ev["type"], "");

  if (evType === "message_start") {
    if (partial) {
      const msg =
        typeof ev["message"] === "object" && ev["message"] !== null
          ? (ev["message"] as Record<string, unknown>)
          : null;
      partial.messageId = msg && typeof msg["id"] === "string" ? msg["id"] : null;
    }
    return [];
  }
  if (evType === "message_stop") {
    if (partial) partial.messageId = null;
    return [];
  }

  if (evType === "content_block_delta") {
    const delta =
      typeof ev["delta"] === "object" && ev["delta"] !== null
        ? (ev["delta"] as Record<string, unknown>)
        : null;
    const blockIndex = typeof ev["index"] === "number" ? ev["index"] : 0;
    const base = baseFieldsFromEvent(wrapper, partial?.messageId ?? null);

    if (delta?.["type"] === "text_delta" && typeof delta["text"] === "string" && delta["text"]) {
      return [{ type: "assistant_delta", text: delta["text"], blockIndex, ...base }];
    }
    if (
      delta?.["type"] === "thinking_delta" &&
      typeof delta["thinking"] === "string" &&
      delta["thinking"]
    ) {
      if (isProgressUpdateLine(wrapper)) {
        return [{ type: "assistant_delta", text: delta["thinking"], phase: "commentary", blockIndex, ...base }];
      }
      return [{ type: "thinking_delta", text: delta["thinking"], blockIndex, ...base }];
    }
    // signature_delta, empty deltas, input_json_delta, … — scaffolding.
    return [];
  }

  if (
    evType === "content_block_start" ||
    evType === "content_block_stop" ||
    evType === "message_delta" ||
    evType === "ping"
  ) {
    return [];
  }

  // Unrecognized stream_event subtype — forward-compat escape hatch.
  return [{
    type: "unknown",
    subtype: `stream_event:${evType || "unknown"}`,
    ...baseFieldsFromEvent(wrapper, partial?.messageId ?? null),
  }];
}

export function parseStreamLine(line: string, partial?: PartialStreamContext): StreamEvent[] {
  const event = parseJson(line);
  return event ? parseClaudeStreamEvent(event, partial) : [];
}

/** @internal Normalize an already-decoded native payload without reparsing JSON. */
export function parseClaudeStreamEvent(event: Record<string, unknown>, partial?: PartialStreamContext): StreamEvent[] {
  const parsed = parseStreamLineContent(event, partial);
  const base = baseFieldsFromEvent(event, null);
  // usage.speed describes actual processing; fastMode settings do not.
  const message = parseObject(event["message"]);
  const stream = parseObject(event["event"]);
  const nativeUsage = parseObject(event["type"] === "stream_event"
    ? (stream["usage"] ?? parseObject(stream["message"])["usage"])
    : event["type"] === "assistant" ? message["usage"] : event["type"] === "result" ? event["usage"] : undefined);
  const speed = nativeUsage["speed"];
  if (speed === "fast" || speed === "standard") parsed.push({ type: "service_tier", update: { effective: speed === "standard" ? "default" : "fast", reason: null }, ...base });
  if (event["type"] === "system" && event["subtype"] === "notification") {
    const notice = typeof event["message"] === "string" ? event["message"] : typeof event["text"] === "string" ? event["text"] : null;
    if (notice && /fast mode/i.test(notice)) parsed.push({ type: "service_tier", update: { effective: null, reason: notice }, ...base });
  }
  const usage = claudeContextUsage(event["context_usage"], base.timestamp);
  if (usage) parsed.push({ type: "context_usage", usage, ...base });
  const update = event["type"] === "rate_limit_event"
    ? claudeRateLimitEvent(event["rate_limit_info"], base.timestamp)
    : claudeUsageRateLimits(event["usage_report"], base.timestamp);
  if (update) parsed.push({ type: "rate_limits", update, ...base });
  if ((event["type"] === "system" && event["subtype"] === "compact_boundary") || event["type"] === "conversation_reset") {
    parsed.push({ type: "context_usage_invalidated", reason: String(event["subtype"] ?? event["type"]), ...base });
  }
  return parsed;
}

function parseStreamLineContent(event: Record<string, unknown>, partial?: PartialStreamContext): StreamEvent[] {
  const type = asString(event["type"], "");
  if (type === "system" && event["subtype"] === "session_title_changed") {
    const value = event["title"] ?? event["customTitle"] ?? event["aiTitle"];
    return [{ type: "title_changed", title: typeof value === "string" ? value.trim() || null : null, ...baseFieldsFromEvent(event, null) }];
  }


  // `--include-partial-messages` wraps raw API streaming events in
  // `stream_event` lines. Only present when the caller opted in via
  // `config.includePartialMessages` — with the flag off this branch never
  // fires and parsing is bit-identical to previous behavior.
  if (type === "stream_event") {
    return parsePartialStreamEvent(event, partial);
  }

  if (type === "system" && asString(event["subtype"], "") === "init") {
    return [{
      type: "system",
      subtype: "init",
      model: asNullableString(event["model"]),
      cwd: asNullableString(event["cwd"]),
      tools: Array.isArray(event["tools"]) ? event["tools"] as string[] : null,
      permissionMode: asNullableString(event["permissionMode"]),
      slashCommands: asStringArray(event["slash_commands"]),
      skills: asStringArray(event["skills"]),
      ...baseFieldsFromEvent(event, null),
    }];
  }

  if (type === "rate_limit_event") {
    const info = rateLimitFromEvent(event);
    if (!info) return [];
    return [{
      type: "rate_limit",
      status: info.status,
      limitType: info.limitType,
      resetAt: info.resetAt,
      overageStatus: info.overageStatus,
      isUsingOverage: info.isUsingOverage,
      ...baseFieldsFromEvent(event, null),
    }];
  }

  if (type === "permission-mode") {
    const mode = asNullableString(event["permissionMode"]);
    if (!mode) return [];
    return [{
      type: "permission_mode",
      permissionMode: mode,
      ...baseFieldsFromEvent(event, null),
    }];
  }

  // Claude's async subagents and backgrounded shell processes are independent
  // from the root turn. Normalize their system/task_* records before the
  // forward-compat `unknown` branch so hosts can track work that outlives the
  // root result without provider-specific parsing.
  const backgroundTask = backgroundTaskEventFromClaude(event);
  if (backgroundTask) return [backgroundTask];

  // `/goal` writes a `goal_status` attachment recording the sentinel's view of
  // the goal (`{type:"goal_status", met, sentinel, condition}`). It appears as a
  // top-level `attachment` line in both the live stream and the on-disk
  // transcript. Non-goal attachments fall through to the forward-compat sink.
  if (type === "attachment") {
    const fields = normalizeClaudeGoalAttachment(parseObject(event["attachment"]));
    if (fields) return [goalEventFromFields(fields, event)];
  }

  if (type === "assistant") {
    const message = parseObject(event["message"]);
    // Claude emits a "synthetic" assistant message (model === "<synthetic>")
    // with `error: "authentication_failed"` immediately before the failing
    // `result` event when auth is broken. Its text duplicates the result
    // text (e.g. "Invalid API key · Fix external API key") and confuses
    // consumers that render assistant messages — drop it entirely. The
    // auth_required signal is emitted from the result branch below where
    // we also have `api_error_status` available.
    if (
      asString(event["error"], "") === "authentication_failed" &&
      asString(message["model"], "") === "<synthetic>"
    ) {
      return [];
    }
    const messageId = asNullableString(message["id"]);
    const base = baseFieldsFromEvent(event, messageId);
    const out: StreamEvent[] = [];
    const content = Array.isArray(message["content"]) ? message["content"] : [];
    for (const entry of content) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
      const block = entry as Record<string, unknown>;
      const blockType = asString(block["type"], "");
      if (blockType === "text") {
        out.push({ type: "assistant", text: asString(block["text"], ""), ...base });
      } else if (blockType === "thinking") {
        const text = asString(block["thinking"], "");
        if (text.trim() && isProgressUpdateLine(event)) {
          out.push({ type: "assistant", text, phase: "commentary", ...base });
        } else {
          out.push({ type: "thinking", text, ...base });
        }
      } else if (blockType === "tool_use") {
        out.push({
          type: "tool_call",
          toolCallId: asNullableString(block["id"]),
          name: asString(block["name"], ""),
          input: block["input"],
          ...base,
        });
      } else if (blockType === "tool_result") {
        out.push({
          type: "tool_result",
          toolCallId: asNullableString(block["tool_use_id"]),
          // Claude's wire `tool_result` block carries only `tool_use_id`, not
          // the tool name. The session/exec tool-name tracker fills this by
          // correlating with the earlier `tool_call`.
          toolName: null,
          content: asString(block["content"], ""),
          isError: block["is_error"] === true,
          exitCode: null,
          ...base,
        });
      }
    }
    return out;
  }

  if (type === "user") {
    // Claude encodes tool results as a `user` event carrying tool_result blocks.
    const message = parseObject(event["message"]);
    const messageId = asNullableString(message["id"]);
    const base = baseFieldsFromEvent(event, messageId);
    const out: StreamEvent[] = [];
    const content = Array.isArray(message["content"]) ? message["content"] : [];
    for (const entry of content) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
      const block = entry as Record<string, unknown>;
      if (asString(block["type"], "") === "tool_result") {
        out.push({
          type: "tool_result",
          toolCallId: asNullableString(block["tool_use_id"]),
          // Claude's wire `tool_result` block carries only `tool_use_id`, not
          // the tool name. The session/exec tool-name tracker fills this by
          // correlating with the earlier `tool_call`.
          toolName: null,
          content: asString(block["content"], ""),
          isError: block["is_error"] === true,
          exitCode: null,
          ...base,
        });
      }
    }
    return out;
  }

  if (type === "result") {
    const out: StreamEvent[] = [];
    const auth = classifyClaudeAuthFromResult(event);
    if (auth) {
      out.push({
        type: "auth_required",
        httpStatus: auth.httpStatus,
        reason: auth.reason,
        loginCommand: CLAUDE_LOGIN_COMMAND,
        message: auth.message,
        ...baseFieldsFromEvent(event, null),
      });
    }
    out.push({
      type: "result",
      text: asString(event["result"], ""),
      costUsd: asNullableNumber(event["total_cost_usd"]),
      isError: event["is_error"] === true,
      stopReason: asNullableString(event["stop_reason"]),
      terminalReason: asNullableString(event["terminal_reason"]),
      numTurns: asNullableNumber(event["num_turns"]),
      durationMs: asNullableNumber(event["duration_ms"]),
      ...baseFieldsFromEvent(event, null),
    });
    return out;
  }

  // Forward-compat: surface any unrecognized event type with full base fields
  // + raw. Lets consumers see new CLI event types without a library bump.
  return [{
    type: "unknown",
    subtype: type,
    ...baseFieldsFromEvent(event, null),
  }];
}

/**
 * Loose text-match fallback for `isClaudeAuthRequired` — used by execute.ts
 * before the structured `api_error_status` check was added, and kept for
 * forward-compat when Claude introduces new auth phrasings before we model
 * them. Prefer `classifyClaudeAuthFromResult` for new code; it works off
 * structured wire fields plus the documented user-facing strings.
 *
 * Source of strings: https://code.claude.com/docs/en/errors
 */
const CLAUDE_AUTH_REQUIRED_RE =
  /(?:not\s+logged\s+in|please\s+log\s+in|please\s+run\s+`?(?:claude\s+(?:auth\s+)?login|\/login)`?|login\s+required|requires\s+login|unauthorized|authentication\s+required|authentication_failed|authentication_error|oauth\s+token\s+(?:has\s+expired|revoked)|does\s+not\s+meet\s+scope\s+requirement|invalid\s+api\s+key|invalid\s+bearer\s+token|disabled\s+organization|routines\s+are\s+disabled)/i;
const CLAUDE_UNKNOWN_SESSION_RE = /no conversation found with session id|unknown session|session .* not found/i;

export function isClaudeUnknownSessionError(stdout: string, stderr: string): boolean {
  return CLAUDE_UNKNOWN_SESSION_RE.test(stdout) || CLAUDE_UNKNOWN_SESSION_RE.test(stderr);
}

export function isClaudeAuthRequired(stdout: string, stderr: string): boolean {
  return CLAUDE_AUTH_REQUIRED_RE.test(stdout) || CLAUDE_AUTH_REQUIRED_RE.test(stderr);
}

/**
 * Map Claude's user-facing auth error text to a stable `AuthRequiredReason`.
 * Strings sourced from https://code.claude.com/docs/en/errors. Case
 * insensitive; lenient substring match — the documented phrasings are
 * stable, but treat unrecognized text as `"unknown"` rather than throwing
 * so consumers still get an event with a usable httpStatus.
 */
function authReasonFromText(text: string): AuthRequiredReason {
  const t = text.toLowerCase();
  // Order matters: "OAuth token has expired" must beat the generic
  // `disabled` substring below.
  if (t.includes("oauth token has expired") || t.includes("token has expired")) return "expired";
  if (t.includes("oauth token revoked") || t.includes("token revoked")) return "revoked";
  if (t.includes("not logged in")) return "missing";
  if (t.includes("does not meet scope requirement") || t.includes("scope requirement")) return "scope";
  if (t.includes("disabled organization") || t.includes("organization has been disabled")) return "disabled_org";
  if (t.includes("routines are disabled")) return "routines_disabled";
  if (t.includes("invalid api key")) return "invalid";
  // Bearer token / Bedrock security token fall under "invalid"
  if (t.includes("invalid bearer token") || t.includes("security token") || t.includes("failed to authenticate")) {
    return "invalid";
  }
  return "unknown";
}

/**
 * Classify a Claude `result` event as an auth failure. Returns null when
 * the event isn't an auth failure (success, max-turns, rate-limit, etc.).
 *
 * Detection priority:
 * 1. `api_error_status` is 401 or 403 — definitive HTTP-level auth failure.
 * 2. `is_error: true` AND the result text matches a documented auth string
 *    (covers the CLI's short-circuit "Not logged in" path where
 *    `api_error_status` is null because no HTTP call ever happened).
 *
 * Exported so the streaming session path (`session.ts`) can run the same
 * classification — its `handleResult` consumes `result` events directly
 * and never goes through `parseStreamLine`.
 *
 * @internal
 */
export function classifyClaudeAuthFromResult(event: Record<string, unknown>): {
  httpStatus: number | null;
  reason: AuthRequiredReason;
  message: string | null;
} | null {
  if (event["is_error"] !== true) return null;
  const text = asString(event["result"], "");
  const apiStatus = event["api_error_status"];
  if (apiStatus === 401 || apiStatus === 403) {
    return { httpStatus: apiStatus, reason: authReasonFromText(text), message: text || null };
  }
  // Short-circuit path: no HTTP round trip happened (api_error_status is
  // null), but the result text still carries the documented auth string.
  const reason = authReasonFromText(text);
  if (reason !== "unknown") {
    return { httpStatus: null, reason, message: text || null };
  }
  return null;
}


/**
 * Pulls Claude's inner discriminator and payload out of an `unknown`
 * StreamEvent's `raw`. Returns null for non-Claude events, non-unknown
 * events, or events whose `raw` is not an object.
 *
 * This is opt-in ergonomics — consumers who want to dispatch on Claude's
 * `system` subtypes (`away_summary`, `compact_boundary`, `turn_duration`,
 * `api_error`, `bridge_status`, etc.) can use this instead of reaching
 * into `event.raw` directly. `content` is returned as `unknown` to avoid
 * silently coercing non-string or object payloads.
 */
export function getClaudeUnknownDetails(
  event: StreamEvent,
): { subtype: string | null; content: unknown } | null {
  if (event.type !== "unknown") return null;
  if (event.providerType !== "claude") return null;
  const raw = event.raw;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  return {
    subtype: asNullableString(r["subtype"]),
    content: r["content"],
  };
}

/**
 * Status values across Claude's two task-status fields:
 * `task_notification.status` (`completed` | `failed` | `stopped`) and
 * `task_updated.patch.status` (`pending` | `running` | `completed` | `failed`
 * | `killed` | `paused`). Surfaced per-event as-is.
 */
export type ClaudeTaskStatus =
  | "pending"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "killed"
  | "stopped";

/** Token / activity usage carried on `task_progress` and `task_notification`. */
export interface ClaudeTaskUsage {
  totalTokens: number | null;
  toolUses: number | null;
  durationMs: number | null;
}

/**
 * Typed view of one Claude background-task lifecycle event. Fields not present
 * on a given `phase` are `null` (e.g. `status` is null on `started`/`progress`;
 * `outputFile`/`summary` exist only on `notification`).
 */
export interface ClaudeTaskDetails {
  phase: "started" | "progress" | "updated" | "notification";
  taskId: string;
  /** Links back to the launching `tool_call` (Task/Bash). Absent on `updated`. */
  toolUseId: string | null;
  /** e.g. "local_bash" | a subagent type — optional on the wire. */
  taskType: string | null;
  /** Subagent type for Task-tool subagents (`started`/`progress`). */
  subagentType: string | null;
  /** Workflow name for workflow tasks (`started`). */
  workflowName: string | null;
  description: string | null;
  /**
   * This event's status, read from wherever the CLI placed it
   * (`task_notification.status` or `task_updated.patch.status`). Null on
   * `started`/`progress`, which carry no status.
   */
  status: ClaudeTaskStatus | null;
  usage: ClaudeTaskUsage | null;
  /** Path to the task's transcript/output file (`notification`). */
  outputFile: string | null;
  /** Final summary text (`notification`). */
  summary: string | null;
  /** Completion timestamp from `task_updated.patch.end_time`, when present. */
  endTime: number | null;
  /**
   * The task that started this one, when a subagent started it
   * (`parent_task_id`, on `started`). Null for the session's own tasks.
   */
  parentTaskId: string | null;
  /**
   * Whether the task runs in the background (`is_backgrounded`): a task the
   * agent started with `run_in_background`, or a foreground one the person
   * moved there. `false` is a foreground command or subagent the turn is
   * still waiting on. Null when this record does not say.
   */
  backgrounded: boolean | null;
}

const CLAUDE_TASK_PHASES: Record<string, ClaudeTaskDetails["phase"]> = {
  task_started: "started",
  task_progress: "progress",
  task_updated: "updated",
  task_notification: "notification",
};

const CLAUDE_TASK_STATUSES = new Set<string>([
  "pending",
  "running",
  "paused",
  "completed",
  "failed",
  "killed",
  "stopped",
]);

function asClaudeTaskStatus(value: unknown): ClaudeTaskStatus | null {
  return typeof value === "string" && CLAUDE_TASK_STATUSES.has(value)
    ? (value as ClaudeTaskStatus)
    : null;
}

function taskUsageFromRaw(value: unknown): ClaudeTaskUsage | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const u = value as Record<string, unknown>;
  return {
    totalTokens: asNullableNumber(u["total_tokens"]),
    toolUses: asNullableNumber(u["tool_uses"]),
    durationMs: asNullableNumber(u["duration_ms"]),
  };
}

function claudeTaskDetailsFromRaw(r: Record<string, unknown>): ClaudeTaskDetails | null {
  const phase = CLAUDE_TASK_PHASES[asString(r["subtype"], "")];
  if (!phase) return null;

  // `task_updated` is a sparse patch: status/description/end_time live under
  // `patch`, not at the top level.
  const patch = phase === "updated" ? parseObject(r["patch"]) : null;

  return {
    phase,
    taskId: asString(r["task_id"], ""),
    toolUseId: asNullableString(r["tool_use_id"]),
    taskType: asNullableString(r["task_type"]),
    subagentType: asNullableString(r["subagent_type"]),
    workflowName: asNullableString(r["workflow_name"]),
    description: patch
      ? asNullableString(patch["description"])
      : asNullableString(r["description"]),
    status: patch
      ? asClaudeTaskStatus(patch["status"])
      : asClaudeTaskStatus(r["status"]),
    usage: taskUsageFromRaw(r["usage"]),
    outputFile: asNullableString(r["output_file"]),
    summary: asNullableString(r["summary"]),
    endTime: patch ? asNullableNumber(patch["end_time"]) : null,
    parentTaskId: asNullableString(r["parent_task_id"]),
    backgrounded: asNullableBoolean(patch ? patch["is_backgrounded"] : r["is_backgrounded"]),
  };
}

function asNullableBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function normalizedClaudeTaskType(task: ClaudeTaskDetails): "subagent" | "process" | "unknown" {
  if (task.subagentType || task.workflowName) return "subagent";
  const nativeType = task.taskType?.toLowerCase() ?? "";
  if (nativeType.includes("agent")) return "subagent";
  if (nativeType === "local_bash" || nativeType.includes("shell") || nativeType.includes("process")) {
    return "process";
  }
  return "unknown";
}

/**
 * Map a reported Claude status onto the neutral vocabulary.
 *
 * Returns null when the provider reported nothing, or reported a value this
 * version does not model. Both mean "we do not know", and saying so is the
 * point: a `task_updated` patch that only renames a task used to assert
 * `running` over a real `paused`, and an unmodeled future status used to be
 * asserted as running rather than left uncertain — which quietly undid the
 * forward-compat that `claudeTaskDetailsFromRaw` establishes upstream.
 */
function normalizedClaudeTaskStatus(
  status: ClaudeTaskStatus | null,
): "pending" | "running" | "paused" | "completed" | "failed" | "stopped" | null {
  switch (status) {
    case "pending": return "pending";
    case "paused": return "paused";
    case "completed": return "completed";
    case "failed": return "failed";
    case "killed":
    case "stopped": return "stopped";
    case "running": return "running";
    default: return null;
  }
}

export function backgroundTaskEventFromClaude(
  raw: Record<string, unknown>,
): Extract<StreamEvent, { type: "background_task" }> | null {
  if (asString(raw["type"], "") !== "system") return null;
  const task = claudeTaskDetailsFromRaw(raw);
  if (!task || !task.taskId) return null;

  // A bare notification is Claude's "this task is done" signal. One that
  // carries a status is reporting that status, and must be believed.
  // Inference is allowed only where the event type itself carries the fact: a
  // bare notification is Claude's "done" signal, and started/progress events
  // are emitted BY a running task. `task_updated` is a patch — it can carry
  // nothing but a rename, so it says nothing about liveness and must not
  // assert `running` over a real `paused`.
  const implied = task.phase === "started" || task.phase === "progress" ? "running" : null;
  const status = task.phase === "notification" && task.status === null
    ? "completed"
    : normalizedClaudeTaskStatus(task.status) ?? implied;
  const terminal = status === "completed" || status === "failed" || status === "stopped";
  return {
    type: "background_task",
    taskId: task.taskId,
    taskType: normalizedClaudeTaskType(task),
    // Terminality is decided by the status alone. Treating every notification
    // as terminal emitted `phase: "completed"` alongside `status: "running"`,
    // and hosts are told to drop a task on `phase === "completed"` — so a
    // mid-flight notification evicted a task the same event said was running.
    phase: terminal
      ? "completed"
      : task.phase === "started" ? "started" : "progress",
    status,
    description: task.description,
    summary: task.summary,
    // Claude names the parent on `task_started` (`parent_task_id`, with
    // `spawn_depth`); later records identify the task by id alone, so the
    // session carries it forward.
    parentTaskId: task.parentTaskId,
    backgrounded: task.backgrounded,
    // Only `task_started` and `task_notification` carry the launching call;
    // `task_updated` is a bare state patch keyed by task id alone.
    toolUseId: task.toolUseId,
    // The delivery, not the state change. Claude emits `task_updated` and
    // `task_notification` for one completion — same task, same instant,
    // different records. Only the notification hands back the result, so only
    // it gets a report, and a host can render exactly one row per completion
    // without guessing which of two identical-looking events to keep.
    //
    // Gated on the task having actually delivered an outcome. Claude emits
    // notifications for a task that is still running (a mid-flight ping is not
    // a result), and a `stopped` task was cut short by a host `stopTask` or a
    // kill — there is nothing to hand back, no resume turn follows it, and
    // treating it as a delivery left a stale id that mis-attributed the next
    // self-started turn. `completed` and `failed` both delivered an outcome.
    report: task.phase === "notification" && terminal && status !== "stopped"
      ? {
          summary: task.summary,
          outputFile: task.outputFile,
          usage: task.usage,
        }
      : null,
    ...baseFieldsFromEvent(raw, null),
  };
}

/**
 * Decode a Claude background-task lifecycle event into typed fields.
 *
 * Claude emits `task_started` / `task_progress` / `task_updated` /
 * `task_notification` as `type:"system"` on the wire; agentex surfaces those as
 * first-class `background_task` events with the payload preserved on
 * `event.raw`. This accessor exposes the additional Claude-native fields and
 * also accepts legacy `unknown` task events produced by agentex <=0.0.32.
 * It returns `null` for anything that isn't a Claude task lifecycle event.
 *
 * This is a stateless, per-event decode — NOT a reducer. `status` reflects only
 * the event in hand (and `task_updated` is a sparse patch). Collapsing a task's
 * events into one current state over its lifetime is the consumer's job.
 */
export function getClaudeTaskDetails(event: StreamEvent): ClaudeTaskDetails | null {
  if (event.type !== "unknown" && event.type !== "background_task") return null;
  if (event.providerType !== PROVIDER_TYPE) return null;
  const raw = event.raw;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  return claudeTaskDetailsFromRaw(raw as Record<string, unknown>);
}

export function isClaudeMaxTurns(stdout: string): boolean {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const event = parseJson(line);
    if (!event) continue;
    if (asString(event["type"], "") === "result") {
      const subtype = asString(event["subtype"], "").toLowerCase();
      if (subtype === "error_max_turns") return true;
      const stopReason = asString(event["stop_reason"], "").toLowerCase();
      if (stopReason === "max_turns") return true;
    }
  }
  return false;
}


/** Verified get_context_usage summary response, or structured /context wrapper. */
export function claudeContextUsage(payload: unknown, observedAt: string): ContextUsage | null {
  const source = record(payload);
  if (!source) return null;
  const usedTokens = nonnegative(source.totalTokens ?? source.total_tokens);
  // rawMaxTokens is the resolved effective compaction window, including policy overrides.
  const capacityTokens = nonnegative(source.rawMaxTokens ?? source.raw_max_tokens ?? source.maxTokens);
  const usedPercent = nonnegative(source.percentage);
  if (usedTokens === undefined && capacityTokens === undefined && usedPercent === undefined) return null;
  return {
    ...(textValue(source.model) ? { model: textValue(source.model) } : {}),
    ...(usedTokens !== undefined ? { usedTokens } : {}),
    ...(capacityTokens !== undefined ? { capacityTokens } : {}),
    ...(usedPercent !== undefined ? { usedPercent } : {}),
    observedAt,
    metadata: metadata({ source: "harness_context_estimate", over_limit: source.over_limit, autocompactSource: source.autocompactSource }),
  };
}

function applicability(id: string): RateLimitApplicability {
  if (id === "seven_day_opus") return { kind: "model_family", family: "opus" };
  if (id === "seven_day_sonnet") return { kind: "model_family", family: "sonnet" };
  if (id === "five_hour" || id === "seven_day") return { kind: "all_models" };
  return id === "unknown" ? { kind: "unknown" } : { kind: "provider_pool", pool: id };
}
function base(id: string, observedAt: string): RateLimitBucket {
  return { id, owner: { kind: "account" }, applicability: applicability(id), observedAt };
}

/** Stream utilization is a fraction, may exceed 1; control utilization is a percentage. */
export function claudeRateLimitEvent(payload: unknown, observedAt: string): RateLimitUpdate | null {
  const info = record(payload);
  if (!info || Object.keys(info).length === 0) return null;
  const windows = record(info.unifiedWindows);
  const buckets = new Map<string, RateLimitBucket>();
  for (const [id, value] of Object.entries(windows ?? {})) {
    const window = record(value);
    if (!window) continue;
    const fraction = nonnegative(window.utilization);
    const resetAt = isoTime(window.resetsAt, "seconds");
    buckets.set(id, { ...base(id, observedAt),
      ...(fraction !== undefined ? { usedPercent: fraction * 100 } : {}),
      ...(resetAt ? { resetAt } : {}), metadata: metadata(window),
    });
  }
  const id = textValue(info.rateLimitType) ?? "unknown";
  const active = buckets.get(id) ?? base(id, observedAt);
  const fraction = nonnegative(info.utilization);
  const resetAt = isoTime(info.resetsAt, "seconds");
  const status = textValue(info.status);
  buckets.set(id, { ...active,
    ...(fraction !== undefined ? { usedPercent: fraction * 100 } : {}),
    ...(resetAt ? { resetAt } : {}),
    ...(status ? { enforcement: { status } } : {}), metadata: metadata(info),
  });
  const overageStatus = textValue(info.overageStatus);
  const overageReason = textValue(info.overageDisabledReason);
  const overageResetAt = isoTime(info.overageResetsAt, "seconds");
  if (overageStatus || overageReason || typeof info.isUsingOverage === "boolean" || typeof info.overageEnabled === "boolean" || textValue(info.errorCode)) {
    const overage = {
      ...(overageStatus ? { status: overageStatus } : {}),
      ...(overageReason ? { reason: overageReason } : {}),
      ...(overageResetAt ? { resetAt: overageResetAt } : {}),
      ...(typeof info.isUsingOverage === "boolean" ? { isUsing: info.isUsingOverage } : {}),
      ...(typeof info.overageEnabled === "boolean" ? { enabled: info.overageEnabled } : {}),
    };
    buckets.set("overage", { ...base("overage", observedAt), ...(buckets.get("overage") ?? {}), overage,
      ...(overageResetAt ? { resetAt: overageResetAt } : {}),
      enforcement: { ...(overageStatus ? { status: overageStatus } : {}), ...(textValue(info.errorCode) ? { reason: textValue(info.errorCode) } : {}) },
      metadata: metadata(info),
    });
  }
  return { mode: "merge", snapshot: { provider: "claude", buckets: [...buckets.values()], observedAt } };
}

/** `get_usage` is experimental. Iterate native window ids, never a closed list.
 * Explicit control reads use replace; unsolicited/replayed reports default to merge. */
export function claudeUsageRateLimits(payload: unknown, observedAt: string, mode?: "merge" | "replace"): RateLimitUpdate | null {
  const response = record(payload);
  const rates = record(response?.rate_limits);
  if (!rates) return null;
  const buckets: RateLimitBucket[] = [];
  const removedBucketIds: string[] = [];
  const replacedCollectionIds: string[] = [];
  for (const [id, value] of Object.entries(rates)) {
    if (value === null) { removedBucketIds.push(id); continue; }
    const window = record(value);
    if (!window) continue;
    if (!("utilization" in window || "resets_at" in window || "status" in window || "locked_reason" in window || "used_dollars" in window || "limit_dollars" in window || id === "extra_usage")) continue;
    const usedPercent = nonnegative(window.utilization);
    const resetAt = isoTime(window.resets_at);
    const durationMs = nonnegative((nonnegative(window.window_duration_seconds) ?? NaN) * 1000);
    const status = textValue(window.status);
    const used = nonnegative(window.used_dollars ?? window.used_credits);
    const remaining = nonnegative(window.remaining_dollars);
    const limit = nonnegative(window.limit_dollars ?? window.monthly_limit);
    const currency = textValue(window.currency);
    const unit = "used_dollars" in window || "limit_dollars" in window
      ? "USD" : currency ? `${currency}:minor` : "provider_credits";
    const reason = textValue(window.locked_reason ?? window.disabled_reason);
    buckets.push({ ...base(id, observedAt),
      ...(usedPercent !== undefined ? { usedPercent } : {}),
      ...(resetAt ? { resetAt } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(status || reason ? { enforcement: { ...(status ? { status } : {}), ...(reason ? { reason } : {}) } } : {}),
      ...(used !== undefined ? { used, unit } : {}),
      ...(remaining !== undefined ? { remaining, unit } : {}),
      ...(limit !== undefined ? { limit, unit } : {}),
      ...(typeof window.is_enabled === "boolean" ? { overage: { enabled: window.is_enabled } } : {}),
      metadata: metadata(window),
    });
  }
  if (Array.isArray(rates.limits)) replacedCollectionIds.push("limits");
  for (const value of Array.isArray(rates.limits) ? rates.limits : []) {
    const row = record(value);
    if (!row) continue;
    const nativeId = textValue(row.id) ?? textValue(row.bucket_id)
      ?? (textValue(row.kind) ? JSON.stringify([row.kind, row.group ?? null, row.scope ?? null]) : undefined);
    if (!nativeId) continue;
    const id = `limits:${encodeURIComponent(nativeId)}`;
    const percent = nonnegative(row.percent);
    const resetAt = isoTime(row.resets_at);
    const status = textValue(row.severity);
    const scope = record(row.scope);
    const label = textValue(record(scope?.model)?.display_name) ?? textValue(record(scope?.surface)?.display_name);
    buckets.push({ ...base(id, observedAt), collectionId: "limits",
      ...(label ? { label } : {}),
      ...(percent !== undefined ? { usedPercent: percent } : {}), ...(resetAt ? { resetAt } : {}),
      ...(status ? { enforcement: { status } } : {}), metadata: metadata(row),
    });
  }
  // Model-scoped rows provide a native display label, not an established model-id membership.
  // Only an explicitly empty array proves none exist before the native allowlist
  // is applied. A nonempty/omitted array can be filtered or served from cache.
  if (Array.isArray(rates.model_scoped) && rates.model_scoped.length === 0) replacedCollectionIds.push("model_scoped");
  for (const value of Array.isArray(rates.model_scoped) ? rates.model_scoped : []) {
    const window = record(value);
    const nativeId = textValue(window?.id) ?? textValue(window?.bucket_id) ?? textValue(window?.display_name);
    if (!window || !nativeId) continue;
    const id = `model_scoped:${encodeURIComponent(nativeId)}`;
    const usedPercent = nonnegative(window.utilization);
    const resetAt = isoTime(window.resets_at);
    buckets.push({ ...base(id, observedAt), collectionId: "model_scoped",
      ...(textValue(window.display_name) ? { label: textValue(window.display_name) } : {}),
      ...(usedPercent !== undefined ? { usedPercent } : {}), ...(resetAt ? { resetAt } : {}),
      metadata: metadata(window),
    });
  }
  return { mode: mode ?? (Object.keys(rates).length === 0 ? "replace" : "merge"), removedBucketIds, replacedCollectionIds,
    snapshot: { provider: "claude", buckets, observedAt, metadata: metadata({ subscription_type: response?.subscription_type, rate_limits: rates }) } };
}
