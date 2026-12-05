import { describe, expect, it } from "vitest";
import { parseAntigravityModels } from "../../../src/providers/antigravity/discovery.js";
import {
  groupAntigravityModels,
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

  it("keeps unlabeled bare slugs separate unless a confirmed base or labeled sibling exists", () => {
    expect(groupAntigravityModels([
      { id: "qwen-max", name: "qwen-max" },
      { id: "qwen-high", name: "qwen-high" },
    ])).toEqual([
      { id: "qwen-max", name: "qwen-max" },
      { id: "qwen-high", name: "qwen-high" },
    ]);

    expect(groupAntigravityModels([
      { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
      { id: "gemini-4-neon-xhigh", name: "gemini-4-neon-xhigh" },
    ])).toEqual([
      { id: "gemini-4-neon", name: "Gemini 4 Neon", supportedEfforts: ["high", "xhigh"] },
    ]);
  });

  it("produces identical grouping regardless of duplicate text row order", () => {
    const bareFirst = parseAntigravityModels("neon-high\nother-model\tOther\nneon-high\tNeon (High)\n");
    const labeledFirst = parseAntigravityModels("neon-high\tNeon (High)\nother-model\tOther\nneon-high\n");
    const untaggedNameFirst = parseAntigravityModels("neon-high\tNeon\nother-model\tOther\nneon-high\tNeon (High)\n");
    const expected = [
      { id: "neon", name: "Neon", supportedEfforts: ["high"] },
      { id: "other-model", name: "Other" },
    ];
    expect(bareFirst).toEqual(expected);
    expect(labeledFirst).toEqual(expected);
    expect(untaggedNameFirst).toEqual(expected);
  });

  it("merges mixed JSON catalogs cleanly and lets structured base rows take precedence", () => {
    expect(parseAntigravityModels(JSON.stringify({
      models: [
        { slug: "neon", display_name: "Neon", supported_efforts: ["high"] },
        "neon-high",
      ],
    }))).toEqual([
      { id: "neon", name: "Neon", supportedEfforts: ["high"] },
    ]);

    expect(parseAntigravityModels(JSON.stringify({
      models: [
        { slug: "gemini-4-carbon", display_name: "Gemini 4 Carbon", supported_efforts: ["low", "medium", "high"] },
        "gemini-4-carbon-xhigh",
      ],
    }))).toEqual([
      { id: "gemini-4-carbon", name: "Gemini 4 Carbon", supportedEfforts: ["low", "medium", "high"] },
      { id: "gemini-4-carbon-xhigh", name: "gemini-4-carbon-xhigh" },
    ]);

    expect(parseAntigravityModels(JSON.stringify({
      models: [
        { slug: "neon", supported_efforts: ["high"] },
        { slug: "neon-high", display_name: "Neon (High)", supported_efforts: ["high"] },
      ],
    }))).toEqual([
      { id: "neon", name: "Neon", supportedEfforts: ["high"] },
    ]);

    expect(parseAntigravityModels(JSON.stringify({
      models: [
        { slug: "neon-high", display_name: "Neon (High)", default_effort: "high" },
        { slug: "neon", display_name: "Neon Canonical", supported_efforts: ["low", "high"], default_effort: "low" },
      ],
    }))).toEqual([
      { id: "neon", name: "Neon Canonical", supportedEfforts: ["low", "high"], defaultEffort: "low" },
    ]);

    expect(parseAntigravityModels(JSON.stringify({
      models: [
        { slug: "neon-high", display_name: "Neon (High)", default_effort: "high" },
      ],
    }))).toEqual([
      { id: "neon", name: "Neon", supportedEfforts: ["high"], defaultEffort: "high" },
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
