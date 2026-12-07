import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { createSessionRecord } from "../../../src/sessions/record.js";
import { clearModelCache } from "../../../src/utils/model-cache.js";
import { acquireOpenCodeServer } from "../../../src/providers/opencode/server.js";
import { OpenCodeClient } from "../../../src/providers/opencode/client.js";
import { probeOpenCodeCapabilities } from "../../../src/providers/opencode/probe.js";
import { listOpenCodeModels, openCodeV2ModelsFromPayload } from "../../../src/providers/opencode/discovery.js";
import { listOpenCodeModes } from "../../../src/providers/opencode/modes.js";
import { openCodeUpstreamProviders } from "../../../src/providers/opencode/manager.js";
import { collectHistory, attachOpenCodeHistory, historicalEvents, OpenCodeHistoryResyncLimitError } from "../../../src/providers/opencode/history.js";
import { discoverOpenCodeSavedSessions, openCodeSavedHistory, readOpenCodeSavedSession } from "../../../src/providers/opencode/saved-history.js";
import { createOpenCodeSession } from "../../../src/providers/opencode/http-session.js";
import { terminalOutcome } from "../../../src/providers/opencode/event-parse.js";
import { parseOpenCodeJsonl, parseOpenCodeStreamLine } from "../../../src/providers/opencode/parse.js";
import { executeOpenCodeProvider } from "../../../src/providers/opencode/execute.js";
import { ensureV2IntegrationsReady, isOpenCodeV2Binary, normalizeV2MessageToEnvelope, parseMajorVersion } from "../../../src/providers/opencode/v2.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = "agentex-oc-v2-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExecutable(filePath: string, content: string): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
}

