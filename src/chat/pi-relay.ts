// Keeps one `pi --mode rpc` alive across extension host restarts; protocol: AGENTS.md "Detached RPC relay".
// argv: <socketPath> <graceMs> <spec JSON: { command, args, cwd? }>

import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Socket } from "node:net";
import { bindServer } from "../bridge/bind.ts";
import { attachJsonlReader } from "./jsonl.ts";

interface RelaySpec {
  command: string;
  args: string[];
  cwd?: string;
}

const DIALOG_METHODS = new Set(["select", "confirm", "input", "editor"]);
const KILL_DELAY_MS = 5000;

function parseRecord(line: string): {
  type?: unknown;
  id?: unknown;
  method?: unknown;
  timeout?: unknown;
} {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

async function main(): Promise<void> {
  const [socketPath, graceArg, specArg] = process.argv.slice(2);
  const graceMs = Number(graceArg);
  if (!socketPath || !specArg || !Number.isFinite(graceMs)) {
    throw new Error("usage: pi-relay <socketPath> <graceMs> <spec JSON>");
  }
  const spec = JSON.parse(specArg) as RelaySpec;
  // Set by the extension host to run this script with Electron as Node; pi must not inherit it.
  delete process.env.ELECTRON_RUN_AS_NODE;

  let pi: ChildProcess | undefined;
  let client: Socket | undefined;
  let graceTimer: NodeJS.Timeout | undefined;
  let closing = false;
  const pendingDialogs = new Map<string, { line: string; expiry?: NodeJS.Timeout }>();

  const forgetDialog = (id: string) => {
    clearTimeout(pendingDialogs.get(id)?.expiry);
    pendingDialogs.delete(id);
  };

  const writeToClient = (line: string) => {
    if (client && !client.destroyed) client.write(line + "\n");
  };

  const stopPi = () => {
    if (!pi) {
      shutdown();
    } else if (pi.exitCode === null && pi.signalCode === null) {
      pi.kill("SIGTERM");
      // A wedged pi ignores SIGTERM and would otherwise outlive the relay's stop request.
      setTimeout(() => {
        if (pi?.exitCode === null && pi.signalCode === null) pi.kill("SIGKILL");
      }, KILL_DELAY_MS).unref();
    }
  };

  const startGrace = () => {
    clearTimeout(graceTimer);
    graceTimer = setTimeout(stopPi, graceMs);
  };

  const shutdown = () => {
    if (closing) return;
    closing = true;
    clearTimeout(graceTimer);
    server.close(); // libuv unlinks the socket file on close
    client?.end();
    for (const id of [...pendingDialogs.keys()]) forgetDialog(id);
    setTimeout(() => process.exit(0), 1000).unref();
  };

  const spawnPi = () => {
    const child = spawn(spec.command, spec.args, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: spec.cwd,
      env: process.env,
    });
    pi = child;
    let spawnError: string | undefined;
    attachJsonlReader(child.stdout, (line) => {
      const record = parseRecord(line);
      if (
        record.type === "extension_ui_request" &&
        typeof record.id === "string" &&
        typeof record.method === "string" &&
        DIALOG_METHODS.has(record.method)
      ) {
        const id = record.id;
        // pi resolves a dialog itself on its timeout, or on abort (the turn settles).
        const expiry =
          typeof record.timeout === "number" && record.timeout > 0
            ? setTimeout(() => forgetDialog(id), record.timeout)
            : undefined;
        pendingDialogs.set(id, { line, expiry });
      } else if (record.type === "agent_settled") {
        for (const id of [...pendingDialogs.keys()]) forgetDialog(id);
      }
      writeToClient(line);
    });
    attachJsonlReader(child.stderr, (line) => {
      writeToClient(JSON.stringify({ type: "relay_stderr", line }));
    });
    child.stdin?.on("error", () => {});
    child.on("error", (err) => {
      spawnError = err.message;
    });
    // Report on "close" so all of pi's stdout has been forwarded first; fall back
    // to "exit" in case a grandchild keeps pi's stdio open.
    let reported = false;
    const report = (code: number | null, signal: NodeJS.Signals | null) => {
      if (reported) return;
      reported = true;
      writeToClient(
        JSON.stringify({
          type: "relay_exit",
          code,
          signal,
          ...(spawnError ? { error: spawnError } : {}),
        }),
      );
      shutdown();
    };
    child.on("close", report);
    child.on("exit", (code, signal) => {
      setTimeout(() => report(code, signal), 1000).unref();
    });
  };

  const onClientLine = (line: string) => {
    const record = parseRecord(line);
    if (record.type === "relay_shutdown") {
      stopPi();
      return;
    }
    if (record.type === "extension_ui_response" && typeof record.id === "string") {
      forgetDialog(record.id);
    }
    if (pi?.stdin && !pi.stdin.destroyed) pi.stdin.write(line + "\n");
  };

  const server = createServer((socket) => {
    if (closing) {
      socket.destroy();
      return;
    }
    client?.destroy();
    client = socket;
    clearTimeout(graceTimer);
    socket.on("error", () => {});
    socket.on("close", () => {
      if (client !== socket) return;
      client = undefined;
      if (!closing) startGrace();
    });
    attachJsonlReader(socket, (line) => {
      if (client === socket) onClientLine(line);
    });
    if (!pi) spawnPi();
    else for (const dialog of pendingDialogs.values()) writeToClient(dialog.line);
  });

  await bindServer(server, { kind: "socket", path: socketPath, unique: true });
  process.on("SIGTERM", stopPi);
  process.on("SIGINT", stopPi);
  startGrace();
}

main().catch((err: unknown) => {
  process.stderr.write(`pi-relay: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
