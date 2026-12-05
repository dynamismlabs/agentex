/**
 * Reasoning effort for Antigravity (`agy`).
 *
 * `agy models` lists each reasoning model as one row per effort level, with
 * the effort baked into both the slug and the display name (for example
 * `gemini-4-neon-xhigh` / `Gemini 4 Neon (XHigh)`), alongside models with no
 * effort variants (`gemini-pro-orchestrator-neon` / `Orchestrator (Neon)`).
 * `agy --model` accepts either the grouped base slug paired with `--effort`
 * (`--model gemini-4-neon --effort xhigh`) or the suffixed slug on its own
 * (`--model gemini-4-neon-xhigh`), and rejects a suffixed slug paired with a
 * different `--effort` (`--model gemini-4-neon-high conflicts with --effort=xhigh`).
 *
 * Grouping effort variants under their base model gives callers one uniform
 * `(model, supportedEfforts)` shape across providers, discovers per-model
 * levels such as `xhigh` automatically, and leaves non-effort models without
 * `supportedEfforts` so hosts do not pass `--effort` to them. When a caller
 * passes a legacy suffixed slug together with a different `config.effort`,
 * `resolveAgyModelAndEffort` strips the conflicting suffix so `agy` resolves
 * the requested effort instead of failing.
 */
import type { ProviderModel } from "../../types.js";

/** Effort ids recognized on Antigravity model slugs, weakest to strongest. */
export const ANTIGRAVITY_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type AntigravityEffort = (typeof ANTIGRAVITY_EFFORTS)[number];

const RANK = new Map<string, number>(ANTIGRAVITY_EFFORTS.map((effort, index) => [effort, index]));

const SLUG_SUFFIX_RE = /^(.+)-(none|minimal|low|medium|high|xhigh|max)$/;
const DISPLAY_LABEL_RE = /^(.+?)\s*\(([^)]+)\)$/;

const DISPLAY_EFFORT_LABELS: Readonly<Record<string, AntigravityEffort>> = {
  none: "none",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  "extra high": "xhigh",
  "extra-high": "xhigh",
  max: "max",
};

/** Sort effort ids weakest to strongest, preserving unknown levels at the end. */
export function sortAntigravityEfforts(efforts: Iterable<string>): string[] {
  const unique = [...new Set(efforts)];
  return unique.sort((a, b) => {
    const ra = RANK.get(a);
    const rb = RANK.get(b);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return 0;
  });
}

/**
 * Split a trailing effort suffix from an Antigravity model slug.
 * Custom model URLs (such as `gemini-api://...`) are never split.
 */
export function splitAgyModelSlug(id: string): { baseId: string; effort: AntigravityEffort } | null {
  if (id.includes("://")) return null;
  const match = id.match(SLUG_SUFFIX_RE);
  if (!match?.[1] || !match[2]) return null;
  return { baseId: match[1], effort: match[2] as AntigravityEffort };
}

function splitAgyDisplayName(name: string): { baseName: string; effort: AntigravityEffort } | null {
  const match = name.match(DISPLAY_LABEL_RE);
  if (!match?.[1] || !match[2]) return null;
  const normalized = match[2].trim().toLowerCase().replace(/\s+/g, " ");
  const effort = DISPLAY_EFFORT_LABELS[normalized];
  if (!effort) return null;
  const baseName = match[1].trim();
  return baseName ? { baseName, effort } : null;
}

type ClassifiedEntry =
  | { kind: "variant"; baseId: string; baseName: string; effort: AntigravityEffort; model: ProviderModel }
  | { kind: "bare-candidate"; baseId: string; effort: AntigravityEffort; model: ProviderModel }
  | { kind: "standalone"; model: ProviderModel };

