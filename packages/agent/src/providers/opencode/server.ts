import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { killProcessTree } from "../../utils/process.js";
import { OpenCodeClient } from "./client.js";

export interface OpenCodeServerHandle {
  client: OpenCodeClient;
  /** Pass in the CLI environment when attaching to this private server. */
  password: string;
  apiVersion: 1 | 2;
  serverVersion: string | null;
  generation: number;
  release: () => void;
  retire: (options?: { force?: boolean }) => Promise<void>;
  retireAuthStore: (options?: { force?: boolean }) => Promise<void>;
  isCurrent: () => boolean;
}

interface PooledServer {
  key: string;
  generation: number;
  client: OpenCodeClient;
  password: string;
  apiVersion: 1 | 2;
  serverVersion: string | null;
  proc: ChildProcess;
  refCount: number;
  retired: boolean;
}

const pool = new Map<string, Promise<PooledServer>>();
const generations = new Map<string, number>();
const runtimeAuthStores = new Map<string, string>();

export function openCodeAuthStoreKey(env: Record<string, string>): string {
  const home = env["HOME"] || os.homedir();
  const dataHome = env["XDG_DATA_HOME"] || path.join(home, ".local", "share");
  return path.resolve(dataHome, "opencode", "auth.json");
}

export function openCodeRuntimeKey(
  binary: string,
  cwd: string,
  prefixArgs: string[],
  env: Record<string, string>,
): string {
  const h = createHash("sha256");
  h.update(JSON.stringify(prefixArgs));
  h.update("\0");
  for (const key of Object.keys(env).sort()) h.update(`${key}=${env[key]}\n`);
  return `${binary}\0${cwd}\0${h.digest("hex")}`;
}

function kill(entry: PooledServer): void {
  if (entry.proc.exitCode !== null || entry.proc.signalCode !== null) return;
  try {
    if (entry.proc.pid != null) killProcessTree(entry.proc.pid, "SIGTERM");
    else entry.proc.kill("SIGTERM");
    const force = setTimeout(() => {
      if (entry.proc.pid != null) killProcessTree(entry.proc.pid, "SIGKILL");
      else if (entry.proc.exitCode === null) entry.proc.kill("SIGKILL");
    }, 1_000);
    force.unref();
    let openOutputStreams = Number(Boolean(entry.proc.stdout)) + Number(Boolean(entry.proc.stderr));
    const outputClosed = (): void => {
      openOutputStreams -= 1;
      if (openOutputStreams <= 0) clearTimeout(force);
    };
    entry.proc.stdout?.once("close", outputClosed);
    entry.proc.stderr?.once("close", outputClosed);
  } catch {
    // Best effort process cleanup.
  }
}

function isJsonResponse(response: Response): boolean {
  return (response.headers.get("content-type") ?? "").toLowerCase().includes("application/json");
}

async function waitForHealth(
  client: OpenCodeClient,
  timeoutMs: number,
): Promise<{ apiVersion: 1 | 2; serverVersion: string | null }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const infoResponse = await client.request("/api/info", {
        headers: { accept: "application/json" },
      });
      if (infoResponse.ok && isJsonResponse(infoResponse)) {
        const info = (await infoResponse.json().catch(() => null)) as Record<string, unknown> | null;
        if (info && typeof info === "object" && !Array.isArray(info)) {
          return {
            apiVersion: 2,
            serverVersion: typeof info["version"] === "string" ? info["version"] : null,
          };
        }
      }
    } catch {
      // Server is still starting.
    }
    try {
      const response = await client.request("/global/health", {
        headers: { accept: "application/json" },
      });
      if (response.ok && isJsonResponse(response)) {
        return { apiVersion: 1, serverVersion: null };
      }
    } catch {
      // Server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error("opencode serve failed authenticated health check within 10s");
}

/** Native versions can interpret --port 0 as their fixed default. Choose an
 * explicit free loopback port so separate Home processes never attach to each other. */
async function availableServerPort(): Promise<number> {
  const socket = createServer();
  return new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.listen(0, "127.0.0.1", () => {
      const address = socket.address();
      socket.close((error) => {
        if (error) reject(error);
        else if (!address || typeof address === "string") reject(new Error("No loopback port was assigned"));
        else resolve(address.port);
      });
    });
  });
}

async function startServer(
  key: string,
  generation: number,
  binary: string,
  prefixArgs: string[],
  env: Record<string, string>,
  cwd: string,
): Promise<PooledServer> {
  const port = await availableServerPort();
  const password = randomBytes(32).toString("base64url");
  const proc = spawn(
    binary,
    [...prefixArgs, "serve", "--port", String(port), "--hostname", "127.0.0.1"],
    {
      cwd,
      env: { ...env, OPENCODE_SERVER_PASSWORD: password },
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    },
  );
  return connectServer(key, generation, proc, password, /listening on (http:\/\/\S+)/i);
}

