import { describe, it, expect } from "vitest";
import { getProvider, listProviders } from "../src/index.js";

describe("ProviderCapabilities", () => {
  it("every registered provider declares capabilities", () => {
    for (const name of listProviders()) {
      const provider = getProvider(name);
      expect(provider.capabilities).toBeDefined();
      expect(typeof provider.capabilities.sessions).toBe("boolean");
      expect(typeof provider.capabilities.modelDiscovery).toBe("boolean");
      expect(typeof provider.capabilities.quotaProbing).toBe("boolean");
      expect(typeof provider.capabilities.mcp).toBe("boolean");
      expect(typeof provider.capabilities.skills).toBe("boolean");
      expect(typeof provider.capabilities.instructions).toBe("boolean");
      expect(typeof provider.capabilities.workspace).toBe("boolean");
      expect(typeof provider.capabilities.planMode).toBe("boolean");
      expect(typeof provider.capabilities.concurrentSend).toBe("boolean");
      expect(typeof provider.capabilities.cancelQueuedMessage).toBe("boolean");
      expect(typeof provider.capabilities.stopTask).toBe("boolean");
      expect(typeof provider.capabilities.modes).toBe("boolean");
    }
  });

  it("claude declares its capabilities", () => {
    const caps = getProvider("claude").capabilities;
    expect(caps).toEqual({
      sessionTitleRead: true,
      sessionTitleWrite: true,
      nativeTitleGeneration: true,
      sessions: true,
      modelDiscovery: true,
      quotaProbing: false,
      contextUsage: true,
      rateLimits: true,
      contextUsageRefresh: true,
      rateLimitsRefresh: true,
      mcp: true,
      skills: true,
      skillInventory: "provider-init",
      skillInvocation: "native-slash",
      instructions: true,
      workspace: true,
      planMode: true,
      concurrentSend: true,
      cancelQueuedMessage: true,
      stopTask: true,
      backgroundTaskEvents: true,
      planEvents: true,
      modes: false,
      goals: {
        mechanism: "sentinel",
        enforced: true,
        statuses: ["active", "met", "cleared"],
        clears: "both",
        telemetry: false,
      },
      durableSessions: true,
      durableHistory: true,
      localHistory: true,
      resume: true,
      modelVariants: false,
      serviceTiers: true,
      permissionRequests: true,
      questionRequests: true,
      strictMcpIsolation: true,
      upstreamProviderDisconnect: false,
      sessionModelChange: true,
      sessionVariantChange: false,
      sessionEffortChange: true,
      sessionModeChange: true,
    });
  });

  it("claude and codex declare their complete host session-control contract", () => {
    expect(getProvider("claude").capabilities).toMatchObject({
      resume: true,
      permissionRequests: true,
      questionRequests: true,
      strictMcpIsolation: true,
      sessionModelChange: true,
      sessionVariantChange: false,
      sessionEffortChange: true,
      sessionModeChange: true,
    });
    expect(getProvider("codex").capabilities).toMatchObject({
      resume: true,
      permissionRequests: true,
      questionRequests: true,
      strictMcpIsolation: true,
      sessionModelChange: true,
      sessionVariantChange: false,
      sessionEffortChange: true,
      sessionModeChange: false,
    });
  });

  it("claude and codex advertise native goal support; others don't statically", () => {
    const claude = getProvider("claude").capabilities.goals;
    expect(claude?.mechanism).toBe("sentinel");
    expect(claude?.enforced).toBe(true);

    const codex = getProvider("codex").capabilities.goals;
    expect(codex?.mechanism).toBe("model-tools");
    expect(codex?.enforced).toBe(false);
    expect(codex?.telemetry).toBe(true);

    // Sessionless / non-native providers carry no static goal capability;
    // their sessions (where they exist) still emulate via the GoalController.
    expect(getProvider("openclaw").capabilities.goals).toBeUndefined();
    expect(getProvider("process").capabilities.goals).toBeUndefined();
  });

  it("claude and codex are the only providers with concurrentSend", () => {
    for (const name of listProviders()) {
      const caps = getProvider(name).capabilities;
      const expected = name === "claude" || name === "codex";
      expect(caps.concurrentSend).toBe(expected);
    }
  });

  it("only claude supports per-message cancel", () => {
    // Codex's JSON-RPC has no per-message cancel; only turn/interrupt.
    for (const name of listProviders()) {
      const caps = getProvider(name).capabilities;
      const expected = name === "claude";
      expect(caps.cancelQueuedMessage).toBe(expected);
    }
  });

  it("only claude supports per-task stop", () => {
    // Claude's CLI exposes a `stop_task` control request; no other provider
    // does, so stopTask() is a documented no-op ({stopped:false}) elsewhere.
    for (const name of listProviders()) {
      const caps = getProvider(name).capabilities;
      const expected = name === "claude";
      expect(caps.stopTask).toBe(expected);
    }
  });

  it("claude, codex, OpenCode and Antigravity emit normalized background-task lifecycle events", () => {
    for (const name of listProviders()) {
      const expected = ["claude", "codex", "opencode", "antigravity"].includes(name);
      expect(getProvider(name).capabilities.backgroundTaskEvents === true).toBe(expected);
    }
  });

  it("claude, codex and OpenCode report the agent's plan", () => {
    for (const name of listProviders()) {
      const expected = ["claude", "codex", "opencode"].includes(name);
      expect(getProvider(name).capabilities.planEvents === true).toBe(expected);
    }
  });

  it("claude, codex, Cursor, OpenCode, and Antigravity advertise plan mode", () => {
    for (const name of listProviders()) {
      const caps = getProvider(name).capabilities;
      const expected = ["claude", "codex", "cursor", "opencode", "antigravity"].includes(name);
      expect(caps.planMode).toBe(expected);
    }
  });

  it("codex has sessions, model discovery and isolated MCP but no legacy quota probe", () => {
    const caps = getProvider("codex").capabilities;
    expect(caps.sessions).toBe(true);
    expect(caps.modelDiscovery).toBe(true);
    expect(caps.quotaProbing).toBe(false);
    expect(caps.mcp).toBe(true);
    expect(caps.strictMcpIsolation).toBe(true);
  });

  it("declares provider-specific skill inventory and invocation behavior", () => {
    const claude = getProvider("claude").capabilities;
    expect(claude.skillInventory).toBe("provider-init");
    expect(claude.skillInvocation).toBe("native-slash");

    const codex = getProvider("codex").capabilities;
    expect(codex.skillInventory).toBe("local-discovery");
    expect(codex.skillInvocation).toBe("expanded-prompt");
  });

  it("advertises durableSessions only where attachSession is implemented", () => {
    // Honest capability detection (spec §2): true for claude/codex, absent
    // elsewhere — and the flag must match the presence of `attachSession`.
    for (const type of ["claude", "codex"]) {
      const p = getProvider(type);
      expect(p.capabilities.durableSessions).toBe(true);
      expect(typeof p.attachSession).toBe("function");
    }
    for (const type of ["openclaw", "cursor", "process", "opencode", "pi", "gemini", "copilot", "antigravity"]) {
      const p = getProvider(type);
      expect(p.capabilities.durableSessions).toBeUndefined();
      expect(p.attachSession).toBeUndefined();
    }
  });

  it("advertises localHistory only where local discovery is implemented", () => {
    for (const type of listProviders()) {
      const provider = getProvider(type);
      const expected = type === "claude" || type === "codex";
      expect(provider.capabilities.localHistory === true).toBe(expected);
      expect(typeof provider.localHistory === "object").toBe(expected);
    }
  });

  it("advertises savedHistory only where provider-neutral discovery is implemented", () => {
    for (const type of listProviders()) {
      const provider = getProvider(type);
      const expected = type === "opencode";
      expect(provider.capabilities.savedHistory === true).toBe(expected);
      expect(typeof provider.savedHistory === "object").toBe(expected);
    }
  });

  it("antigravity declares its capabilities", () => {
    expect(getProvider("antigravity").capabilities).toEqual({
      sessions: true,
      modelDiscovery: true,
      quotaProbing: false,
      contextUsage: false,
      rateLimits: false,
      contextUsageRefresh: false,
      rateLimitsRefresh: false,
      mcp: false,
      skills: true,
      instructions: true,
      workspace: true,
      planMode: true,
      concurrentSend: false,
      cancelQueuedMessage: false,
      stopTask: false,
      backgroundTaskEvents: true,
      modes: true,
      resume: true,
      modelVariants: false,
      permissionRequests: false,
      questionRequests: false,
      upstreamProviderDisconnect: false,
      sessionModelChange: false,
      sessionVariantChange: false,
      sessionEffortChange: false,
      sessionModeChange: false,
    });
    const provider = getProvider("antigravity");
    expect(typeof provider.createSession).toBe("function");
    expect(typeof provider.listModels).toBe("function");
    expect(typeof provider.listModes).toBe("function");
    expect(typeof provider.probeCapabilities).toBe("function");
    expect(provider.sessionCodec).toBeDefined();
  });

  it("openclaw has no capabilities", () => {
    const caps = getProvider("openclaw").capabilities;
    expect(Object.values(caps).every((v) => v === false)).toBe(true);
  });

  it("process supports only instructions and workspace", () => {
    const caps = getProvider("process").capabilities;
    expect(caps.instructions).toBe(true);
    expect(caps.workspace).toBe(true);
    expect(caps.sessions).toBe(false);
    expect(caps.mcp).toBe(false);
    expect(caps.skills).toBe(false);
  });

  it("capabilities.sessions matches presence of createSession", () => {
    for (const name of listProviders()) {
      const provider = getProvider(name);
      if (provider.capabilities.sessions) {
        expect(provider.createSession).toBeDefined();
      }
    }
  });

  it("capabilities.modelDiscovery matches presence of listModels", () => {
    // Both directions. Hosts branch on the flag to decide whether to offer a
    // picker at all, so a provider that implements discovery while declaring
    // none is just as broken as the reverse — the capability is never read and
    // the implementation is never called.
    for (const name of listProviders()) {
      const provider = getProvider(name);
      expect(Boolean(provider.listModels), `${name} listModels vs modelDiscovery`)
        .toBe(Boolean(provider.capabilities.modelDiscovery));
    }
  });

  it("capabilities.quotaProbing matches presence of checkQuota", () => {
    for (const name of listProviders()) {
      const provider = getProvider(name);
      if (provider.capabilities.quotaProbing) {
        expect(provider.checkQuota).toBeDefined();
      }
    }
  });

  it("capabilities.modes is true iff listModes is present", () => {
    for (const name of listProviders()) {
      const provider = getProvider(name);
      expect(provider.capabilities.modes).toBe(provider.listModes !== undefined);
    }
  });
});
