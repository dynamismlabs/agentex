import type { ProviderConfig } from "../../types.js";

/**
 * `-c` overrides that turn on Codex's `update_plan` tool for `planTools`.
 *
 * Codex ships the tool switched off, and its config is a table, not a boolean:
 * `tools.update_plan=true` is rejected ("expected struct UpdatePlanToolConfig").
 * Verified against codex-cli 0.171.0: with the override the model writes a
 * plan, without it reports no plan tool.
 */
export function codexPlanToolArgs(config: Pick<ProviderConfig, "planTools">): string[] {
  return config.planTools ? ["-c", "tools.update_plan.enabled=true"] : [];
}
