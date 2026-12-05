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
 * different `--effort`.
 *
 * Grouping confirmed effort variants under their base model gives callers one
 * uniform `(model, supportedEfforts)` shape across providers, discovers
 * per-model levels such as `xhigh` automatically, and leaves non-effort models
 * without `supportedEfforts` so hosts do not pass `--effort` to them.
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

function hasMatchingEffortLabel(id: string, name: string): boolean {
  const slug = splitAgyModelSlug(id);
  if (!slug || name === id) return false;
  return splitAgyDisplayName(name)?.effort === slug.effort;
}

function mergeFields(target: ProviderModel, source: Partial<ProviderModel>, overwrite: boolean): void {
  const targetRec = target as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(source)) {
    if (key === "id" || key === "name" || key === "supportedEfforts" || value === undefined) continue;
    if (overwrite || targetRec[key] === undefined) {
      targetRec[key] = value;
    }
  }
}

/**
 * Deduplicate raw catalog rows by id while keeping first-seen order. Prefer a
 * display name with a matching effort tag over an untagged name, and any
 * display name over a bare id, so classification does not depend on row order.
 */
export function dedupeAntigravityRows(rawModels: ProviderModel[]): ProviderModel[] {
  const byId = new Map<string, ProviderModel>();
  for (const row of rawModels) {
    const existing = byId.get(row.id);
    if (!existing) {
      byId.set(row.id, {
        ...row,
        ...(row.supportedEfforts?.length ? { supportedEfforts: [...row.supportedEfforts] } : {}),
      });
      continue;
    }
    const upgradeName =
      (existing.name === existing.id && row.name !== row.id)
      || (!hasMatchingEffortLabel(existing.id, existing.name) && hasMatchingEffortLabel(row.id, row.name));
    if (upgradeName) {
      existing.name = row.name;
    }
    if (row.supportedEfforts?.length) {
      existing.supportedEfforts = [...new Set([...(existing.supportedEfforts ?? []), ...row.supportedEfforts])];
    }
    mergeFields(existing, row, false);
  }
  return [...byId.values()];
}

type ClassifiedEntry =
  | { kind: "structured-base"; model: ProviderModel }
  | { kind: "variant"; baseId: string; baseName: string; effort: AntigravityEffort; model: ProviderModel }
  | { kind: "bare-candidate"; baseId: string; effort: AntigravityEffort; model: ProviderModel }
  | { kind: "standalone"; model: ProviderModel };

function classifyEntry(model: ProviderModel): ClassifiedEntry {
  const slug = splitAgyModelSlug(model.id);
  const display = slug && model.name !== model.id ? splitAgyDisplayName(model.name) : null;
  const isMatchingVariant = Boolean(slug && display && display.effort === slug.effort);
  const efforts = model.supportedEfforts?.length ? model.supportedEfforts : null;
  if (efforts && !(isMatchingVariant && efforts.every((effort) => effort === slug!.effort))) {
    return { kind: "structured-base", model };
  }
  if (isMatchingVariant) {
    return { kind: "variant", baseId: slug!.baseId, baseName: display!.baseName, effort: slug!.effort, model };
  }
  if (slug && model.name === model.id) {
    return { kind: "bare-candidate", baseId: slug.baseId, effort: slug.effort, model };
  }
  return { kind: "standalone", model };
}

/**
 * Group confirmed effort-suffixed `agy models` rows under their base model id,
 * attaching sorted `supportedEfforts`. Models without confirmed effort variants
 * keep their exact id and omit `supportedEfforts`.
 */
export function groupAntigravityModels(rawModels: ProviderModel[]): ProviderModel[] {
  const classified = dedupeAntigravityRows(rawModels).map(classifyEntry);

  const confirmedBases = new Set<string>();
  const explicitBaseEfforts = new Map<string, Set<string>>();
  for (const entry of classified) {
    if (entry.kind === "structured-base") {
      confirmedBases.add(entry.model.id);
      let set = explicitBaseEfforts.get(entry.model.id);
      if (!set) {
        set = new Set<string>();
        explicitBaseEfforts.set(entry.model.id, set);
      }
      for (const effort of entry.model.supportedEfforts ?? []) set.add(effort);
    } else if (entry.kind === "variant") {
      confirmedBases.add(entry.baseId);
    }
  }

  const grouped = new Map<string, { model: ProviderModel; efforts: Set<string> }>();

  const upsert = (
    id: string,
    name: string,
    metadata: Partial<ProviderModel>,
    effortsToAdd: Iterable<string>,
    explicitBase: boolean,
  ): void => {
    let record = grouped.get(id);
    if (!record) {
      const model: ProviderModel = { id, name };
      mergeFields(model, metadata, true);
      record = { model, efforts: new Set<string>() };
      grouped.set(id, record);
    } else if (explicitBase) {
      if (name !== id) record.model.name = name;
      mergeFields(record.model, metadata, true);
    } else {
      if (record.model.name === record.model.id && name !== id) {
        record.model.name = name;
      }
      mergeFields(record.model, metadata, false);
    }
    for (const effort of effortsToAdd) {
      record.efforts.add(effort);
    }
  };

  for (const entry of classified) {
    if (entry.kind === "structured-base") {
      upsert(entry.model.id, entry.model.name, entry.model, entry.model.supportedEfforts ?? [], true);
      continue;
    }
    if (entry.kind === "variant") {
      upsert(entry.baseId, entry.baseName, entry.model, [entry.effort], false);
      continue;
    }
    if (entry.kind === "bare-candidate") {
      const explicitEfforts = explicitBaseEfforts.get(entry.baseId);
      const canFold = explicitEfforts ? explicitEfforts.has(entry.effort) : confirmedBases.has(entry.baseId);
      if (canFold) {
        upsert(entry.baseId, entry.baseId, entry.model, [entry.effort], false);
        continue;
      }
    }
    const isExplicitBase = confirmedBases.has(entry.model.id);
    upsert(entry.model.id, entry.model.name, entry.model, entry.model.supportedEfforts ?? [], isExplicitBase);
  }

  const models: ProviderModel[] = [];
  for (const { model, efforts } of grouped.values()) {
    const sorted = sortAntigravityEfforts(efforts);
    models.push(sorted.length > 0 ? { ...model, supportedEfforts: sorted } : model);
  }
  return models;
}
