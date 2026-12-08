import { openCodeInlineConfig } from "./mcp-config.js";

/**
 * Turn on OpenCode's `todowrite` tool for `planTools`.
 *
 * OpenCode 2 ships it off ("Off by default in every build, including local and
 * dev; opt in with OPENCODE_FLAGS=todo or experimental.todo: true", 2.4.1).
 * Written into `OPENCODE_CONFIG_CONTENT` beside whatever the caller put there,
 * rather than `OPENCODE_FLAGS`, whose list format is undocumented. The env is
 * part of the server pool key, so a session with the tool on never shares a
 * server with one that has it off.
 */
export function withOpenCodePlanTool(env: Record<string, string>): Record<string, string> {
  const content = openCodeInlineConfig(env);
  const experimental = content["experimental"];
  const current = experimental && typeof experimental === "object" && !Array.isArray(experimental)
    ? experimental as Record<string, unknown>
    : {};
  return {
    ...env,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...content, experimental: { ...current, todo: true } }),
  };
}