afterEach(async () => {
  clearModelCache();
  vi.unstubAllGlobals();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("OpenCode v2 helpers & binary discovery", () => {
  it("parses v1 and v2 CLI version outputs", () => {
    expect(parseMajorVersion("2.3.0")).toBe(2);
    expect(parseMajorVersion("opencode v2.1.4")).toBe(2);
    expect(parseMajorVersion("1.3.2")).toBe(1);
    expect(parseMajorVersion("unknown")).toBeNull();
  });

  it("discovers opencode installed at ~/.opencode/bin/opencode even when absent from PATH", async () => {
    const home = makeTempDir("oc-home-");
    const binPath = writeExecutable(path.join(home, ".opencode", "bin", "opencode"), "#!/bin/sh\necho 2.3.0\n");
    const prevHome = process.env["HOME"];
    const prevPath = process.env["PATH"];
    process.env["HOME"] = home;
    process.env["PATH"] = "/nonexistent-dir";
    vi.resetModules();
    try {
      const { findBinary: findBinaryFresh } = await import("../../../src/utils/binary.js");
      const resolved = await findBinaryFresh("opencode");
      expect(resolved.bin).toBe(binPath);
    } finally {
      if (prevHome === undefined) delete process.env["HOME"];
      else process.env["HOME"] = prevHome;
      process.env["PATH"] = prevPath;
      vi.resetModules();
    }
  });
});

async function startFakeOpenCodeV2Server(options: {
  handle: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    bodyText: string,
    emitSse: (event: Record<string, unknown>) => void,
  ) => void | Promise<void>;
}) {
  const sseClients = new Set<http.ServerResponse>();
  const emitSse = (event: Record<string, unknown>) => {
    const line = `event: server\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of sseClients) {
      client.write(line);
    }
  };

  const server = http.createServer(async (req, res) => {
    const url = req.url ?? "/";
    if (url.startsWith("/api/event")) {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.flushHeaders();
      res.write(": connected\n\n");
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const bodyText = Buffer.concat(chunks).toString("utf8");

    if (url === "/api/info") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ version: "2.3.0", pid: process.pid }));
      return;
    }
    if (url === "/global/health" || url === "/doc") {
      // Simulate OpenCode v2 SPA HTML fallback on legacy v1 paths!
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><html></html>");
      return;
    }

    await options.handle(req, res, bodyText, emitSse);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;
  cleanups.push(() => new Promise<void>((resolve) => {
    for (const c of sseClients) c.end();
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));
  return { baseUrl, emitSse };
}

function createFakeV2Script(baseUrl: string, version = "2.3.0"): string {
  const dir = makeTempDir("oc-v2-bin-");
  return writeExecutable(
    path.join(dir, "opencode"),
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("${version}");
  process.exit(0);
}
if (args[0] === "serve") {
  console.log("opencode server listening on ${baseUrl}");
  setInterval(() => {}, 10000);
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGINT", () => process.exit(0));
}
`,
  );
}

describe("OpenCode v2 server, probe, discovery & modes", () => {
  it("detects v2 server on /api/info even when /global/health returns SPA HTML", async () => {
    const { baseUrl } = await startFakeOpenCodeV2Server({
      handle: (_req, res) => {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
      },
    });
    const bin = createFakeV2Script(baseUrl);
    const cwd = makeTempDir("oc-cwd-");
    const server = await acquireOpenCodeServer(bin, [], process.env, cwd);
    cleanups.push(async () => {
      server.release();
      await server.retireAuthStore({ force: true });
    });

    expect(server.apiVersion).toBe(2);
    expect(server.serverVersion).toBe("2.3.0");
  });

  it("invalidates version detection after binary replacement and does not cache transient failures", async () => {
    const dir = makeTempDir("oc-ver-cache-");
    const bin = path.join(dir, "opencode");

    // Simulate a transient failure first (failing exit code), then fix binary to 1.3.2, then upgrade to 2.3.0.
    writeExecutable(bin, "#!/bin/sh\nexit 1\n");
    await expect(isOpenCodeV2Binary(bin)).resolves.toBe(false);

    // Bump mtime + replace with 1.3.2.
    writeExecutable(bin, "#!/bin/sh\necho 1.3.2\n");
    fs.utimesSync(bin, new Date(Date.now() + 1000), new Date(Date.now() + 1000));
    await expect(isOpenCodeV2Binary(bin)).resolves.toBe(false);

    // Replace same path with 2.3.0 and distinct mtime/size.
    writeExecutable(bin, "#!/bin/sh\necho opencode v2.3.0\n");
    fs.utimesSync(bin, new Date(Date.now() + 2000), new Date(Date.now() + 2000));
    await expect(isOpenCodeV2Binary(bin)).resolves.toBe(true);
  });

  it("retries cold empty /api/agent responses during mode listing and capability probing", async () => {
    let agentCalls = 0;
    const { baseUrl } = await startFakeOpenCodeV2Server({
      handle: (req, res) => {
        if (req.url === "/openapi.json") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            paths: {
              "/api/session": { get: {}, post: {} },
              "/api/session/{sessionID}": { get: {} },
              "/api/session/{sessionID}/prompt": { post: {} },
              "/api/session/{sessionID}/message": { get: {} },
              "/api/session/{sessionID}/agent": { post: {} },
              "/api/session/{sessionID}/permission": { get: {} },
              "/api/session/{sessionID}/permission/{requestID}/reply": { post: {} },
              "/api/session/{sessionID}/form": { get: {} },
              "/api/session/{sessionID}/form/{formID}/reply": { post: {} },
              "/api/model": { get: {} },
            },
          }));
          return;
        }
        if (req.url === "/api/agent") {
          agentCalls += 1;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            data: agentCalls >= 3
              ? [
                  { id: "build", name: "Build", mode: "primary", hidden: false },
                  { id: "plan", name: "Plan", mode: "primary", hidden: false },
                ]
              : [],
          }));
          return;
        }
        res.writeHead(404).end();
      },
    });

    const bin = createFakeV2Script(baseUrl);
    const cwd = makeTempDir("oc-cold-agents-");
    const modes = await listOpenCodeModes({ cwd, config: { command: bin } });
    expect(modes.map((m) => m.id)).toEqual(["build", "plan"]);

    agentCalls = 0;
    const report = await probeOpenCodeCapabilities({ cwd, config: { command: bin } });
    expect(report.capabilities.modes?.supported).toBe(true);
    expect(report.capabilities.planMode?.supported).toBe(true);
  });

  it("waits for a cold catalog, plugin providers included, before listing models", async () => {
    // OpenCode 2.4.1 builds its catalog on the first request it gets, so that
    // request sees nothing. Integrations and the built-in providers' models fill
    // in a few hundred ms later, and plugin providers arrive with their sign-in
    // methods up to about 1.6 s after that.
    let loadStartedAt: number | null = null;
    const stage = (): 0 | 1 | 2 => {
      if (loadStartedAt === null) {
        loadStartedAt = Date.now();
        return 0;
      }
      const elapsed = Date.now() - loadStartedAt;
      return elapsed >= 1_700 ? 2 : elapsed >= 300 ? 1 : 0;
    };
    const send = (res: http.ServerResponse, data: unknown[]) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data }));
    };
    const { baseUrl } = await startFakeOpenCodeV2Server({
      handle: (req, res) => {
        const loaded = stage();
        const builtIn = loaded >= 1;
        const plugins = loaded === 2;
        if (req.url === "/api/integration") {
          send(res, [
            ...(builtIn ? [{ id: "anthropic", name: "Anthropic", methods: [{ type: "key", label: "API key" }] }] : []),
            ...(plugins ? [{ id: "opencode", name: "OpenCode Zen", methods: [{ id: "oauth", type: "oauth", label: "Sign in" }] }] : []),
          ]);
          return;
        }
        if (req.url === "/api/provider") {
          send(res, [
            ...(builtIn ? [{ id: "anthropic", name: "Anthropic" }] : []),
            ...(plugins ? [{ id: "opencode", name: "OpenCode Zen" }] : []),
          ]);
          return;
        }
        if (req.url === "/api/model") {
          send(res, [
            ...(builtIn ? [{ id: "claude-opus-5-5", providerID: "anthropic", type: "chat", name: "Claude Opus 5.5" }] : []),
            ...(plugins ? [{ id: "zen-coder", providerID: "opencode", type: "chat", name: "Zen Coder" }] : []),
          ]);
          return;
        }
        res.writeHead(404).end();
      },
    });

    const bin = createFakeV2Script(baseUrl);
    const models = await listOpenCodeModels({ cwd: makeTempDir("oc-cold-models-"), config: { command: bin } });
    expect(models.map((model) => [model.id, model.providerName])).toEqual([
      ["anthropic/claude-opus-5-5", "Anthropic"],
      ["opencode/zen-coder", "OpenCode Zen"],
    ]);
  });

  it("checks integrations again after a wait that gave up, and remembers one that settled", async () => {
    let calls = 0;
    let failing = true;
    const client = {
      async json<T>(): Promise<T> {
        calls += 1;
        if (failing) throw new Error("still starting");
        return { data: [{ id: "opencode", methods: [{ id: "oauth", type: "oauth" }] }] } as T;
      },
    };
    await ensureV2IntegrationsReady(client, 1);
    expect(calls).toBe(1);

    failing = false;
    await ensureV2IntegrationsReady(client, 1);
    const settledAfter = calls;
    expect(settledAfter).toBeGreaterThan(1);
    await ensureV2IntegrationsReady(client, 1);
    expect(calls).toBe(settledAfter);
  });

  it("probes v2 capabilities, models, and modes", async () => {
    const { baseUrl } = await startFakeOpenCodeV2Server({
      handle: (req, res) => {
        if (req.url === "/openapi.json") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            paths: {
              "/api/session": { get: {}, post: {} },
              "/api/session/{sessionID}": { get: {} },
              "/api/session/{sessionID}/prompt": { post: {} },
              "/api/session/{sessionID}/message": { get: {} },
              "/api/session/{sessionID}/model": { post: {} },
              "/api/session/{sessionID}/agent": { post: {} },
              "/api/session/{sessionID}/permission": { get: {} },
              "/api/session/{sessionID}/permission/{requestID}/reply": { post: {} },
              "/api/session/{sessionID}/form": { get: {} },
              "/api/session/{sessionID}/form/{formID}/reply": { post: {} },
              "/api/model": { get: {} },
              "/api/credential/{credentialID}": { delete: {} },
              "/api/config": { get: {} },
              "/api/experimental/mcp/{server}": { put: {} },
            },
          }));
          return;
        }
        if (req.url === "/api/agent") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            data: [
              { id: "build", name: "Build", description: "Default agent", mode: "primary", hidden: false },
              { id: "plan", name: "Plan", description: "Read-only planner", mode: "primary", hidden: false },
              { id: "general", name: "General", mode: "subagent", hidden: false },
              { id: "title", name: "Title", mode: "primary", hidden: true },
            ],
          }));
          return;
        }
        if (req.url === "/api/provider") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            data: [{ id: "anthropic", integrationID: "anthropic", name: "Anthropic", activation: "enabled" }],
          }));
          return;
        }
        if (req.url === "/api/model") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            data: [
              {
                id: "claude-sonnet-4-5",
                modelID: "claude-sonnet-4-5",
                providerID: "anthropic",
                type: "chat",
                name: "Claude Sonnet 4.5",
                capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
                variants: [{ id: "low" }, { id: "high" }],
                cost: [{ input: 3, output: 15 }],
                limit: { context: 200000, output: 64000 },
              },
              {
                id: "img-gen-1",
                providerID: "anthropic",
                type: "image",
                name: "Image Gen",
              },
            ],
          }));
          return;
        }
        res.writeHead(404).end();
      },
    });

    const bin = createFakeV2Script(baseUrl);
    const cwd = makeTempDir("oc-cwd-");
    const ctx = { cwd, config: { command: bin } };

    const report = await probeOpenCodeCapabilities(ctx);
    expect(report.binary.status).toBe("supported");
    expect(report.binary.protocolProfile).toBe("opencode-server-auth-v2");
    expect(report.binary.version).toBe("2.3.0");
    expect(report.capabilities.sessions?.supported).toBe(true);
    expect(report.capabilities.upstreamProviderDisconnect?.supported).toBe(true);
    expect(report.capabilities.savedHistory?.supported).toBe(true);
    expect(report.capabilities.mcp?.supported).toBe(true);
    expect(report.capabilities.strictMcpIsolation?.supported).toBe(true);
    expect(report.capabilities.planMode?.supported).toBe(true);
    expect(report.capabilities.modes?.supported).toBe(true);
    expect(report.capabilities.sessionEffortChange?.supported).toBe(report.capabilities.sessionVariantChange?.supported);

    const models = await listOpenCodeModels(ctx);
    expect(models).toEqual([
      {
        id: "anthropic/claude-sonnet-4-5",
        name: "Claude Sonnet 4.5",
        provider: "anthropic",
        providerName: "Anthropic",
        supportedEfforts: ["low", "high"],
        contextWindow: 200000,
        maxOutputTokens: 64000,
        inputCostPerMillion: 3,
        outputCostPerMillion: 15,
        supportsImages: true,
        supportsTools: true,
      },
    ]);

    const modes = await listOpenCodeModes(ctx);
    expect(modes).toEqual([
      { id: "build", name: "Build", description: "Default agent" },
      { id: "plan", name: "Plan", description: "Read-only planner" },
    ]);
  });

  it("parses direct v2 model payloads accurately", () => {
    const parsed = openCodeV2ModelsFromPayload(
      { data: [{ modelID: "gpt-5", providerID: "openai", name: "GPT-5", capabilities: { tools: false, input: ["text"] }, variants: [], cost: [] }] },
      { data: [{ id: "openai", name: "OpenAI" }] },
    );
    expect(parsed).toEqual([
      {
        id: "openai/gpt-5",
        name: "GPT-5",
        provider: "openai",
        providerName: "OpenAI",
        supportsImages: false,
        supportsTools: false,
      },
    ]);
  });
});

