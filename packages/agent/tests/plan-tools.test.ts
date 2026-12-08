import { describe, expect, it } from "vitest";
import { applyClaudePlanTools } from "../src/providers/claude/plan.js";
import { codexPlanToolArgs } from "../src/providers/codex/plan-tool.js";
import { withOpenCodePlanTool } from "../src/providers/opencode/plan-tool.js";

describe("planTools switches", () => {
  it("Claude: sets CLAUDE_CODE_ENABLE_TODO_TOOLS only when asked", () => {
    const on: Record<string, string> = {};
    applyClaudePlanTools(on, { planTools: true });
    expect(on).toEqual({ CLAUDE_CODE_ENABLE_TODO_TOOLS: "1" });
    const off: Record<string, string> = {};
    applyClaudePlanTools(off, {});
    expect(off).toEqual({});
  });

  it("Codex: enables update_plan as a table, since a bare boolean is rejected", () => {
    expect(codexPlanToolArgs({ planTools: true })).toEqual(["-c", "tools.update_plan.enabled=true"]);
    expect(codexPlanToolArgs({ planTools: false })).toEqual([]);
    expect(codexPlanToolArgs({})).toEqual([]);
  });

  it("OpenCode: adds experimental.todo beside the caller's inline config", () => {
    const env = withOpenCodePlanTool({
      PATH: "/bin",
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp: { servers: { a: {} } }, experimental: { location_idle_timeout: false } }),
    });
    expect(env["PATH"]).toBe("/bin");
    expect(JSON.parse(env["OPENCODE_CONFIG_CONTENT"]!)).toEqual({
      mcp: { servers: { a: {} } },
      experimental: { location_idle_timeout: false, todo: true },
    });
    expect(JSON.parse(withOpenCodePlanTool({})["OPENCODE_CONFIG_CONTENT"]!)).toEqual({ experimental: { todo: true } });
  });

  it("OpenCode: refuses inline config OpenCode would reject", () => {
    expect(() => withOpenCodePlanTool({ OPENCODE_CONFIG_CONTENT: "not json" })).toThrow();
  });
});
