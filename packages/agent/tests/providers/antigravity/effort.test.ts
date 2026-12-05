import { describe, expect, it } from "vitest";
import { parseAntigravityModels } from "../../../src/providers/antigravity/discovery.js";
import {
  groupAntigravityModels,
  resolveAgyModelAndEffort,
  sortAntigravityEfforts,
  splitAgyModelSlug,
} from "../../../src/providers/antigravity/effort.js";

describe("antigravity effort grouping", () => {
  it("groups a real agy 1.5.25 `agy models` table into base models with per-model efforts", () => {
    const output = [
      "gemini-4-neon-high\tGemini 4 Neon (High)",
      "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
      "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
      "gemini-4-neon-low\tGemini 4 Neon (Low)",
      "gemini-4-carbon-medium\tGemini 4 Carbon (Medium)",
      "gemini-4-carbon-high\tGemini 4 Carbon (High)",
      "gemini-4-carbon-low\tGemini 4 Carbon (Low)",
      "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
      "gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)",
      "gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)",
      "gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)",
      "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
      "gemini-pro-orchestrator\tOrchestrator (Carbon)",
      "gemini-pro-orchestrator-argon\tOrchestrator (Argon)",
      "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
      "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
      "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
      "claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)",
      "claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)",
      "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
    ].join("\n");

    expect(parseAntigravityModels(output)).toEqual([
      { id: "gemini-4-neon", name: "Gemini 4 Neon", supportedEfforts: ["low", "medium", "high", "xhigh"] },
      { id: "gemini-4-carbon", name: "Gemini 4 Carbon", supportedEfforts: ["low", "medium", "high"] },
      { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", supportedEfforts: ["low", "medium", "high", "xhigh"] },
      { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      { id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
      { id: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
      { id: "claude-opus-5-5", name: "Claude Opus 5.5", supportedEfforts: ["low", "medium", "high"] },
      { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", supportedEfforts: ["low", "medium", "high"] },
    ]);
  });

  it("does not strip a non-effort brand suffix when the display name has no effort tag", () => {
    expect(groupAntigravityModels([
      { id: "qwen-max", name: "Qwen Max" },
      { id: "gemini-pro-max", name: "Gemini Pro Max" },
    ])).toEqual([
      { id: "qwen-max", name: "Qwen Max" },
      { id: "gemini-pro-max", name: "Gemini Pro Max" },
    ]);
  });

  it("groups bare effort-suffixed slugs only when siblings confirm the family", () => {
    expect(groupAntigravityModels([
      { id: "gemini-4-neon-xhigh", name: "gemini-4-neon-xhigh" },
      { id: "gemini-4-neon-low", name: "gemini-4-neon-low" },
      { id: "qwen-max", name: "qwen-max" },
    ])).toEqual([
      { id: "gemini-4-neon", name: "gemini-4-neon", supportedEfforts: ["low", "xhigh"] },
      { id: "qwen-max", name: "qwen-max" },
    ]);
  });

  it("recognizes Extra High parenthetical labels and never splits model URLs", () => {
    expect(groupAntigravityModels([
      { id: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (Extra High)" },
      { id: "gemini-api://gemini-2.5-pro-high", name: "Custom High (High)" },
    ])).toEqual([
      { id: "gemini-4-neon", name: "Gemini 4 Neon", supportedEfforts: ["xhigh"] },
      { id: "gemini-api://gemini-2.5-pro-high", name: "Custom High (High)" },
    ]);
    expect(splitAgyModelSlug("gemini-api://gemini-2.5-pro-high")).toBeNull();
  });

  it("sorts known efforts weakest to strongest and preserves unknown ones after", () => {
    expect(sortAntigravityEfforts(["max", "xhigh", "low", "ultra", "medium", "high", "none", "minimal"])).toEqual([
      "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
    ]);
  });
});

describe("resolveAgyModelAndEffort", () => {
  it("keeps base models paired with any effort", () => {
    expect(resolveAgyModelAndEffort("gemini-4-neon", "xhigh")).toEqual({ model: "gemini-4-neon", effort: "xhigh" });
    expect(resolveAgyModelAndEffort("gemini-4-neon", undefined)).toEqual({ model: "gemini-4-neon", effort: null });
  });

  it("keeps a suffixed slug alone or paired with the matching effort", () => {
    expect(resolveAgyModelAndEffort("gemini-4-neon-xhigh", undefined)).toEqual({ model: "gemini-4-neon-xhigh", effort: null });
    expect(resolveAgyModelAndEffort("gemini-4-neon-high", "high")).toEqual({ model: "gemini-4-neon-high", effort: "high" });
  });

  it("strips a conflicting effort suffix from a suffixed slug so agy does not reject it", () => {
    expect(resolveAgyModelAndEffort("gemini-4-neon-high", "xhigh")).toEqual({ model: "gemini-4-neon", effort: "xhigh" });
    expect(resolveAgyModelAndEffort("claude-opus-5-5-low", "high")).toEqual({ model: "claude-opus-5-5", effort: "high" });
  });

  it("leaves non-effort slugs, custom URLs, and effort-only calls untouched", () => {
    expect(resolveAgyModelAndEffort("gemini-pro-orchestrator-neon", undefined)).toEqual({
      model: "gemini-pro-orchestrator-neon",
      effort: null,
    });
    expect(resolveAgyModelAndEffort("gemini-api://gemini-2.5-pro-high", "xhigh")).toEqual({
      model: "gemini-api://gemini-2.5-pro-high",
      effort: "xhigh",
    });
    expect(resolveAgyModelAndEffort(null, "xhigh")).toEqual({ model: null, effort: "xhigh" });
  });
});