describe("OpenCode v2 upstream providers", () => {
  it("supports listing, key connect, code/auto OAuth, and credential disconnect", async () => {
    const deletedCreds: string[] = [];
    const connectedKeys: unknown[] = [];
    let attemptStatus = "pending";

    const { baseUrl } = await startFakeOpenCodeV2Server({
      handle: (req, res, bodyText) => {
        const url = req.url ?? "/";
        if (url === "/openapi.json") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ paths: { "/api/credential/{credentialID}": { delete: {} } } }));
          return;
        }
        if (url === "/api/provider") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            data: [{ id: "anthropic", integrationID: "anthropic", name: "Anthropic", activation: "enabled" }],
          }));
          return;
        }
        if (url === "/api/provider/anthropic") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: { id: "anthropic", integrationID: "anthropic" } }));
          return;
        }
        if (url === "/api/integration") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            data: [
              {
                id: "anthropic",
                name: "Anthropic",
                methods: [
                  { type: "key", label: "API Key" },
                  { id: "claude-max", type: "oauth", label: "Claude Pro/Max" },
                  { type: "env", names: ["ANTHROPIC_API_KEY"] },
                ],
                connections: [{ type: "credential", id: "cred_1", label: "Default", method: "key" }],
              },
            ],
          }));
          return;
        }
        if (url === "/api/integration/anthropic") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            data: {
              id: "anthropic",
              name: "Anthropic",
              methods: [
                { type: "key", label: "API Key" },
                { id: "claude-max", type: "oauth", label: "Claude Pro/Max" },
                { type: "env", names: ["ANTHROPIC_API_KEY"] },
              ],
              connections: [{ type: "credential", id: "cred_1", label: "Default", method: "key" }],
            },
          }));
          return;
        }
        if (url === "/api/credential") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [] }));
          return;
        }
        if (url === "/api/integration/anthropic/connect/key" && req.method === "POST") {
          connectedKeys.push(JSON.parse(bodyText));
          res.writeHead(204).end();
          return;
        }
        if (url === "/api/integration/anthropic/connect/oauth" && req.method === "POST") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            data: {
              attemptID: "att_123",
              url: "https://auth.example/oauth",
              instructions: "Complete in browser",
              mode: "auto",
            },
          }));
          return;
        }
        if (url === "/api/integration/anthropic/connect/oauth/att_123" && req.method === "GET") {
          const current = attemptStatus;
          attemptStatus = "complete";
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: { status: current, time: { created: 1, expires: 2 } } }));
          return;
        }
        if (url === "/api/credential/cred_1" && req.method === "DELETE") {
          deletedCreds.push("cred_1");
          res.writeHead(204).end();
          return;
        }
        res.writeHead(404).end();
      },
    });

    const bin = createFakeV2Script(baseUrl);
    const cwd = makeTempDir("oc-cwd-");
    const ctx = { cwd, config: { command: bin } };

    const providers = await openCodeUpstreamProviders.list(ctx);
    expect(providers).toHaveLength(1);
    expect(providers[0]!.connected).toBe(true);
    expect(providers[0]!.authMethodIds).toHaveLength(2);

    const methods = await openCodeUpstreamProviders.authMethods("anthropic", ctx);
    expect(methods.map((m) => m.type)).toEqual(["api_key", "oauth"]);

    await openCodeUpstreamProviders.setApiKey("anthropic", "sk-test", ctx);
    expect(connectedKeys).toEqual([{ key: "sk-test" }]);

    const flow = await openCodeUpstreamProviders.beginOAuth("anthropic", methods[1]!.id, undefined, ctx);
    expect(flow.completion).toBe("automatic");
    expect(flow.url).toBe("https://auth.example/oauth");
    await openCodeUpstreamProviders.completeOAuth(flow.id, undefined, ctx);

    await expect(openCodeUpstreamProviders.canDisconnect("anthropic", ctx)).resolves.toBe(true);
    await openCodeUpstreamProviders.disconnect("anthropic", ctx);
    expect(deletedCreds).toEqual(["cred_1"]);
  });
});

describe("OpenCode v2 history & saved-history", () => {
  it("normalizes v2 messages with deterministic part ids and tool results", () => {
    const userEnv = normalizeV2MessageToEnvelope({
      id: "msg_u1",
      type: "user",
      time: { created: 1000 },
      text: "Hello",
    });
    expect(userEnv).toEqual({
      info: { id: "msg_u1", role: "user", time: { created: 1000 } },
      parts: [{ id: "msg_u1:part:0", messageID: "msg_u1", type: "text", text: "Hello" }],
    });

    const assistantEnv = normalizeV2MessageToEnvelope({
      id: "msg_a1",
      type: "assistant",
      agent: "build",
      model: { id: "claude-sonnet-4-5", providerID: "anthropic" },
      time: { created: 1001, completed: 1002 },
      finish: "stop",
      cost: 0.01,
      tokens: { input: 10, output: 20, reasoning: 5, cache: { read: 2, write: 0 } },
      content: [
        { type: "reasoning", text: "Thinking..." },
        {
          type: "tool",
          id: "call_1",
          name: "bash",
          state: { status: "completed", input: { command: "pwd" }, content: [{ type: "text", text: "/tmp" }] },
        },
        { type: "text", text: "All done." },
      ],
    });
    expect(assistantEnv?.parts[0]).toEqual({ id: "msg_a1:part:0", messageID: "msg_a1", type: "reasoning", text: "Thinking..." });
    expect(assistantEnv?.parts[1]).toEqual({
      type: "tool",
      id: "call_1",
      callID: "call_1",
      messageID: "msg_a1",
      tool: "bash",
      state: { status: "completed", input: { command: "pwd" }, output: "/tmp" },
    });
    expect(assistantEnv?.parts[2]).toEqual({ id: "msg_a1:part:2", messageID: "msg_a1", type: "text", text: "All done." });

    const replayed = historicalEvents(assistantEnv!, "ses_1", { apiVersion: 2 });
    expect(replayed.map((r) => [r.event.type, r.event.eventId, r.event.messageId])).toEqual([
      ["thinking", "msg_a1:part:0", "msg_a1"],
      ["tool_call", "call_1:call", "msg_a1"],
      ["tool_result", "call_1:result", "msg_a1"],
      ["assistant", "msg_a1:part:2", "msg_a1"],
      ["result", "msg_a1:result", "msg_a1"],
    ]);

    expect(normalizeV2MessageToEnvelope({ id: "msg_meta", type: "agent-switched" })).toBeNull();
    expect(terminalOutcome({ error: { type: "interrupted", message: "Stopped" } }, false).status).toBe("aborted");
  });

  it("paginates v2 durable and saved history", async () => {
    const seenUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        seenUrls.push(input);
        const url = new URL(input);
        if (url.pathname === "/api/session") {
          return Response.json({
            data: [
              {
                id: "ses_1",
                title: "Refactor",
                time: { created: 1000, updated: 2000 },
                location: { directory: "/repo/app" },
              },
            ],
            cursor: { next: null, previous: null },
          });
        }
        if (url.pathname === "/api/session/ses_1/message") {
          const order = url.searchParams.get("order");
          const cursor = url.searchParams.get("cursor");
          if (url.searchParams.get("type") === "user") {
            return Response.json({
              data: [{ id: "m1", type: "user", time: { created: 1000 }, text: "First prompt" }],
              cursor: { next: null, previous: null },
            });
          }
          if (order === "desc" && !cursor) {
            return Response.json({
              data: [
                { id: "m3", type: "idle", time: { created: 1003 } },
                {
                  id: "m2",
                  type: "assistant",
                  agent: "build",
                  model: { id: "claude-sonnet-4-5", providerID: "anthropic" },
                  time: { created: 1002 },
                  finish: "stop",
                  content: [{ type: "text", text: "Reply text" }],
                },
              ],
              cursor: { next: "page2", previous: null },
            });
          }
          if (cursor === "page2") {
            return Response.json({
              data: [{ id: "m1", type: "user", time: { created: 1000 }, text: "First prompt" }],
              cursor: { next: null, previous: null },
            });
          }
        }
        return new Response("not found", { status: 404 });
      }),
    );

    const client = new OpenCodeClient("http://127.0.0.1:9999", "pw");
    const sessions = [];
    for await (const session of discoverOpenCodeSavedSessions(client, { includeArchived: true }, 2)) {
      sessions.push(session);
    }
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.cwd).toBe("/repo/app");
    // Must omit `archived=true` when includeArchived is true (since archived=true filters ONLY archived in v2).
    expect(seenUrls.some((u) => u.includes("/api/session?") && !u.includes("archived="))).toBe(true);

    const events = await collectHistory(client, "ses_1", undefined, { includeUserMessages: true, apiVersion: 2 });
    expect(events.map((e) => e.event.type)).toEqual(["user", "assistant", "result"]);
    expect(events[0]!.event.type === "user" && events[0]!.event.text).toBe("First prompt");
    expect(events[1]!.event.type === "assistant" && events[1]!.event.text).toBe("Reply text");

    // Incremental catch-up from user checkpoint yields only subsequent events.
    const incremental = await collectHistory(
      client,
      "ses_1",
      { after: events[0]!.checkpoint },
      { includeUserMessages: true, apiVersion: 2 },
    );
    expect(incremental.map((e) => e.event.type)).toEqual(["assistant", "result"]);

    const savedYields = [];
    for await (const item of readOpenCodeSavedSession(client, sessions[0]!, {}, 2)) {
      savedYields.push(item);
    }
    expect(savedYields.map((y) => y.event.type)).toEqual(["user", "assistant", "result"]);
    vi.unstubAllGlobals();

    // attachOpenCodeHistory exercises apiVersion: 2 server path cleanly, including trailing `idle` records.
    let idleOutcome: "succeeded" | "failed" = "succeeded";
    const { baseUrl } = await startFakeOpenCodeV2Server({
      handle: (req, res) => {
        if ((req.url ?? "").startsWith("/api/session/ses_1/message")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            data: [
              { id: "m_idle", type: "idle", outcome: idleOutcome, time: { created: 1003 } },
              {
                id: "m2",
                type: "assistant",
                agent: "build",
                model: { id: "claude-sonnet-4-5", providerID: "anthropic" },
                time: { created: 1002 },
                finish: "stop",
                content: [{ type: "text", text: "Attached" }],
              },
            ],
          }));
          return;
        }
        res.writeHead(404).end();
      },
    });
    const bin = createFakeV2Script(baseUrl);
    const cwd = makeTempDir("oc-cwd-");
    const attachment = await attachOpenCodeHistory(
      createSessionRecord({
        providerType: "opencode",
        params: { sessionId: "ses_1", cwd },
        cwd,
        displayId: "ses_1",
      }),
      { config: { command: bin } },
    );
    expect(attachment.lastTurn).toBe("completed");
    await attachment.close();

    idleOutcome = "failed";
    const failedAttachment = await attachOpenCodeHistory(
      createSessionRecord({
        providerType: "opencode",
        params: { sessionId: "ses_1", cwd },
        cwd,
        displayId: "ses_1",
      }),
      { config: { command: bin } },
    );
    expect(failedAttachment.lastTurn).toBe("interrupted");
    await failedAttachment.close();
  });

  it("throws OpenCodeHistoryResyncLimitError when 100 v2 pages contain filtered idle items and cursor.next persists", async () => {
    let page = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      page += 1;
      return Response.json({
        data: Array.from({ length: 100 }, (_, i) =>
          i === 0 ? { id: `idle-${page}`, type: "idle", outcome: "succeeded" } : { id: `m-${page}-${i}`, type: "user", text: `msg ${page}/${i}` },
        ),
        cursor: { next: `page-${page + 1}` },
      });
    }));

    const client = new OpenCodeClient("http://127.0.0.1:9999", "pw");
    await expect(
      collectHistory(client, "ses_overflow", undefined, { includeUserMessages: true, apiVersion: 2 }),
    ).rejects.toBeInstanceOf(OpenCodeHistoryResyncLimitError);
  });

  it("sets archived=false on v2 saved history when includeArchived is false", async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string) => {
      requestedUrls.push(input);
      return Response.json({ data: [], cursor: { next: null } });
    }));
    const client = new OpenCodeClient("http://127.0.0.1:9999", "pw");
    for await (const _ of discoverOpenCodeSavedSessions(client, { includeArchived: false }, 2)) {
      // noop
    }
    expect(requestedUrls[0]).toContain("archived=false");
  });
});

