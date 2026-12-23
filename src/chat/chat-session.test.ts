// Drives a real chat session and relay against a fake pi that never answers `abort`.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { ChatHost, ChatSession } from "./chat-session.ts";

const REPO_ROOT = join(import.meta.dirname, "../..");
const workDir = mkdtempSync(join(tmpdir(), "chat-session-test-"));
const fakePi = join(workDir, "fake-pi.cjs");

vi.mock("vscode", () => ({
  workspace: { getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback }) },
  window: {},
  commands: {},
  env: {},
}));

vi.mock("../constants.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../constants.ts")>()),
  PI_RELAY_SCRIPT_PATH: "src/chat/pi-relay.ts",
}));

vi.mock("../pi.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../pi.ts")>()),
  ensurePiBinary: async () => process.execPath,
  createRpcShellArgs: () => [fakePi],
  createRpcEnvironment: () => ({}),
}));

const FAKE_PI = `
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) !== -1) {
    const m = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    if (m.type === "abort") continue;
    out({ type: "response", id: m.id, command: m.type, success: true, data: {
      pid: process.pid, sessionFile: "/tmp/fake.jsonl", isStreaming: false,
      models: [], levels: [], commands: [], messages: [] } });
    if (m.type === "prompt") out({ type: "agent_start" });
  }
}); 
process.stdin.on("end", () => process.exit(0));
`;
writeFileSync(fakePi, FAKE_PI);

const sessions: ChatSession[] = [];

afterEach(async () => {
  for (const session of sessions.splice(0)) await session.rpc.dispose();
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

async function startSession() {
  const { createChatSession } = await import("./chat-session.ts");
  const posted: Array<Record<string, unknown>> = [];
  let listener: (message: unknown) => void = () => {};
  const host: ChatHost = {
    postMessage: (msg) => posted.push(msg as Record<string, unknown>),
    onDidReceiveMessage: (l) => {
      listener = l;
      return { dispose: () => {} };
    },
    onDidDispose: () => ({ dispose: () => {} }),
  };
  const session = await createChatSession({
    extensionUri: { fsPath: REPO_ROOT } as never,
    traceTag: "test",
    host,
    cwd: workDir,
    stopTimeoutMs: 200,
  });
  if (!session) throw new Error("session did not start");
  sessions.push(session);
  const send = (message: Record<string, unknown>) => listener(message);
  const pid = async () => ((await session.rpc.getState()) as unknown as { pid: number }).pid;
  return { session, posted, send, pid };
}

function restartDialog(posted: Array<Record<string, unknown>>) {
  return posted.find(
    (m) =>
      m.type === "dialog" && (m.request as { title?: string }).title === "Pi is not responding",
  )?.request as { id: string } | undefined;
}

describe("chat session stop", () => {
  it("offers a restart when pi does not stop, and a confirmed restart replaces pi", async () => {
    const { session, posted, send, pid } = await startSession();
    const firstPid = await pid();
    const firstRelay = session.relayId;

    send({ type: "prompt", message: "hi" });
    await waitFor(() =>
      posted.find(
        (m) => m.type === "event" && (m.event as { type: string }).type === "agent_start",
      ),
    );
    send({ type: "abort" });
    const dialog = await waitFor(() => restartDialog(posted));
    expect(session.relayId).toBe(firstRelay);

    send({ type: "dialogResponse", id: dialog.id, confirmed: true });
    await waitFor(() =>
      posted.find(
        (m) => m.type === "event" && (m.event as { type: string }).type === "agent_settled",
      ),
    );
    expect(session.relayId).not.toBe(firstRelay);
    expect(await pid()).not.toBe(firstPid);
    expect(() => process.kill(firstPid, 0)).toThrow();
  });

  it("keeps pi when the restart is declined", async () => {
    const { posted, send, pid } = await startSession();
    const firstPid = await pid();

    send({ type: "prompt", message: "hi" });
    send({ type: "abort" });
    const dialog = await waitFor(() => restartDialog(posted));
    send({ type: "dialogResponse", id: dialog.id, confirmed: false });
    await new Promise((r) => setTimeout(r, 300));

    expect(await pid()).toBe(firstPid);
    expect(
      posted.some(
        (m) => m.type === "event" && (m.event as { type: string }).type === "agent_settled",
      ),
    ).toBe(false);
  });
});

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});
