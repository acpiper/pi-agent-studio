import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { connect, type Socket } from "node:net";
import { unlinkStaleSocket } from "../bridge/bind.ts";
import { normalizePiSpawnTarget } from "../pi.ts";
import { attachJsonlReader } from "./jsonl.ts";
import { relaySocketPath } from "./relay-socket.ts";
import { rpcTrace, rpcTraceErr } from "./rpc-trace.ts";
import type {
  ExtensionUiRequest,
  RpcClient,
  RpcCommand,
  RpcCompactionResult,
  RpcContextUsage,
  RpcEntriesData,
  RpcEvent,
  RpcModel,
  RpcResponse,
  RpcSessionStats,
  RpcState,
} from "./chat-types.ts";

export interface RpcClientHandlers {
  onEvent: (event: RpcEvent) => void;
  onExtensionUiRequest: (request: ExtensionUiRequest) => void;
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
  onError: (err: Error) => void;
}

export interface CreateRpcClientOptions {
  piPath: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  traceTag?: string;
  handlers: RpcClientHandlers;
  /** Run pi under a detached relay (reconnecting to `relayId` if live). Ignored on Windows. */
  relay?: { scriptPath: string; relayId?: string; probeTimeoutMs?: number };
}

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

/** How long a relay keeps pi alive with no extension host connected. */
const RELAY_GRACE_MS = 8 * 60 * 60 * 1000;
const RELAY_START_TIMEOUT_MS = 10_000;
/** How long a reconnect waits for pi to answer before the relay counts as wedged. */
const RELAY_PROBE_TIMEOUT_MS = 15_000;
const RELAY_ID_PATTERN = /^[0-9a-f]{16}$/;

/** Short id keeps the socket path under the 104-byte macOS sun_path limit. */
function newRelayId(): string {
  return randomBytes(8).toString("hex");
}

function connectSocket(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    socket.once("connect", () => {
      socket.off("error", reject);
      resolve(socket);
    });
    socket.once("error", reject);
  });
}

