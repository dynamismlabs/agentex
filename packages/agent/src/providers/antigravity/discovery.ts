import type { AgentMode, ListModelsOptions, ListModesOptions, ProviderModel } from "../../types.js";
import { buildEnv, ensurePathInEnv } from "../../utils/env.js";
import { withModelCache } from "../../utils/model-cache.js";
import { runChildProcess } from "../../utils/process.js";
import { groupAntigravityModels } from "./effort.js";
import { isAgyAuthRequired } from "./parse.js";
import { ANTIGRAVITY_MODES, AGY_SIGN_IN_MESSAGE, findAgyBinary } from "./runtime.js";

function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item === "string" && item.trim()) {
      seen.add(item.trim());
    } else if (item && typeof item === "object") {
      const effort = rec(item)["effort"];
      if (typeof effort === "string" && effort.trim()) seen.add(effort.trim());
    }
  }
  return [...seen];
}

function fromJson(output: string): ProviderModel[] | null {
  try {
    const parsed = JSON.parse(output) as unknown;
    const list = Array.isArray(parsed) ? parsed : rec(parsed)["models"];
    if (!Array.isArray(list)) return null;
    const raw = list.map((value): ProviderModel => {
      if (typeof value === "string") return { id: value, name: value };
      const model = rec(value);
      const id = [model["slug"], model["id"], model["model"]].find((v): v is string => typeof v === "string" && v.length > 0) ?? "";
      const name = [model["display_name"], model["displayName"], model["name"], model["label"]]
        .find((v): v is string => typeof v === "string" && v.length > 0);
      const supportedEfforts = stringList(model["supportedEfforts"] ?? model["supported_efforts"]);
      const defaultEffort = [model["defaultEffort"], model["default_effort"]]
        .find((v): v is string => typeof v === "string" && v.trim().length > 0)?.trim();
      return {
        id,
        name: name ?? id,
        ...(supportedEfforts.length ? { supportedEfforts } : {}),
        ...(defaultEffort ? { defaultEffort } : {}),
      };
    }).filter((model) => model.id);
    return groupAntigravityModels(raw);
  } catch {
    return null;
  }
}

/**
 * Parse `agy models`. The JSON form is preferred when a build supports it;
 * the text form is one model per line: a slug, two or more spaces or a tab,
 * then the display name, for example `gemini-4-neon-high     Gemini 4 Neon (High)`.
 * Effort-suffixed rows are grouped under their base model with `supportedEfforts`.
 */
export function parseAntigravityModels(output: string): ProviderModel[] {
  const trimmed = output.trim();
  if (!trimmed) return [];
  const json = trimmed.startsWith("{") || trimmed.startsWith("[") ? fromJson(trimmed) : null;
  if (json?.length) return json;

  const seen = new Set<string>();
  const models: ProviderModel[] = [];
  for (const raw of trimmed.split(/\r?\n/)) {
    const line = raw.replace(/^\s*(?:[*•>-]|→)\s*/, "").trim();
    if (!line || /^(?:available\s+)?models?:?$/i.test(line) || /^fetching\b/i.test(line) || line === "...") continue;
    const match = line.match(/^([A-Za-z0-9][\w./:-]*)(?:\s{2,}|\t+)(.+)$/) ?? line.match(/^([A-Za-z0-9][\w./:-]*)$/);
    const id = match?.[1];
    if (!id || seen.has(id) || /^(?:error|warning|usage)$/i.test(id)) continue;
    seen.add(id);
    const name = match?.[2]?.replace(/\s*\((?:current|default|selected)\)\s*$/i, "").trim();
    models.push({ id, name: name || id });
  }
  return groupAntigravityModels(models);
}

export async function listAntigravityModels(options: ListModelsOptions = {}): Promise<ProviderModel[]> {
  return withModelCache("antigravity", options, options.cacheTtlMs, () => discoverAntigravityModels(options));
}

async function discoverAntigravityModels(options: ListModelsOptions): Promise<ProviderModel[]> {
  const resolved = await findAgyBinary(options);
  const env = buildEnv(options.env);
  ensurePathInEnv(env);
  const cwd = options.cwd ?? process.cwd();
  let lastOutput = "";
  for (const args of [["models", "--output-format", "json"], ["models"]]) {
    const result = await runChildProcess({
      runId: "antigravity-model-discovery",
      command: resolved.bin,
      args: [...resolved.prefixArgs, ...args],
      cwd,
      env,
      timeoutSec: 20,
    });
    lastOutput = `${result.stdout}\n${result.stderr}`;
    if (isAgyAuthRequired(lastOutput)) {
      throw new Error(AGY_SIGN_IN_MESSAGE);
    }
    if (result.exitCode !== 0) continue;
    const models = parseAntigravityModels(result.stdout);
    if (models.length) return models;
  }
  const detail = lastOutput.split(/\r?\n/).map((line) => line.trim()).find((line) => /error/i.test(line));
  throw new Error(detail ?? "The installed Antigravity CLI did not list any models");
}

/** Antigravity's modes are a fixed set (`--mode`); listing them spawns nothing. */
export async function listAntigravityModes(_options: ListModesOptions = {}): Promise<AgentMode[]> {
  return ANTIGRAVITY_MODES.map((mode) => ({ ...mode }));
}