describe("OpenCode v2 HTTP/SSE session", () => {
  it("creates session, streams deltas & tools, handles permission & form, and interrupts", async () => {
    const permissionReplies: unknown[] = [];
    const formReplies: unknown[] = [];
    const interrupts: string[] = [];
    const createdBodies: unknown[] = [];

    const { baseUrl } = await startFakeOpenCodeV2Server({
      handle: (req, res, bodyText, emitSse) => {
        const url = req.url ?? "/";
        if (url === "/api/session" && req.method === "POST") {
          createdBodies.push(JSON.parse(bodyText));
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: { id: "ses_v2_live" } }));
          return;
        }
        if (url === "/api/session/ses_v2_live/permission" || url === "/api/session/ses_v2_live/form") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [] }));
          return;
        }
        if (url === "/api/session/ses_v2_live/prompt" && req.method === "POST") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            data: {
              id: "msg_user_1",
              sessionID: "ses_v2_live",
              time: { created: Date.now() },
              type: "user",
            },
          }));
          setTimeout(() => {
            emitSse({ id: "e1", created: 1, type: "session.execution.started", data: { sessionID: "ses_v2_live" } });
            emitSse({
              id: "e2",
              created: 2,
              type: "session.reasoning.delta",
              data: { sessionID: "ses_v2_live", assistantMessageID: "msg_asst_1", ordinal: 0, delta: "Plan..." },
            });
            emitSse({
              id: "e3",
              created: 3,
              type: "session.tool.input.started",
              data: { sessionID: "ses_v2_live", assistantMessageID: "msg_asst_1", id: "tool_1", name: "bash" },
            });
            emitSse({
              id: "e4",
              created: 4,
              type: "session.tool.called",
              data: { sessionID: "ses_v2_live", assistantMessageID: "msg_asst_1", id: "tool_1", input: { command: "ls" }, executed: false },
            });
            emitSse({
              id: "e5",
              created: 5,
              type: "permission.asked",
              data: { id: "perm_1", sessionID: "ses_v2_live", action: "bash", resources: ["ls"], message: "Run ls" },
            });
          }, 15);
          return;
        }
        if (url === "/api/session/ses_v2_live/permission/perm_1/reply" && req.method === "POST") {
          permissionReplies.push(JSON.parse(bodyText));
          res.writeHead(204).end();
          setTimeout(() => {
            emitSse({
              id: "e6",
              created: 6,
              type: "session.tool.success",
              data: {
                sessionID: "ses_v2_live",
                assistantMessageID: "msg_asst_1",
                id: "tool_1",
                content: [{ type: "text", text: "file.txt" }],
                executed: true,
              },
            });
            emitSse({
              id: "e7",
              created: 7,
              type: "form.created",
              data: {
                form: {
                  id: "frm_1",
                  sessionID: "ses_v2_live",
                  title: "Confirm",
                  fields: [
                    {
                      key: "env",
                      title: "Select target?",
                      type: "multiselect",
                      options: [{ value: "prod", label: "Production" }],
                      maxItems: 1,
                    },
                  ],
                },
              },
            });
          }, 15);
          return;
        }
        if (url === "/api/session/ses_v2_live/form/frm_1/reply" && req.method === "POST") {
          formReplies.push(JSON.parse(bodyText));
          res.writeHead(204).end();
          setTimeout(() => {
            emitSse({
              id: "e8",
              created: 8,
              type: "session.text.delta",
              data: { sessionID: "ses_v2_live", assistantMessageID: "msg_asst_1", ordinal: 2, delta: "Done!" },
            });
            emitSse({ id: "e9", created: 9, type: "session.execution.succeeded", data: { sessionID: "ses_v2_live" } });
          }, 15);
          return;
        }
        if (url === "/api/experimental/session/ses_v2_live/wait") {
          setTimeout(() => res.writeHead(204).end(), 200);
          return;
        }
        if (url.startsWith("/api/session/ses_v2_live/message")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            data: [
              {
                id: "msg_asst_1",
                type: "assistant",
                agent: "build",
                model: { id: "claude-sonnet-4-5", providerID: "anthropic" },
                time: { created: Date.now() },
                finish: "stop",
                cost: 0.02,
                tokens: { input: 50, output: 20, reasoning: 5, cache: { read: 10, write: 0 } },
                content: [{ type: "text", text: "Done!" }],
              },
              { id: "msg_user_1", type: "user", time: { created: Date.now() }, text: "Hi" },
            ],
          }));
          return;
        }
        if (url === "/api/session/ses_v2_live/interrupt" && req.method === "POST") {
          interrupts.push("ses_v2_live");
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ interrupted: true }));
          return;
        }
        res.writeHead(404).end();
      },
    });

    const bin = createFakeV2Script(baseUrl);
    const cwd = makeTempDir("oc-cwd-");
    const events: Array<{ type: string; [k: string]: unknown }> = [];

    const session = await createOpenCodeSession({
      cwd,
      config: {
        command: bin,
        model: "anthropic/claude-sonnet-4-5",
        modelVariant: "high",
        modeId: "build",
      },
      onEvent: (ev) => {
        events.push(ev as unknown as { type: string; [k: string]: unknown });
      },
      onUserInputRequest: async (req) => {
        if (req.toolName === "AskUserQuestion") {
          return { allow: true, updatedInput: { answers: { "Select target?": "Production" } } };
        }
        return { allow: true };
      },
    });

    expect(createdBodies[0]).toEqual({
      model: { providerID: "anthropic", id: "claude-sonnet-4-5", variant: "high" },
      agent: "build",
    });

    const handle = await session.send("Hi");
    const result = await handle.result;
    expect(result.status).toBe("completed");
    expect(result.summary).toBe("Done!");
    expect(result.costUsd).toBe(0.02);
    expect(permissionReplies).toEqual([{ decision: "once" }]);
    expect(formReplies).toEqual([{ answer: { env: ["prod"] } }]);
    expect(events.map((e) => e.type)).toEqual(["thinking", "tool_call", "tool_result", "assistant", "result"]);

    await session.interrupt();
    expect(interrupts).toEqual(["ses_v2_live"]);
    await session.close();
  });

  it("handles /wait fallback idle failures/interrupts, aborts losing /wait requests, supports fixed-choice string forms, resumes model/agent, and aborts mid-turn", async () => {
    let scenario: "wait_idle_failed" | "wait_aborted_on_sse" | "string_form_and_interrupt" = "wait_idle_failed";
    let waitClosed = false;
    let formAttempt = 0;
    let formPending = false;
    const stringForm = {
      id: "frm_str_1",
      sessionID: "ses_edge",
      title: "Env",
      fields: [
        {
          key: "env",
          title: "Choose environment",
          type: "string",
          options: [{ value: "prod", label: "Production" }],
          custom: false,
        },
      ],
    };
    const seenFormRequests: Array<{ options: unknown; answer: unknown }> = [];
    const formBodies: unknown[] = [];
    const modelUpdates: unknown[] = [];
    const agentUpdates: unknown[] = [];
    const promptsReceived: unknown[] = [];

    const { baseUrl } = await startFakeOpenCodeV2Server({
      handle: (req, res, bodyText, emitSse) => {
        const url = req.url ?? "/";
        if (url === "/api/session" && req.method === "POST") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: { id: "ses_edge" } }));
          return;
        }
        if (url === "/api/session/ses_edge/model" && req.method === "POST") {
          modelUpdates.push(JSON.parse(bodyText));
          res.writeHead(204).end();
          return;
        }
        if (url === "/api/session/ses_edge/agent" && req.method === "POST") {
          agentUpdates.push(JSON.parse(bodyText));
          res.writeHead(204).end();
          return;
        }
        if (url === "/api/session/ses_edge/permission") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [] }));
          return;
        }
        if (url === "/api/session/ses_edge/form") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: formPending ? [stringForm] : [] }));
          return;
        }
        if (url === "/api/session/ses_edge/prompt" && req.method === "POST") {
          promptsReceived.push(JSON.parse(bodyText));
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: { id: "msg_prompt_edge", type: "user" } }));
          if (scenario === "wait_aborted_on_sse") {
            setTimeout(() => {
              emitSse({
                id: "e_text",
                created: 1,
                type: "session.text.delta",
                data: { sessionID: "ses_edge", assistantMessageID: "msg_asst_edge", ordinal: 0, delta: "Fast" },
              });
              emitSse({ id: "e_done", created: 2, type: "session.execution.succeeded", data: { sessionID: "ses_edge" } });
            }, 10);
          } else if (scenario === "string_form_and_interrupt") {
            formPending = true;
            setTimeout(() => {
              emitSse({
                id: "e_form",
                created: 1,
                type: "form.created",
                data: { form: stringForm },
              });
            }, 10);
          }
          return;
        }
        if (url === "/api/session/ses_edge/form/frm_str_1/reply" && req.method === "POST") {
          formAttempt += 1;
          formBodies.push(JSON.parse(bodyText));
          if (formAttempt === 1) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ message: "bad input" }));
            return;
          }
          formPending = false;
          res.writeHead(204).end();
          return;
        }
        if (url === "/api/session/ses_edge/interrupt" && req.method === "POST") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ interrupted: true }));
          setTimeout(() => {
            emitSse({ id: "e_int", created: 2, type: "session.execution.interrupted", data: { sessionID: "ses_edge", reason: "user" } });
          }, 10);
          return;
        }
        if (url === "/api/experimental/session/ses_edge/wait") {
          if (scenario === "wait_idle_failed") {
            res.writeHead(204).end();
          } else {
            res.on("close", () => { waitClosed = true; });
          }
          return;
        }
        if (url.startsWith("/api/session/ses_edge/message")) {
          res.writeHead(200, { "content-type": "application/json" });
          if (scenario === "wait_idle_failed") {
            res.end(JSON.stringify({
              data: [
                { id: "m_idle", type: "idle", outcome: "failed", error: { type: "provider.error", message: "Compaction failed" } },
                { id: "msg_prompt_edge", type: "user", text: "hi" },
              ],
            }));
            return;
          }
          if (scenario === "wait_aborted_on_sse") {
            res.end(JSON.stringify({
              data: [
                {
                  id: "msg_asst_edge",
                  type: "assistant",
                  agent: "build",
                  model: { id: "claude-sonnet-4-5", providerID: "anthropic" },
                  time: { created: 10 },
                  finish: "stop",
                  content: [{ type: "text", text: "Fast" }],
                },
                { id: "msg_prompt_edge", type: "user", text: "hi" },
              ],
            }));
            return;
          }
          res.end(JSON.stringify({ data: [] }));
          return;
        }
        res.writeHead(404).end();
      },
    });

    const bin = createFakeV2Script(baseUrl);
    const cwd = makeTempDir("oc-edge-");

    // 1. /wait 204 fallback without SSE terminal must report idle.outcome=failed rather than completed.
    const s1 = await createOpenCodeSession({ cwd, config: { command: bin } });
    const h1 = await s1.send("hi");
    const r1 = await h1.result;
    expect(r1.status).toBe("failed");
    expect(r1.errorMessage).toContain("Compaction failed");
    await s1.close();

    // 2. When SSE finishes first, the losing /wait request is aborted cleanly right away.
    scenario = "wait_aborted_on_sse";
    waitClosed = false;
    const s2 = await createOpenCodeSession({ cwd, config: { command: bin } });
    const r2 = await (await s2.send("hi")).result;
    expect(r2.status).toBe("completed");
    expect(r2.summary).toBe("Fast");
    await new Promise((r) => setTimeout(r, 30));
    expect(waitClosed).toBe(true);
    await s2.close();

    // 3. Resumed session sets model (its effort as the variant) & agent; fixed-choice string form exposes options + maps label->value; 400 clears reply cache; mid-turn interrupt aborts.
    scenario = "string_form_and_interrupt";
    const s3 = await createOpenCodeSession({
      cwd,
      sessionParams: { sessionId: "ses_edge", cwd },
      config: { command: bin, model: "anthropic/claude-sonnet-4-5", effort: "high", modeId: "plan" },
      onUserInputRequest: async (req) => {
        const qs = req.input["questions"] as Array<{ options: Array<{ label: string }> }>;
        const chosen = seenFormRequests.length === 0 ? "typo" : "Production";
        seenFormRequests.push({ options: qs[0]?.options, answer: chosen });
        return { allow: true, updatedInput: { answers: { "Choose environment": chosen } } };
      },
    });
    expect(modelUpdates).toEqual([{ model: { providerID: "anthropic", id: "claude-sonnet-4-5", variant: "high" } }]);
    expect(agentUpdates).toEqual([{ agent: "plan" }]);

    const h3 = await s3.send("go");
    const deadline = Date.now() + 2500;
    while (formBodies.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(seenFormRequests).toHaveLength(2);
    expect(seenFormRequests[0]?.options).toEqual([{ label: "Production", description: "" }]);
    expect(formBodies).toEqual([{ answer: { env: "typo" } }, { answer: { env: "prod" } }]);
    await s3.interrupt();
    const r3 = await h3.result;
    expect(r3.status).toBe("aborted");
    await s3.close();
  });
});