async function startIsolatedServer(
  key: string,
  generation: number,
  binary: string,
  prefixArgs: string[],
  env: Record<string, string>,
  cwd: string,
): Promise<PooledServer> {
  const password = randomBytes(32).toString("base64url");
  // V2's stdio lease keeps the server password out of its tool environments.
  const proc = spawn(binary, [...prefixArgs, "serve", "--stdio", "--port", "0", "--hostname", "127.0.0.1"], {
    cwd,
    env: { ...env, OPENCODE_PASSWORD: password },
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  return connectServer(key, generation, proc, password, /(?:^|\n)\{"url":"(http:\/\/127\.0\.0\.1:\d+)"\}\r?\n/);
}

async function connectServer(
  key: string,
  generation: number,
  proc: ChildProcess,
  password: string,
  ready: RegExp,
): Promise<PooledServer> {
  try {
    const url = await new Promise<string>((resolve, reject) => {
      let output = "";
      const onData = (chunk: string): void => {
        output += chunk;
        const match = output.match(ready);
        if (match) {
          cleanup();
          resolve(match[1]!.trim());
        }
      };
      const onExit = (code: number | null): void => {
        cleanup();
        reject(new Error(`opencode serve exited (code=${code}) before reporting a listen URL`));
      };
      const onError = (error: Error): void => {
        cleanup();
        reject(error);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("opencode serve did not report a listen URL within 20s"));
      }, 20_000);
      const cleanup = (): void => {
        clearTimeout(timer);
        proc.stdout?.off("data", onData);
        proc.stderr?.off("data", onData);
        proc.off("exit", onExit);
        proc.off("error", onError);
      };
      proc.stdout?.setEncoding("utf-8");
      proc.stderr?.setEncoding("utf-8");
      proc.stdout?.on("data", onData);
      proc.stderr?.on("data", onData);
      proc.on("exit", onExit);
      proc.on("error", onError);
    });

    const client = new OpenCodeClient(url, password);
    const { apiVersion, serverVersion } = await waitForHealth(client, 10_000);
    return { key, generation, client, password, apiVersion, serverVersion, proc, refCount: 0, retired: false };
  } catch (error) {
    try {
      proc.kill();
    } catch {
      // Best effort process cleanup.
    }
    throw error;
  }
}

async function retireRuntimeKey(
  key: string,
  options: { force?: boolean } = {},
): Promise<number> {
  const nextGeneration = (generations.get(key) ?? 0) + 1;
  generations.set(key, nextGeneration);
  const pending = pool.get(key);
  pool.delete(key);
  runtimeAuthStores.delete(key);
  if (pending) {
    try {
      const entry = await pending;
      entry.retired = true;
      if (options.force || entry.refCount === 0) kill(entry);
    } catch {
      // Startup failure has already cleaned up its process.
    }
  }
  return nextGeneration;
}

export async function retireOpenCodeAuthStore(
  env: Record<string, string>,
  options: { force?: boolean } = {},
): Promise<void> {
  const authStore = openCodeAuthStoreKey(env);
  const keys = [...runtimeAuthStores]
    .filter(([, candidate]) => candidate === authStore)
    .map(([key]) => key);
  await Promise.all(keys.map((key) => retireRuntimeKey(key, options)));
}

export async function acquireOpenCodeServer(
  binary: string,
  prefixArgs: string[],
  env: Record<string, string>,
  cwd: string,
  mcpIsolationKey?: string,
): Promise<OpenCodeServerHandle> {
  const runtimeKey = openCodeRuntimeKey(binary, cwd, prefixArgs, env);
  const key = mcpIsolationKey === undefined ? runtimeKey : `${runtimeKey}\0${mcpIsolationKey}`;
  const authStore = openCodeAuthStoreKey(env);
  const generation = generations.get(key) ?? 0;
  let pending = pool.get(key);
  if (!pending) {
    const start = mcpIsolationKey === undefined ? startServer : startIsolatedServer;
    pending = start(key, generation, binary, prefixArgs, env, cwd).catch((error) => {
      if (pool.get(key) === pending) {
        pool.delete(key);
        runtimeAuthStores.delete(key);
      }
      throw error;
    });
    pool.set(key, pending);
    runtimeAuthStores.set(key, authStore);
  }
  const entry = await pending;
  entry.refCount += 1;

  let released = false;
  return {
    client: entry.client,
    password: entry.password,
    apiVersion: entry.apiVersion,
    serverVersion: entry.serverVersion,
    generation: entry.generation,
    isCurrent: () => !entry.retired && (generations.get(key) ?? 0) === entry.generation,
    retire: (options) => retireRuntimeKey(key, options).then(() => undefined),
    retireAuthStore: (options) => retireOpenCodeAuthStore(env, options),
    release: () => {
      if (released) return;
      released = true;
      entry.refCount -= 1;
      if (entry.refCount <= 0) {
        if (pool.get(key) === pending) {
          pool.delete(key);
          runtimeAuthStores.delete(key);
        }
        kill(entry);
      }
    },
  };
}
