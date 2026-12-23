// Runs the real relay source (Node type stripping) against a fake pi.

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { attachJsonlReader } from "./jsonl.ts";

const RELAY_SCRIPT = join(import.meta.dirname, "pi-relay.ts");

const FAKE_PI = `
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    const m = JSON.parse(line);
    if (m.type === "echo") {
      out({ type: "response", id: m.id, command: "echo", success: true,
        data: { pid: process.pid, electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null, payload: m.payload } });
    } else if (m.type === "dialog") {
      out({ type: "extension_ui_request", id: m.dialogId, method: m.method, title: m.dialogId,
        ...(m.timeout ? { timeout: m.timeout } : {}) });
    } else if (m.type === "ignoreSigterm") {
      process.on("SIGTERM", () => {});
    } else if (m.type === "settle") {
      out({ type: "agent_settled" });
    } else if (m.type === "extension_ui_response") {
      out({ type: "ui_answered", id: m.id });
    } else if (m.type === "stderr") {
      process.stderr.write(m.text + "\\n");
    } else if (m.type === "exit") {
      process.exit(m.code);
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;

type Record_ = { type?: string; [k: string]: unknown };

interface TestClient {
  socket: Socket;
  records: Record_[];
  send(record: Record_): void;
  next(predicate: (r: Record_) => boolean, timeoutMs?: number): Promise<Record_>;
  closed: Promise<void>;
}

interface TestRelay {
  proc: ChildProcess;
  socketPath: string;
  exited: Promise<number | null>;
}

let workDir: string;
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function setup(): string {
  workDir = mkdtempSync(join(tmpdir(), "pi-relay-test-"));
  const fakePi = join(workDir, "fake-pi.cjs");
  writeFileSync(fakePi, FAKE_PI);
  cleanups.push(() => rmSync(workDir, { recursive: true, force: true }));
  return fakePi;
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const value = fn();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function startRelay(graceMs = 60_000): TestRelay {
  const fakePi = setup();
  const socketPath = join(workDir, "relay.sock");
  const spec = { command: process.execPath, args: [fakePi], cwd: workDir };
  const proc = spawn(
    process.execPath,
    [RELAY_SCRIPT, socketPath, String(graceMs), JSON.stringify(spec)],
    {
      stdio: "ignore",
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    },
  );
  const exited = new Promise<number | null>((resolve) => proc.once("exit", resolve));
  cleanups.push(() => {
    if (proc.exitCode === null) proc.kill("SIGKILL");
  });
  return { proc, socketPath, exited };
}

async function connectClient(relay: TestRelay): Promise<TestClient> {
  const socket = await waitFor(() => (existsSync(relay.socketPath) ? true : undefined)).then(
    () =>
      new Promise<Socket>((resolve, reject) => {
        const s = connect(relay.socketPath);
        s.once("connect", () => resolve(s));
        s.once("error", reject);
      }),
  );
  cleanups.push(() => socket.destroy());
  const records: Record_[] = [];
  const waiters: Array<() => void> = [];
  attachJsonlReader(socket, (line) => {
    records.push(JSON.parse(line) as Record_);
    for (const w of waiters.splice(0)) w();
  });
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  return {
    socket,
    records,
    closed,
    send: (record) => socket.write(JSON.stringify(record) + "\n"),
    next: (predicate, timeoutMs = 5000) => waitFor(() => records.find(predicate), timeoutMs),
  };
}

async function echo(
  client: TestClient,
  id: string,
): Promise<{ pid: number; electronRunAsNode: unknown }> {
  client.send({ type: "echo", id });
  const resp = await client.next((r) => r.type === "response" && r.id === id);
  return resp.data as { pid: number; electronRunAsNode: unknown };
}

async function disconnect(client: TestClient): Promise<void> {
  client.socket.end();
  await client.closed;
}

describe("pi-relay", () => {
  it("passes JSONL through both ways and strips ELECTRON_RUN_AS_NODE from pi", async () => {
    const relay = startRelay();
    const client = await connectClient(relay);
    const data = await echo(client, "a");
    expect(data.pid).toBeGreaterThan(0);
    expect(data.pid).not.toBe(relay.proc.pid);
    expect(data.electronRunAsNode).toBeNull();
  });

  it("keeps the same pi across disconnect and reconnect", async () => {
    const relay = startRelay();
    const first = await connectClient(relay);
    const { pid } = await echo(first, "1");
    await disconnect(first);
    const second = await connectClient(relay);
    expect((await echo(second, "2")).pid).toBe(pid);
    expect(isAlive(pid)).toBe(true);
  });

  it("replaces the connected client with a new connection", async () => {
    const relay = startRelay();
    const first = await connectClient(relay);
    await echo(first, "1");
    const second = await connectClient(relay);
    await first.closed;
    await echo(second, "2");
    expect(first.records.some((r) => r.id === "2")).toBe(false);
  });

  it("replays unanswered dialog requests to a new client, not answered ones", async () => {
    const relay = startRelay();
    const first = await connectClient(relay);
    first.send({ type: "dialog", dialogId: "d1", method: "confirm" });
    first.send({ type: "dialog", dialogId: "d2", method: "select" });
    first.send({ type: "dialog", dialogId: "w1", method: "setWidget" });
    await first.next((r) => r.id === "w1");
    first.send({ type: "extension_ui_response", id: "d1", confirmed: true });
    await first.next((r) => r.type === "ui_answered" && r.id === "d1");
    await disconnect(first);

    const second = await connectClient(relay);
    await echo(second, "sync");
    const replayed = second.records
      .filter((r) => r.type === "extension_ui_request")
      .map((r) => r.id);
    expect(replayed).toEqual(["d2"]);
  });

  it("drops a pending dialog after its timeout", async () => {
    const relay = startRelay();
    const first = await connectClient(relay);
    first.send({ type: "dialog", dialogId: "short", method: "confirm", timeout: 100 });
    first.send({ type: "dialog", dialogId: "long", method: "confirm", timeout: 60_000 });
    await first.next((r) => r.id === "long");
    await disconnect(first);
    await new Promise((r) => setTimeout(r, 300));

    const second = await connectClient(relay);
    await echo(second, "sync");
    const replayed = second.records
      .filter((r) => r.type === "extension_ui_request")
      .map((r) => r.id);
    expect(replayed).toEqual(["long"]);
  });

  it("drops pending dialogs when the agent settles", async () => {
    const relay = startRelay();
    const first = await connectClient(relay);
    first.send({ type: "dialog", dialogId: "d1", method: "select" });
    first.send({ type: "settle" });
    await first.next((r) => r.type === "agent_settled");
    await disconnect(first);

    const second = await connectClient(relay);
    await echo(second, "sync");
    expect(second.records.some((r) => r.type === "extension_ui_request")).toBe(false);
  });

  it("relay_shutdown stops pi and the relay and removes the socket", async () => {
    const relay = startRelay();
    const client = await connectClient(relay);
    const { pid } = await echo(client, "1");
    client.send({ type: "relay_shutdown" });
    const exit = await client.next((r) => r.type === "relay_exit");
    expect(exit.signal).toBe("SIGTERM");
    expect(await relay.exited).toBe(0);
    expect(isAlive(pid)).toBe(false);
    expect(existsSync(relay.socketPath)).toBe(false);
  });

  it("kills a pi that ignores SIGTERM after relay_shutdown", async () => {
    const relay = startRelay();
    const client = await connectClient(relay);
    client.send({ type: "ignoreSigterm" });
    const { pid } = await echo(client, "1");
    client.send({ type: "relay_shutdown" });
    const exit = await client.next((r) => r.type === "relay_exit", 10_000);
    expect(exit.signal).toBe("SIGKILL");
    expect(await relay.exited).toBe(0);
    expect(isAlive(pid)).toBe(false);
  }, 15_000);

  it("reports pi exit with relay_exit, then exits and removes the socket", async () => {
    const relay = startRelay();
    const client = await connectClient(relay);
    await echo(client, "1");
    client.send({ type: "exit", code: 3 });
    const exit = await client.next((r) => r.type === "relay_exit");
    expect(exit.code).toBe(3);
    await client.closed;
    expect(await relay.exited).toBe(0);
    expect(existsSync(relay.socketPath)).toBe(false);
  });

  it("stops pi when no client reconnects within the grace period", async () => {
    const relay = startRelay(300);
    const client = await connectClient(relay);
    const { pid } = await echo(client, "1");
    await disconnect(client);
    expect(await relay.exited).toBe(0);
    expect(isAlive(pid)).toBe(false);
    expect(existsSync(relay.socketPath)).toBe(false);
  });

  it("does not stop pi while a client stays connected past the grace period", async () => {
    const relay = startRelay(300);
    const client = await connectClient(relay);
    const { pid } = await echo(client, "1");
    await new Promise((r) => setTimeout(r, 800));
    expect((await echo(client, "2")).pid).toBe(pid);
    expect(isAlive(pid)).toBe(true);
  });

  it("stops pi and removes the socket when the relay is sent SIGTERM", async () => {
    const relay = startRelay();
    const client = await connectClient(relay);
    const { pid } = await echo(client, "1");
    relay.proc.kill("SIGTERM");
    expect(await relay.exited).toBe(0);
    expect(isAlive(pid)).toBe(false);
    expect(existsSync(relay.socketPath)).toBe(false);
  });

  it("forwards pi stderr lines as relay_stderr", async () => {
    const relay = startRelay();
    const client = await connectClient(relay);
    client.send({ type: "stderr", text: "boom" });
    const rec = await client.next((r) => r.type === "relay_stderr");
    expect(rec.line).toBe("boom");
  });
});