describe("OpenCode v2 effort without a model", () => {
  // OpenCode 2 carries the variant only on the model reference, so an effort
  // with no model must go on the session's own model, else the default.
  async function fakeServer() {
    const created: unknown[] = [];
    const modelUpdates: unknown[] = [];
    let defaultModel: Record<string, unknown> | null = { id: "claude-sonnet-5-5", modelID: "claude-sonnet-5-5", providerID: "anthropic", type: "chat" };
    const { baseUrl } = await startFakeOpenCodeV2Server({
      handle: (req, res, bodyText) => {
        const url = req.url ?? "/";
        const json = (body: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
        if (url === "/api/model/default") return json({ location: { directory: "/x" }, data: defaultModel });
        if (url === "/api/session" && req.method === "POST") { created.push(JSON.parse(bodyText)); return json({ data: { id: "ses_new" } }); }
        if (url === "/api/session/ses_old" && req.method === "GET") return json({ data: { id: "ses_old", model: { id: "claude-opus-5-5", providerID: "anthropic", variant: "high" } } });
        if (url === "/api/session/ses_gone" && req.method === "GET") { res.writeHead(404).end(); return; }
        if (url === "/api/session/ses_old/model" && req.method === "POST") { modelUpdates.push(JSON.parse(bodyText)); res.writeHead(204).end(); return; }
        if (/^\/api\/session\/ses_\w+\/(permission|form)$/.test(url)) return json({ data: [] });
        res.writeHead(404).end();
      },
    });
    return { baseUrl, created, modelUpdates, clearDefault: () => { defaultModel = null; } };
  }

  it("puts a new session's effort on the default model", async () => {
    const fake = await fakeServer();
    const session = await createOpenCodeSession({ cwd: makeTempDir("oc-effort-"), config: { command: createFakeV2Script(fake.baseUrl), effort: "max" } });
    expect(fake.created).toEqual([{ model: { providerID: "anthropic", id: "claude-sonnet-5-5", variant: "max" } }]);
    await session.close();
  });

  it("puts a resumed session's effort on that session's own model", async () => {
    const fake = await fakeServer();
    const cwd = makeTempDir("oc-effort-");
    const session = await createOpenCodeSession({
      cwd,
      sessionParams: { sessionId: "ses_old", cwd },
      config: { command: createFakeV2Script(fake.baseUrl), effort: "low" },
    });
    expect(fake.modelUpdates).toEqual([{ model: { providerID: "anthropic", id: "claude-opus-5-5", variant: "low" } }]);
    await session.close();
  });

  it("leaves the model alone when no effort or variant is asked for", async () => {
    const fake = await fakeServer();
    const session = await createOpenCodeSession({ cwd: makeTempDir("oc-effort-"), config: { command: createFakeV2Script(fake.baseUrl) } });
    expect(fake.created).toEqual([{}]);
    await session.close();
  });

  it("refuses an effort it has no model for, instead of dropping it", async () => {
    const fake = await fakeServer();
    fake.clearDefault();
    await expect(createOpenCodeSession({ cwd: makeTempDir("oc-effort-"), config: { command: createFakeV2Script(fake.baseUrl), effort: "max" } }))
      .rejects.toThrow(/no model to apply the effort/);
    expect(fake.created).toEqual([]);
  });

  it("runs a one-off on the default model, or the resumed session's, with the effort", async () => {
    const fake = await fakeServer();
    const dir = makeTempDir("oc-effort-exec-");
    const argsCapture = path.join(dir, "args.json");
    const bin = writeExecutable(path.join(dir, "opencode"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.3.0"); process.exit(0); }
if (args[0] === "serve") {
  console.log("opencode server listening on ${fake.baseUrl}");
  setInterval(() => {}, 10000);
  process.on("SIGTERM", () => process.exit(0));
} else {
  fs.writeFileSync(${JSON.stringify(argsCapture)}, JSON.stringify(args));
  console.log(JSON.stringify({ type: "text", sessionID: "ses_run", part: { text: "OK" } }));
}
`);
    const args = () => JSON.parse(fs.readFileSync(argsCapture, "utf8")) as string[];

    const fresh = await executeOpenCodeProvider({ prompt: "hi", cwd: dir, config: { command: bin, effort: "max" } });
    expect(fresh).toMatchObject({ status: "completed", model: "anthropic/claude-sonnet-5-5" });
    expect(args()).toEqual(expect.arrayContaining(["--model", "anthropic/claude-sonnet-5-5#max"]));

    await executeOpenCodeProvider({ prompt: "hi", cwd: dir, sessionParams: { sessionId: "ses_old", cwd: dir }, config: { command: bin, effort: "low" } });
    expect(args()).toEqual(expect.arrayContaining(["--session", "ses_old", "--model", "anthropic/claude-opus-5-5#low"]));

    // A session OpenCode no longer has falls back to the default model.
    await executeOpenCodeProvider({ prompt: "hi", cwd: dir, sessionParams: { sessionId: "ses_gone", cwd: dir }, config: { command: bin, effort: "low" } });
    expect(args()).toEqual(expect.arrayContaining(["--model", "anthropic/claude-sonnet-5-5#low"]));

    // Without an effort, the run keeps OpenCode's own choice of model.
    await executeOpenCodeProvider({ prompt: "hi", cwd: dir, config: { command: bin } });
    expect(args()).not.toContain("--model");
  });
});

describe("OpenCode v2 OAuth error & expiry coverage", () => {
  it("handles code OAuth submission, automatic failure status, and expired flows", async () => {
    const completedCodes: unknown[] = [];
    let autoStatus: "failed" | "expired" = "failed";

    const { baseUrl } = await startFakeOpenCodeV2Server({
      handle: (req, res, bodyText) => {
        const url = req.url ?? "/";
        if (url === "/api/provider/anthropic") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: { id: "anthropic", integrationID: "anthropic" } }));
          return;
        }
        if (url === "/api/integration/anthropic") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            data: {
              id: "anthropic",
              name: "Anthropic",
              methods: [
                { id: "code_oauth", type: "oauth", label: "Code OAuth" },
                { id: "auto_oauth", type: "oauth", label: "Auto OAuth" },
              ],
              connections: [],
            },
          }));
          return;
        }
        if (url === "/api/integration") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            data: [{
              id: "anthropic",
              name: "Anthropic",
              methods: [
                { id: "code_oauth", type: "oauth", label: "Code OAuth" },
                { id: "auto_oauth", type: "oauth", label: "Auto OAuth" },
              ],
              connections: [],
            }],
          }));
          return;
        }
        if (url === "/api/integration/anthropic/connect/oauth" && req.method === "POST") {
          const parsed = JSON.parse(bodyText) as { methodID: string };
          const isCode = parsed.methodID === "code_oauth";
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            data: {
              attemptID: isCode ? "att_code" : "att_auto",
              url: "https://auth.example/start",
              mode: isCode ? "code" : "auto",
            },
          }));
          return;
        }
        if (url === "/api/integration/anthropic/connect/oauth/att_code/complete" && req.method === "POST") {
          completedCodes.push(JSON.parse(bodyText));
          res.writeHead(204).end();
          return;
        }
        if (url === "/api/integration/anthropic/connect/oauth/att_auto" && req.method === "GET") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: { status: autoStatus, message: `oauth ${autoStatus}` } }));
          return;
        }
        res.writeHead(404).end();
      },
    });

    const bin = createFakeV2Script(baseUrl);
    const cwd = makeTempDir("oc-oauth-");
    const ctx = { cwd, config: { command: bin } };

    const codeFlow = await openCodeUpstreamProviders.beginOAuth("anthropic", "code_oauth", undefined, ctx);
    expect(codeFlow.completion).toBe("code");
    await openCodeUpstreamProviders.completeOAuth(codeFlow.id, "auth_code_999", ctx);
    expect(completedCodes).toEqual([{ code: "auth_code_999" }]);

    const autoFlow = await openCodeUpstreamProviders.beginOAuth("anthropic", "auto_oauth", undefined, ctx);
    await expect(openCodeUpstreamProviders.completeOAuth(autoFlow.id, undefined, ctx)).rejects.toThrow("oauth failed");

    await expect(openCodeUpstreamProviders.completeOAuth("ocf_missing_or_expired", undefined, ctx)).rejects.toThrow(/expired/i);
  });

  it("waits for cold v2 plugin registration, merges unconnected integrations into list(), supports select string fields, and submits key form inputs", async () => {
    let integrationsFetches = 0;
    const oauthPosts: unknown[] = [];
    const keyPosts: unknown[] = [];

    const { baseUrl } = await startFakeOpenCodeV2Server({
      handle: (req, res, bodyText) => {
        const url = req.url ?? "/";
        if (url === "/api/provider") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            data: [{ id: "opencode", integrationID: "opencode", name: "OpenCode Zen", activation: "enabled" }],
          }));
          return;
        }
        if (url === "/api/credential") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [] }));
          return;
        }
        if (url === "/api/integration") {
          integrationsFetches += 1;
          res.writeHead(200, { "content-type": "application/json" });
          if (integrationsFetches === 1) {
            res.end(JSON.stringify({ data: [] }));
            return;
          }
          if (integrationsFetches === 2) {
            // Transient first pass before auth plugin registration completes.
            res.end(JSON.stringify({
              data: [
                {
                  id: "github-copilot",
                  name: "GitHub Copilot",
                  methods: [
                    { type: "key", label: "API key" },
                    { type: "env", names: ["GITHUB_TOKEN"] },
                  ],
                  connections: [],
                },
              ],
            }));
            return;
          }
          res.end(JSON.stringify({
            data: [
              {
                id: "opencode",
                name: "OpenCode Zen",
                methods: [{ type: "key", label: "API key" }],
                connections: [{ type: "credential", id: "cred_zen", label: "Default", method: "key" }],
              },
              {
                id: "github-copilot",
                name: "GitHub Copilot",
                methods: [
                  {
                    id: "device",
                    type: "oauth",
                    label: "Login with GitHub Copilot",
                    form: [
                      {
                        key: "deploymentType",
                        title: "Select GitHub deployment type",
                        type: "string",
                        options: [
                          { value: "github.com", label: "GitHub.com" },
                          { value: "enterprise", label: "GitHub Enterprise" },
                        ],
                      },
                    ],
                  },
                ],
                connections: [],
              },
              {
                id: "azure",
                name: "Azure OpenAI",
                methods: [
                  {
                    id: "key",
                    type: "key",
                    label: "API key",
                    form: [{ key: "resourceName", title: "Resource name", type: "string" }],
                  },
                ],
                connections: [],
              },
            ],
          }));
          return;
        }
        if (url === "/api/integration/github-copilot") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            data: {
              id: "github-copilot",
              name: "GitHub Copilot",
              methods: [
                {
                  id: "device",
                  type: "oauth",
                  label: "Login with GitHub Copilot",
                  form: [
                    {
                      key: "deploymentType",
                      title: "Select GitHub deployment type",
                      type: "string",
                      options: [
                        { value: "github.com", label: "GitHub.com" },
                        { value: "enterprise", label: "GitHub Enterprise" },
                      ],
                    },
                  ],
                },
              ],
              connections: [],
            },
          }));
          return;
        }
        if (url === "/api/integration/azure") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            data: {
              id: "azure",
              name: "Azure OpenAI",
              methods: [
                {
                  id: "key",
                  type: "key",
                  label: "API key",
                  form: [{ key: "resourceName", title: "Resource name", type: "string" }],
                },
              ],
              connections: [],
            },
          }));
          return;
        }
        if (url === "/api/integration/github-copilot/connect/oauth" && req.method === "POST") {
          oauthPosts.push(JSON.parse(bodyText));
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            data: {
              attemptID: "att_gh",
              url: "https://github.com/login/device",
              instructions: "Code: ABCD-1234",
              mode: "auto",
            },
          }));
          return;
        }
        if (url === "/api/integration/github-copilot/connect/oauth/att_gh" && req.method === "GET") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: { status: "complete" } }));
          return;
        }
        if (url === "/api/integration/azure/connect/key" && req.method === "POST") {
          keyPosts.push(JSON.parse(bodyText));
          res.writeHead(204).end();
          return;
        }
        res.writeHead(404).end();
      },
    });

    const bin = createFakeV2Script(baseUrl);
    const cwd = makeTempDir("oc-cold-");
    const ctx = { cwd, config: { command: bin } };
    let activeFlowId: string | null = null;
    cleanups.push(async () => {
      if (activeFlowId) {
        const id = activeFlowId;
        activeFlowId = null;
        await openCodeUpstreamProviders.completeOAuth(id, undefined, ctx).catch(() => {});
      }
    });

    // Calling beginOAuth directly on a cold server must wait past empty & transient plugin states.
    const flow = await openCodeUpstreamProviders.beginOAuth(
      "github-copilot",
      "device",
      { deploymentType: "GitHub Enterprise" },
      ctx,
    );
    activeFlowId = flow.id;
    expect(flow.url).toBe("https://github.com/login/device");
    expect(oauthPosts).toEqual([{ methodID: "device", answer: { deploymentType: "enterprise" } }]);
    await openCodeUpstreamProviders.completeOAuth(flow.id, undefined, ctx);
    activeFlowId = null;

    const list = await openCodeUpstreamProviders.list(ctx);
    expect(list.map((p) => p.id)).toEqual(["opencode", "github-copilot", "azure"]);
    expect(list.find((p) => p.id === "opencode")?.connected).toBe(true);
    expect(list.find((p) => p.id === "github-copilot")?.connected).toBe(false);

    const ghMethods = await openCodeUpstreamProviders.authMethods("github-copilot", ctx);
    expect(ghMethods).toHaveLength(1);
    expect(ghMethods[0]).toMatchObject({
      name: "Login with GitHub Copilot",
      type: "oauth",
      prompts: [
        {
          id: "deploymentType",
          label: "Select GitHub deployment type",
          type: "select",
          options: [
            { value: "github.com", label: "GitHub.com" },
            { value: "enterprise", label: "GitHub Enterprise" },
          ],
        },
      ],
    });
    expect(list.find((p) => p.id === "github-copilot")?.authMethodIds).toEqual([ghMethods[0]!.id]);

    const azureMethods = await openCodeUpstreamProviders.authMethods("azure", ctx);
    expect(azureMethods[0]?.prompts).toEqual([{ id: "resourceName", label: "Resource name", type: "text" }]);
    expect(list.find((p) => p.id === "azure")?.authMethodIds).toEqual([azureMethods[0]!.id]);

    await openCodeUpstreamProviders.setApiKey("azure", "az-secret", ctx, { resourceName: "my-azure-res" });
    expect(keyPosts).toEqual([{ key: "az-secret", answer: { resourceName: "my-azure-res" } }]);
  });

  it("keeps polling past an unchanged intermediate key-only catalog when OAuth registration finishes at 350 ms", async () => {
    const startedAt = Date.now();
    const oauthPosts: unknown[] = [];

    const currentIntegration = () => {
      const oauthReady = Date.now() - startedAt >= 350;
      return {
        id: "github-copilot",
        name: "GitHub Copilot",
        methods: oauthReady
          ? [{ id: "device", type: "oauth", label: "Login with GitHub Copilot" }]
          : [
              { type: "key", label: "API Key" },
              { type: "env", names: ["GITHUB_TOKEN"] },
            ],
        connections: [],
      };
    };

    const { baseUrl } = await startFakeOpenCodeV2Server({
      handle: (req, res, bodyText) => {
        const url = req.url ?? "/";
        if (url === "/api/integration") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [currentIntegration()] }));
          return;
        }
        if (url === "/api/integration/github-copilot") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: currentIntegration() }));
          return;
        }
        if (url === "/api/integration/github-copilot/connect/oauth" && req.method === "POST") {
          oauthPosts.push(JSON.parse(bodyText));
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            data: {
              attemptID: "att_delayed",
              url: "https://github.com/login/device",
              instructions: "Delayed registration ok",
              mode: "auto",
            },
          }));
          return;
        }
        if (url === "/api/integration/github-copilot/connect/oauth/att_delayed" && req.method === "GET") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: { status: "complete" } }));
          return;
        }
        res.writeHead(404).end();
      },
    });

    const bin = createFakeV2Script(baseUrl);
    const cwd = makeTempDir("oc-delayed-oauth-");
    const ctx = { cwd, config: { command: bin } };
    let activeFlowId: string | null = null;
    cleanups.push(async () => {
      if (activeFlowId) {
        const id = activeFlowId;
        activeFlowId = null;
        await openCodeUpstreamProviders.completeOAuth(id, undefined, ctx).catch(() => {});
      }
    });

    const flow = await openCodeUpstreamProviders.beginOAuth("github-copilot", "device", undefined, ctx);
    activeFlowId = flow.id;
    expect(flow.url).toBe("https://github.com/login/device");
    expect(flow.instructions).toBe("Delayed registration ok");
    expect(oauthPosts).toEqual([{ methodID: "device" }]);
    await openCodeUpstreamProviders.completeOAuth(flow.id, undefined, ctx);
    activeFlowId = null;
  });
});

describe("OpenCode v2 parse & execute", () => {
  it("extracts nested StructuredError messages from v2 run JSON lines", () => {
    const jsonl = JSON.stringify({
      type: "error",
      timestamp: 123,
      sessionID: "ses_err",
      error: { type: "provider.no-route", message: "No route for provider" },
    });
    const parsed = parseOpenCodeJsonl(jsonl);
    expect(parsed.isError).toBe(true);
    expect(parsed.errorMessage).toBe("No route for provider");
    expect(parsed.sessionId).toBe("ses_err");
    expect(parseOpenCodeStreamLine(jsonl)?.type).toBe("unknown");
  });

  it("invokes opencode v2 run with --standalone, #variant, and --auto", async () => {
    const dir = makeTempDir("oc-v2-exec-");
    const argsCapture = path.join(dir, "args.json");
    const bin = writeExecutable(
      path.join(dir, "opencode"),
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("2.3.0");
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(argsCapture)}, JSON.stringify(args));
console.log(JSON.stringify({ type: "text", sessionID: "ses_exec_v2", part: { text: "OK" } }));
console.log(JSON.stringify({ type: "step_finish", sessionID: "ses_exec_v2", part: { cost: 0.001, tokens: { input: 5, output: 3, reasoning: 0, cache: { read: 0 } } } }));
`,
    );

    const result = await executeOpenCodeProvider({
      prompt: "hello",
      cwd: dir,
      model: "anthropic/claude-sonnet-4-5",
      config: {
        command: bin,
        modelVariant: "high",
        modeId: "plan",
      },
    });

    expect(result.status).toBe("completed");
    expect(result.summary).toBe("OK");
    const args = JSON.parse(fs.readFileSync(argsCapture, "utf8")) as string[];
    expect(args).toContain("--standalone");
    expect(args).toContain("--auto");
    expect(args).not.toContain("--variant");
    expect(args).toContain("anthropic/claude-sonnet-4-5#high");
    expect(args).toContain("--agent");
    expect(args).toContain("plan");

    await executeOpenCodeProvider({
      prompt: "hello",
      cwd: dir,
      model: "anthropic/claude-sonnet-4-5",
      config: { command: bin, effort: "max" },
    });
    expect(JSON.parse(fs.readFileSync(argsCapture, "utf8"))).toContain("anthropic/claude-sonnet-4-5#max");
  });

  it("parses real v2 tool_use JSON lines with part.tool, state.input, and state.output", () => {
    const line = JSON.stringify({
      type: "tool_use",
      timestamp: 1000,
      sessionID: "ses_tool",
      part: {
        id: "prt_1",
        callID: "call_1",
        tool: "bash",
        state: {
          status: "completed",
          input: { command: "echo ok" },
          output: "ok\n",
        },
      },
    });
    expect(parseOpenCodeStreamLine(line)).toMatchObject({
      type: "tool_result",
      toolCallId: "prt_1",
      toolName: "bash",
      content: "ok\n",
      isError: false,
      exitCode: null,
      sessionId: "ses_tool",
    });

    const runningLine = JSON.stringify({
      type: "tool_use",
      timestamp: 1001,
      sessionID: "ses_tool",
      part: {
        callID: "call_2",
        tool: "read",
        state: {
          status: "running",
          input: { filePath: "README.md" },
        },
      },
    });
    expect(parseOpenCodeStreamLine(runningLine)).toMatchObject({
      type: "tool_call",
      toolCallId: "call_2",
      name: "read",
      input: { filePath: "README.md" },
      sessionId: "ses_tool",
    });
  });

  it("catches synchronous and async onUserInputRequest errors in v2 form/question reconciliation without unhandledRejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    cleanups.push(() => {
      process.off("unhandledRejection", onUnhandled);
    });

    let formSeen = false;
    let callbackCalls = 0;
    const { baseUrl } = await startFakeOpenCodeV2Server({
      handle: (req, res, _bodyText, emitSse) => {
        const url = req.url ?? "/";
        if (url === "/api/session" && req.method === "POST") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: { id: "ses_cb_err" } }));
          return;
        }
        if (url === "/api/session/ses_cb_err/permission") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [] }));
          return;
        }
        if (url === "/api/session/ses_cb_err/form") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            data: formSeen
              ? []
              : [
                  {
                    id: "frm_throw",
                    sessionID: "ses_cb_err",
                    title: "Throw check",
                    fields: [{ key: "x", title: "X", type: "string" }],
                  },
                ],
          }));
          formSeen = true;
          return;
        }
        if (url === "/api/session/ses_cb_err/prompt" && req.method === "POST") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: { id: "msg_throw", type: "user" } }));
          setTimeout(() => {
            emitSse({
              id: "e_text",
              created: 1,
              type: "session.text.delta",
              data: { sessionID: "ses_cb_err", assistantMessageID: "msg_a", ordinal: 0, delta: "Recovered" },
            });
            emitSse({ id: "e_done", created: 2, type: "session.execution.succeeded", data: { sessionID: "ses_cb_err" } });
          }, 80);
          return;
        }
        if (url.startsWith("/api/session/ses_cb_err/message")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            data: [
              {
                id: "msg_a",
                type: "assistant",
                agent: "build",
                model: { id: "claude-sonnet-4-5", providerID: "anthropic" },
                time: { created: Date.now() },
                finish: "stop",
                cost: 0,
                tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
                content: [{ type: "text", text: "Recovered" }],
              },
            ],
          }));
          return;
        }
        res.writeHead(404).end();
      },
    });

    const bin = createFakeV2Script(baseUrl);
    const cwd = makeTempDir("oc-cb-throw-");
    const session = await createOpenCodeSession({
      cwd,
      config: { command: bin },
      onUserInputRequest: () => {
        callbackCalls += 1;
        throw new Error("boom in host callback");
      },
    });
    const handle = await session.send("Hi");
    const result = await handle.result;
    await session.close();

    expect(callbackCalls).toBeGreaterThanOrEqual(1);
    expect(result.status).toBe("completed");
    expect(result.summary).toBe("Recovered");
    expect(unhandled).toEqual([]);
  });
});