async function startRelay(
  options: CreateRpcClientOptions,
  scriptPath: string,
  socketPath: string,
): Promise<Socket> {
  const target = normalizePiSpawnTarget(options.piPath, options.args);
  const spec = { command: target.command, args: target.args, cwd: options.cwd };
  const relay = spawn(
    process.execPath,
    [scriptPath, socketPath, String(RELAY_GRACE_MS), JSON.stringify(spec)],
    {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, ...options.env, ELECTRON_RUN_AS_NODE: "1" },
    },
  );
  relay.unref();
  let failure: string | undefined;
  relay.once("error", (err) => {
    failure ??= err.message;
  });
  relay.once("exit", (code, signal) => {
    failure ??= `Pi relay exited (${signal ?? `code ${code}`})`;
  });
  const deadline = Date.now() + RELAY_START_TIMEOUT_MS;
  while (true) {
    try {
      return await connectSocket(socketPath);
    } catch {
      if (failure) throw new Error(failure);
      if (Date.now() > deadline) {
        relay.kill();
        throw new Error("Timed out waiting for the pi relay to start");
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}

interface RpcTransport {
  write(line: string): void;
  stop(): void;
  /** Leaves pi running (relay only; the direct transport stops pi). */
  detach(): void;
}

/** Resolves false if `promise` has not settled within `ms`. */
function orFalseAfter(promise: Promise<boolean>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function createRpcClient(options: CreateRpcClientOptions): Promise<RpcClient> {
  const traceTag = options.traceTag ?? "rpc";
  const handlers = options.handlers;
  const pending = new Map<string, Pending>();
  let disposed = false;
  let detached = false;

  const failAll = (message: string) => {
    for (const [, p] of pending) p.reject(new Error(message));
    pending.clear();
  };

  const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
    failAll("Pi RPC process exited");
    handlers.onExit(code, signal);
  };

  const onPiLine = (line: string, msg: { type?: unknown }) => {
    rpcTrace(traceTag, "in", line);
    if (msg.type === "response") {
      const resp = msg as RpcResponse;
      const key = resp.id;
      const p = key !== undefined ? pending.get(String(key)) : undefined;
      if (p) {
        pending.delete(String(key));
        if (resp.success) p.resolve(resp.data);
        else p.reject(new Error(resp.error ?? `RPC command "${resp.command}" failed`));
      }
    } else if (msg.type === "extension_ui_request") {
      handlers.onExtensionUiRequest(msg as ExtensionUiRequest);
    } else {
      handlers.onEvent(msg as RpcEvent);
    }
  };

  const parseLine = (line: string): { type?: unknown } | undefined => {
    try {
      const msg: unknown = JSON.parse(line);
      return msg && typeof msg === "object" ? msg : undefined;
    } catch {
      return undefined;
    }
  };

  const createDirectTransport = (): RpcTransport => {
    const target = normalizePiSpawnTarget(options.piPath, options.args);
    const proc: ChildProcess = spawn(target.command, target.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...options.env },
      cwd: options.cwd,
      windowsHide: true,
    });
    attachJsonlReader(proc.stdout, (line) => {
      const msg = parseLine(line);
      if (msg) onPiLine(line, msg);
    });
    attachJsonlReader(proc.stderr, (line) => rpcTraceErr(traceTag, line));
    proc.on("error", (err) => {
      handlers.onError(err);
      failAll(err.message);
    });
    proc.on("exit", onExit);
    const stop = () => {
      if (proc.pid === undefined || proc.killed) return;
      if (process.platform === "win32") {
        try {
          spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { windowsHide: true });
        } catch {
          // ignore
        }
      }
      try {
        proc.kill();
      } catch {
        // ignore
      }
    };
    return {
      write: (line) => {
        if (!proc.stdin || proc.stdin.destroyed) throw new Error("Pi RPC process is not running");
        proc.stdin.write(line);
      },
      stop,
      detach: stop,
    };
  };

  const createSocketTransport = (
    socket: Socket,
    isReconnect = false,
  ): RpcTransport & { accepted: Promise<boolean>; abandon(): void } => {
    let exited = false;
    let received = false;
    let abandoned = false;
    let settleAccepted: (ok: boolean) => void = () => {};
    const accepted = new Promise<boolean>((resolve) => (settleAccepted = resolve));
    attachJsonlReader(socket, (line) => {
      if (abandoned) return;
      if (!received) {
        received = true;
        settleAccepted(true);
      }
      const msg = parseLine(line);
      if (!msg) return;
      if (msg.type === "relay_stderr") {
        rpcTraceErr(traceTag, String((msg as { line?: unknown }).line ?? ""));
      } else if (msg.type === "relay_exit") {
        exited = true;
        const exit = msg as {
          code?: number | null;
          signal?: NodeJS.Signals | null;
          error?: string;
        };
        if (exit.error) handlers.onError(new Error(exit.error));
        onExit(exit.code ?? null, exit.signal ?? null);
      } else {
        onPiLine(line, msg);
      }
    });
    socket.on("error", () => {
      // "close" follows and reports the disconnect.
    });
    socket.on("close", () => {
      if (abandoned) return;
      if (isReconnect && !received) {
        // A relay that is shutting down drops new connections unread.
        settleAccepted(false);
        return;
      }
      if (exited) return;
      if (disposed || detached) failAll("Pi RPC client disposed");
      else onExit(null, null);
    });
    return {
      accepted,
      abandon: () => {
        abandoned = true;
        settleAccepted(false);
        if (!socket.destroyed && socket.writable) socket.write('{"type":"relay_shutdown"}\n');
        socket.end();
      },
      write: (line) => {
        if (socket.destroyed || !socket.writable) throw new Error("Pi RPC process is not running");
        socket.write(line);
      },
      stop: () => {
        if (!socket.destroyed && socket.writable) socket.write('{"type":"relay_shutdown"}\n');
        socket.end();
      },
      detach: () => {
        socket.end();
      },
    };
  };

  const createFailedTransport = (err: Error): RpcTransport => {
    setTimeout(() => {
      handlers.onError(err);
      onExit(null, null);
    });
    return {
      write: () => {
        throw new Error("Pi RPC process is not running");
      },
      stop: () => {},
      detach: () => {},
    };
  };

  let relayId: string | undefined;
  let reconnected = false;
  let startError = new Error("Pi relay did not start");
  let transport: RpcTransport;
  if (options.relay && process.platform !== "win32") {
    const savedId = options.relay.relayId;
    if (savedId && RELAY_ID_PATTERN.test(savedId)) {
      const savedPath = relaySocketPath(savedId);
      try {
        const candidate = createSocketTransport(await connectSocket(savedPath), true);
        // Any reply proves the relay kept the connection.
        candidate.write(
          JSON.stringify({ type: "get_state", id: `relay-probe-${randomUUID()}` }) + "\n",
        );
        const probeTimeoutMs = options.relay.probeTimeoutMs ?? RELAY_PROBE_TIMEOUT_MS;
        if (await orFalseAfter(candidate.accepted, probeTimeoutMs)) {
          transport = candidate;
          relayId = savedId;
          reconnected = true;
        } else {
          // A pi that never answers is wedged: stop it so two pis never share the session file.
          candidate.abandon();
        }
      } catch {
        await unlinkStaleSocket(savedPath);
      }
    }
    if (!reconnected) {
      relayId = newRelayId();
      let socket: Socket | undefined;
      try {
        socket = await startRelay(options, options.relay.scriptPath, relaySocketPath(relayId));
      } catch (e) {
        relayId = undefined;
        startError = e instanceof Error ? e : new Error(String(e));
      }
      transport = socket ? createSocketTransport(socket) : createFailedTransport(startError);
    }
  } else {
    transport = createDirectTransport();
  }

  const send = (command: Record<string, unknown>): void => {
    if (disposed || detached) throw new Error("Pi RPC process is not running");
    const json = JSON.stringify(command);
    transport.write(json + "\n");
    rpcTrace(traceTag, "out", json);
  };

  const request = <T>(command: Record<string, unknown>): Promise<T> => {
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
      });
      try {
        send({ ...command, id });
      } catch (e) {
        pending.delete(id);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  };

  const respondExtensionUi = (
    id: string,
    payload: { value?: string; confirmed?: boolean; cancelled?: boolean },
  ): void => {
    const resp: Record<string, unknown> = { type: "extension_ui_response", id };
    if (payload.cancelled) {
      resp.cancelled = true;
    } else if (payload.confirmed !== undefined) {
      resp.confirmed = !!payload.confirmed;
    } else if (payload.value !== undefined) {
      resp.value = payload.value;
    } else {
      resp.cancelled = true;
    }
    try {
      send(resp);
    } catch {
      // process gone; nothing to do
    }
  };

  const dispose = (): Promise<void> => {
    if (disposed || detached) return Promise.resolve();
    disposed = true;
    failAll("Pi RPC client disposed");
    transport.stop();
    return Promise.resolve();
  };

  const detach = (): void => {
    if (disposed || detached) return;
    detached = true;
    failAll("Pi RPC client detached");
    transport.detach();
  };

  return {
    send,
    request,
    prompt: (message, streamingBehavior, images) =>
      request<void>({
        type: "prompt",
        message,
        ...(streamingBehavior ? { streamingBehavior } : {}),
        ...(images && images.length ? { images } : {}),
      }),
    abort: () => request<void>({ type: "abort" }),
    clearQueue: () => request<{ steering: string[]; followUp: string[] }>({ type: "clear_queue" }),
    setModel: (provider, modelId) => request<RpcModel>({ type: "set_model", provider, modelId }),
    setThinkingLevel: (level) => request<void>({ type: "set_thinking_level", level }),
    getAvailableModels: () =>
      request<{ models: RpcModel[] }>({ type: "get_available_models" }).then((d) => d.models),
    getAvailableThinkingLevels: () =>
      request<{ levels: string[] }>({ type: "get_available_thinking_levels" }).then(
        (d) => d.levels,
      ),
    getCommands: () =>
      request<{ commands: RpcCommand[] }>({ type: "get_commands" }).then((d) => d.commands),
    getMessages: () =>
      request<{ messages: unknown[] }>({ type: "get_messages" }).then((d) => d.messages),
    getState: () => request<RpcState>({ type: "get_state" }),
    getSessionStats: () =>
      request<{ contextUsage?: RpcContextUsage | null }>({ type: "get_session_stats" }).then(
        (d) => d.contextUsage ?? null,
      ),
    getSessionStatsFull: () => request<RpcSessionStats>({ type: "get_session_stats" }),
    compact: (customInstructions) =>
      request<RpcCompactionResult>(
        customInstructions ? { type: "compact", customInstructions } : { type: "compact" },
      ),
    setAutoCompaction: (enabled) => request<void>({ type: "set_auto_compaction", enabled }),
    setSessionName: (name) => request<void>({ type: "set_session_name", name }),
    newSession: () => request<{ cancelled: boolean }>({ type: "new_session" }),
    switchSession: (sessionPath) =>
      request<{ cancelled: boolean }>({ type: "switch_session", sessionPath }),
    getEntries: () => request<RpcEntriesData>({ type: "get_entries" }),
    fork: (entryId) => request<{ text: string; cancelled: boolean }>({ type: "fork", entryId }),
    respondExtensionUi,
    dispose,
    detach,
    relayId,
    reconnected,
  } satisfies RpcClient;
}