function classifyEntry(model: ProviderModel): ClassifiedEntry {
  if (model.supportedEfforts?.length) return { kind: "standalone", model };
  const slug = splitAgyModelSlug(model.id);
  if (!slug) return { kind: "standalone", model };
  if (model.name !== model.id) {
    const display = splitAgyDisplayName(model.name);
    if (display && display.effort === slug.effort) {
      return { kind: "variant", baseId: slug.baseId, baseName: display.baseName, effort: slug.effort, model };
    }
    return { kind: "standalone", model };
  }
  return { kind: "bare-candidate", baseId: slug.baseId, effort: slug.effort, model };
}

/**
 * Group effort-suffixed `agy models` rows under their base model id, attaching
 * sorted `supportedEfforts`. Models without effort variants keep their exact id
 * and omit `supportedEfforts`.
 */
export function groupAntigravityModels(rawModels: ProviderModel[]): ProviderModel[] {
  const classified = rawModels.map(classifyEntry);

  const confirmedBases = new Set<string>();
  const bareEffortsByBase = new Map<string, Set<string>>();
  for (const entry of classified) {
    if (entry.kind === "variant") {
      confirmedBases.add(entry.baseId);
    } else if (entry.kind === "bare-candidate") {
      let set = bareEffortsByBase.get(entry.baseId);
      if (!set) {
        set = new Set<string>();
        bareEffortsByBase.set(entry.baseId, set);
      }
      set.add(entry.effort);
    }
  }

  const grouped = new Map<string, { model: ProviderModel; efforts: Set<string> }>();

  const upsert = (
    id: string,
    name: string,
    extra: Partial<ProviderModel>,
    effortsToAdd: Iterable<string>,
  ): void => {
    let record = grouped.get(id);
    if (!record) {
      record = { model: { ...extra, id, name }, efforts: new Set<string>() };
      grouped.set(id, record);
    } else {
      if (record.model.name === record.model.id && name !== id) {
        record.model.name = name;
      }
      if (!record.model.defaultEffort && extra.defaultEffort) {
        record.model.defaultEffort = extra.defaultEffort;
      }
    }
    for (const effort of effortsToAdd) {
      record.efforts.add(effort);
    }
  };

  for (const entry of classified) {
    if (entry.kind === "variant") {
      upsert(entry.baseId, entry.baseName, {}, [entry.effort]);
      continue;
    }
    if (entry.kind === "bare-candidate") {
      const promote = confirmedBases.has(entry.baseId) || (bareEffortsByBase.get(entry.baseId)?.size ?? 0) >= 2;
      if (promote) {
        upsert(entry.baseId, entry.baseId, {}, [entry.effort]);
        continue;
      }
    }
    const { supportedEfforts, ...rest } = entry.model;
    upsert(entry.model.id, entry.model.name, rest, supportedEfforts ?? []);
  }

  const models: ProviderModel[] = [];
  for (const { model, efforts } of grouped.values()) {
    const sorted = sortAntigravityEfforts(efforts);
    models.push(sorted.length > 0 ? { ...model, supportedEfforts: sorted } : model);
  }
  return models;
}

/**
 * Resolve `--model` and `--effort` for `agy`.
 *
 * `agy` rejects a suffixed model slug paired with a different `--effort`
 * (`--model gemini-4-neon-high conflicts with --effort=xhigh`). When a caller
 * passes a suffixed slug together with a different effort, strip the suffix so
 * `agy` resolves the requested effort on that model family. A suffixed slug
 * alone (no effort) or paired with its matching effort stays verbatim.
 */
export function resolveAgyModelAndEffort(
  model: string | null,
  effort: string | null | undefined,
): { model: string | null; effort: string | null } {
  const cleanModel = model?.trim() || null;
  const cleanEffort = effort?.trim() || null;
  if (!cleanModel || !cleanEffort) {
    return { model: cleanModel, effort: cleanEffort };
  }
  const split = splitAgyModelSlug(cleanModel);
  if (split && split.effort !== cleanEffort) {
    return { model: split.baseId, effort: cleanEffort };
  }
  return { model: cleanModel, effort: cleanEffort };
}
