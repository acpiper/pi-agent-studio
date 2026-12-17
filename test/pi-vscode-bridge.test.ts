import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error plain JS bridge extension without type declarations
import bridgeExtension from "../bridge/pi-vscode-bridge.js";

const dirs: string[] = [];
const servers: Server[] = [];

// Short /tmp path keeps the unix socket path under the macOS 104-char limit.
const makeDir = () => {
  const dir = mkdtempSync("/tmp/pi-bridge-");
  dirs.push(dir);
  return dir;
};

async function listenOnSocket(socketPath: string, seenTokens: string[]): Promise<void> {
  const server = createServer((req, res) => {
    seenTokens.push(String(req.headers["x-pi-vscode-authorization"]));
    req.resume();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ result: { ok: true } }));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
}

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) await new Promise((r) => server.close(r));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function loadDiagnosticsTool() {
  const tools: Record<string, { execute: (id: string, params: object) => Promise<unknown> }> = {};
  bridgeExtension({
    on: () => {},
    registerCommand: () => {},
    registerTool: (definition: { name: string; execute: never }) => {
      tools[definition.name] = definition;
    },
  });
  return tools.vscode_get_diagnostics!;
}

describe("pi-vscode-bridge callBridge", () => {
  it("follows the endpoint file when the bridge restarts, ignoring the frozen env vars", async () => {
    const dir = makeDir();
    const oldTokens: string[] = [];
    const newTokens: string[] = [];
    await listenOnSocket(join(dir, "old.sock"), oldTokens);
    await listenOnSocket(join(dir, "new.sock"), newTokens);
    const file = join(dir, "bridge-endpoint.json");
    vi.stubEnv("PI_VSCODE_BRIDGE_SOCKET", join(dir, "old.sock"));
    vi.stubEnv("PI_VSCODE_BRIDGE_TOKEN", "env-token");
    vi.stubEnv("PI_VSCODE_BRIDGE_FILE", file);
    const tool = loadDiagnosticsTool();

    writeFileSync(file, JSON.stringify({ socketPath: join(dir, "old.sock"), token: "file-1" }));
    await tool.execute("a", {});
    writeFileSync(file, JSON.stringify({ socketPath: join(dir, "new.sock"), token: "file-2" }));
    await tool.execute("b", {});

    expect(oldTokens).toEqual(["file-1"]);
    expect(newTokens).toEqual(["file-2"]);
  });

  it("uses the frozen env vars when no endpoint file is configured", async () => {
    const dir = makeDir();
    const tokens: string[] = [];
    await listenOnSocket(join(dir, "env.sock"), tokens);
    vi.stubEnv("PI_VSCODE_BRIDGE_SOCKET", join(dir, "env.sock"));
    vi.stubEnv("PI_VSCODE_BRIDGE_TOKEN", "env-token");
    vi.stubEnv("PI_VSCODE_BRIDGE_FILE", "");
    await loadDiagnosticsTool().execute("a", {});
    expect(tokens).toEqual(["env-token"]);
  });
});
