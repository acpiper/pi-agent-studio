import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RpcClient } from "./chat-types.ts";
import { attachJsonlReader } from "./jsonl.ts";
import { relaySocketPath } from "./relay-socket.ts";
import { createRpcClient, type RpcClientHandlers } from "./rpc-client.ts";

vi.mock("vscode", () => ({
  workspace: { getConfiguration: () => ({ get: () => undefined }) },
}));

const RELAY_SCRIPT = join(import.meta.dirname, "pi-relay.ts");

const FAKE_PI = `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) !== -1) {
    const m = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    if (m.id) process.stdout.write(JSON.stringify({ type: "response", id: m.id, command: m.type,
      success: true, data: { pid: process.pid } }) + "\\n");
  }
});
process.stdin.on("end", () => process.exit(0));
`;

// Reads stdin and never answers, like a pi that hangs after an error.
const SILENT_PI = `
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
`;

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const value = fn();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

function newRelayId(): string {
  return randomBytes(8).toString("hex");
}

function recordingHandlers() {
  const exits: Array<[number | null, string | null]> = [];
  const handlers: RpcClientHandlers = {
    onEvent: () => {},
    onExtensionUiRequest: () => {},
    onExit: (code, signal) => exits.push([code, signal]),
    onError: () => {},
  };
  return { exits, handlers };
}

async function connectClient(
  relayId: string,
  handlers: RpcClientHandlers,
  opts: { fakePi?: string; probeTimeoutMs?: number } = {},
): Promise<RpcClient> {
  const dir = mkdtempSync(join(tmpdir(), "rpc-client-test-"));
  const fakePi = join(dir, "fake-pi.cjs");
  writeFileSync(fakePi, opts.fakePi ?? FAKE_PI);
  const client = await createRpcClient({
    piPath: process.execPath,
    args: [fakePi],
    cwd: dir,
    handlers,
    relay: { scriptPath: RELAY_SCRIPT, relayId, probeTimeoutMs: opts.probeTimeoutMs },
  });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  cleanups.push(() => client.dispose());
  return client;
}

/** A stand-in relay: replies to each received line unless `dropUnread`, records all lines. */
async function startFakeRelay(
  relayId: string,
  opts: { dropUnread?: boolean } = {},
): Promise<{ lines: string[]; sockets: Socket[]; ended: Promise<void> }> {
  const lines: string[] = [];
  const sockets: Socket[] = [];
  let onEnd: () => void = () => {};
  const ended = new Promise<void>((resolve) => (onEnd = resolve));
  const server: Server = createServer((socket) => {
    if (opts.dropUnread) {
      socket.destroy();
      return;
    }
    sockets.push(socket);
    socket.on("end", onEnd);
    socket.on("error", () => {});
    attachJsonlReader(socket, (line) => {
      lines.push(line);
      const { id } = JSON.parse(line) as { id?: string };
      if (id) socket.write(JSON.stringify({ type: "response", id, success: true }) + "\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(relaySocketPath(relayId), resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  );
  return { lines, sockets, ended };
}

describe("createRpcClient relay transport", () => {
  it("reports onExit when the relay socket closes without relay_exit", async () => {
    const relayId = newRelayId();
    const relay = await startFakeRelay(relayId);
    const { exits, handlers } = recordingHandlers();
    const client = await connectClient(relayId, handlers);
    expect(client.reconnected).toBe(true);
    expect(client.relayId).toBe(relayId);
    for (const s of relay.sockets) s.destroy();
    expect(await waitFor(() => exits[0])).toEqual([null, null]);
  });

  it("detach disconnects without relay_shutdown; dispose sends it", async () => {
    const relayId = newRelayId();
    const relay = await startFakeRelay(relayId);
    const { exits, handlers } = recordingHandlers();

    const detached = await connectClient(relayId, handlers);
    detached.detach();
    await relay.ended;
    expect(relay.lines.some((l) => l.includes("relay_shutdown"))).toBe(false);

    const disposed = await connectClient(relayId, handlers);
    await disposed.dispose();
    await waitFor(() => relay.lines.find((l) => l.includes('"relay_shutdown"')));
    expect(exits).toEqual([]);
  });

  it("starts a new relay when the saved socket is stale", async () => {
    const savedId = newRelayId();
    const stalePath = relaySocketPath(savedId);
    // A SIGKILLed server leaves its socket file behind.
    const holder = spawn(process.execPath, [
      "-e",
      `require("net").createServer().listen(${JSON.stringify(stalePath)}, () => console.log("up"))`,
    ]);
    await new Promise((resolve) => holder.stdout.once("data", resolve));
    holder.kill("SIGKILL");
    await new Promise((resolve) => holder.once("exit", resolve));
    expect(existsSync(stalePath)).toBe(true);

    const { exits, handlers } = recordingHandlers();
    const client = await connectClient(savedId, handlers);
    expect(client.reconnected).toBe(false);
    expect(client.relayId).not.toBe(savedId);
    expect(existsSync(stalePath)).toBe(false);
    const { pid } = await client.request<{ pid: number }>({ type: "whoami" });
    expect(pid).toBeGreaterThan(0);
    expect(exits).toEqual([]);
  });

  it("starts a new relay when the saved relay drops the connection unread", async () => {
    const savedId = newRelayId();
    await startFakeRelay(savedId, { dropUnread: true });
    const { exits, handlers } = recordingHandlers();
    const client = await connectClient(savedId, handlers);
    expect(client.reconnected).toBe(false);
    expect(client.relayId).not.toBe(savedId);
    await client.request({ type: "whoami" });
    expect(exits).toEqual([]);
  });

  it("replaces a saved relay whose pi never answers the reconnect probe", async () => {
    const wedged = await connectClient(newRelayId(), recordingHandlers().handlers, {
      fakePi: SILENT_PI,
    });
    const wedgedId = wedged.relayId!;
    wedged.detach();
    const wedgedSocket = relaySocketPath(wedgedId);

    const { exits, handlers } = recordingHandlers();
    const client = await connectClient(wedgedId, handlers, { probeTimeoutMs: 300 });
    expect(client.reconnected).toBe(false);
    expect(client.relayId).not.toBe(wedgedId);
    const { pid } = await client.request<{ pid: number }>({ type: "whoami" });
    expect(pid).toBeGreaterThan(0);
    // The abandoned relay stops its pi, so two pis never share the session file.
    await waitFor(() => (existsSync(wedgedSocket) ? undefined : true));
    expect(exits).toEqual([]);
  });
});
