import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { sep } from "node:path";
import * as vscode from "vscode";
import type { BridgeConfig } from "../bridge/types.ts";
import { ensurePiBinary } from "../pi.ts";
import { getChatWebviewHtml, resolveChatBackground } from "./chat-webview.ts";
import { getLocale, t } from "../i18n.ts";
import type { ChatTracker } from "./chat-tracker.ts";
import type { RpcClient } from "./chat-types.ts";
import {
  createChatSession,
  type ChatHost,
  type ChatSession,
  type ChatSessionUpdate,
} from "./chat-session.ts";
import { sessionStatusRegistry } from "../session-status-registry.ts";
import { closedEditors } from "../reopen-closed-editor.ts";

export { type ChatSessionUpdate } from "./chat-session.ts";

export interface ChatPanelHandle {
  panel: vscode.WebviewPanel;
  session: ChatSession;
  rpc: RpcClient;
  panelId: string;
  sessionFile?: string;
  sync?: (opts: ChatSessionUpdate) => void;
}

export interface OpenChatPanelOptions {
  extensionUri: vscode.Uri;
  bridgeConfig?: BridgeConfig;
  tracker: ChatTracker;
  sessionFile?: string;
  panelId?: string;
  cwd?: string;
  relayId?: string;
  /** A panel that VS Code restored on reload; used instead of creating one. */
  panel?: vscode.WebviewPanel;
  viewColumn?: vscode.ViewColumn;
}

/** Webview state that VS Code persists so a reloaded panel can be revived. */
export interface ChatPanelState {
  panelId: string;
  sessionFile?: string;
  cwd?: string;
  relayId?: string;
}

const activePanels = new Map<string, ChatPanelHandle>();
const sessionToPanel = new Map<string, string>();
let lastActivePanelId: string | undefined;
let detachingAll = false;

const CHAT_VIEW_TYPE = "pi-agent-studio.chat";
const CHAT_PANEL_TITLE = "Pi Chat";

export function isChatPanelState(value: unknown): value is ChatPanelState {
  if (!value || typeof value !== "object") return false;
  const s = value as Record<string, unknown>;
  return (
    typeof s.panelId === "string" &&
    (s.sessionFile === undefined || typeof s.sessionFile === "string") &&
    (s.cwd === undefined || typeof s.cwd === "string") &&
    (s.relayId === undefined || typeof s.relayId === "string")
  );
}

/** Reattaches a pi chat session to a panel that VS Code restored in place. */
export async function reviveChatPanel(
  panel: vscode.WebviewPanel,
  state: unknown,
  opts: Omit<OpenChatPanelOptions, "panel" | "panelId" | "sessionFile" | "cwd" | "relayId">,
): Promise<void> {
  const saved = isChatPanelState(state) ? state : undefined;
  let sessionFile = saved?.sessionFile;
  if (sessionFile) {
    try {
      await access(sessionFile);
    } catch {
      sessionFile = undefined;
    }
  }
  await openChatPanel({
    ...opts,
    panel,
    panelId: saved?.panelId,
    sessionFile,
    cwd: saved?.cwd,
    relayId: saved?.relayId,
  });
}

export async function openChatPanel(
  opts: OpenChatPanelOptions,
): Promise<ChatPanelHandle | undefined> {
  // Reuse an already-open panel for the same session.
  if (opts.sessionFile) {
    const existingId = sessionToPanel.get(opts.sessionFile);
    if (existingId) {
      const handle = activePanels.get(existingId);
      if (handle) {
        if (opts.panel) {
          opts.panel.dispose();
          return handle;
        }
        handle.panel.reveal(handle.panel.viewColumn ?? vscode.ViewColumn.Active, false);
        return handle;
      }
    }
  }

  const piPath = await ensurePiBinary();
  if (!piPath) {
    opts.panel?.dispose();
    return undefined;
  }

  const panelId = opts.panelId ?? randomUUID();
  const panel =
    opts.panel ??
    vscode.window.createWebviewPanel(
      CHAT_VIEW_TYPE,
      CHAT_PANEL_TITLE,
      opts.viewColumn ?? vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        enableFindWidget: true,
      },
    );
  if (opts.panel) panel.webview.options = { enableScripts: true };
  panel.iconPath = {
    light: vscode.Uri.joinPath(opts.extensionUri, "assets", "logo-light.svg"),
    dark: vscode.Uri.joinPath(opts.extensionUri, "assets", "logo.svg"),
  };
  const chatCfg = vscode.workspace.getConfiguration("pi-agent-studio");
  panel.webview.html = getChatWebviewHtml(
    homedir(),
    sep,
    chatCfg.get<number>("chatFontSize"),
    getLocale(),
    chatCfg.get<string>("chatMermaidTheme"),
    resolveChatBackground(panel.webview, chatCfg.get<string>("chatBackgroundImage")),
    chatCfg.get<number>("chatBackgroundOpacity"),
    chatCfg.get<string>("chatSendShortcut"),
    opts.cwd ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
    chatCfg.get<boolean>("chatWideMode"),
    chatCfg.get<boolean>("chatAutoCollapseThinking"),
    chatCfg.get<boolean>("chatAutoCollapseWork"),
  );

  let disposed = false;
  let session: ChatSession | undefined;

  const postPanelState = (sessionFile: string | undefined) => {
    if (disposed) return;
    const state: ChatPanelState = {
      panelId,
      sessionFile,
      cwd: opts.cwd,
      relayId: session ? session.relayId : opts.relayId,
    };
    panel.webview.postMessage({ type: "panelState", state });
    const { sessionFile: file, relayId, cwd } = state;
    if (file || relayId) opts.tracker.update(panelId, { sessionFile: file, relayId, cwd });
  };
  postPanelState(opts.sessionFile);
  const langSub = vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration("pi-agent-studio.chatSendShortcut")) {
      const cfg = vscode.workspace.getConfiguration("pi-agent-studio");
      panel.webview.postMessage({
        type: "sendShortcut",
        value: cfg.get<string>("chatSendShortcut") ?? "enter",
      });
    }
    if (e.affectsConfiguration("pi-agent-studio.chatWideMode")) {
      const cfg = vscode.workspace.getConfiguration("pi-agent-studio");
      panel.webview.postMessage({
        type: "wideMode",
        value: cfg.get<boolean>("chatWideMode") ?? false,
      });
    }
    if (e.affectsConfiguration("pi-agent-studio.chatAutoCollapseThinking")) {
      const cfg = vscode.workspace.getConfiguration("pi-agent-studio");
      panel.webview.postMessage({
        type: "autoCollapseThinking",
        value: cfg.get<boolean>("chatAutoCollapseThinking") ?? true,
      });
    }
    if (e.affectsConfiguration("pi-agent-studio.chatAutoCollapseWork")) {
      const cfg = vscode.workspace.getConfiguration("pi-agent-studio");
      panel.webview.postMessage({
        type: "autoCollapseWork",
        value: cfg.get<boolean>("chatAutoCollapseWork") ?? true,
      });
    }
    if (
      e.affectsConfiguration("pi-agent-studio.language") ||
      e.affectsConfiguration("pi-agent-studio.chatMermaidTheme")
    ) {
      const cfg = vscode.workspace.getConfiguration("pi-agent-studio");
      panel.webview.html = getChatWebviewHtml(
        homedir(),
        sep,
        cfg.get<number>("chatFontSize"),
        getLocale(),
        cfg.get<string>("chatMermaidTheme"),
        resolveChatBackground(panel.webview, cfg.get<string>("chatBackgroundImage")),
        cfg.get<number>("chatBackgroundOpacity"),
        cfg.get<string>("chatSendShortcut"),
        opts.cwd ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
        cfg.get<boolean>("chatWideMode"),
        cfg.get<boolean>("chatAutoCollapseThinking"),
        cfg.get<boolean>("chatAutoCollapseWork"),
      );
    }
  });

  const host: ChatHost = {
    postMessage: (msg) => {
      if (disposed) return;
      panel.webview.postMessage(msg);
    },
    onDidReceiveMessage: (listener) => panel.webview.onDidReceiveMessage(listener),
    onDidDispose: (listener) => panel.onDidDispose(listener),
    updateTitle: (running, sessionName) => {
      if (disposed) return;
      panel.title =
        (running ? "🔵 " : "🟢 ") + t("Pi Chat") + (sessionName ? ` \u2014 ${sessionName}` : "");
    },
  };

  session = await createChatSession({
    extensionUri: opts.extensionUri,
    bridgeConfig: opts.bridgeConfig,
    sessionFile: opts.sessionFile,
    relayId: opts.relayId,
    cwd: opts.cwd ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
    traceTag: panelId.slice(0, 8),
    host,
    onSessionFile: (sessionFile, _name, previous) => {
      if (previous && previous !== sessionFile) {
        sessionToPanel.delete(previous);
        sessionStatusRegistry.remove(previous);
      }
      if (sessionFile) {
        sessionToPanel.set(sessionFile, panelId);
        postPanelState(sessionFile);
        sessionStatusRegistry.upsert({
          sessionFile,
          status: session?.streaming ? "running" : "idle",
          source: "chat",
          panelId,
        });
      }
    },
    onStreamingChange: (running) => {
      if (session?.sessionFile) {
        sessionStatusRegistry.upsert({
          sessionFile: session.sessionFile,
          status: running ? "running" : "idle",
          source: "chat",
          panelId,
        });
      }
    },
    onExit: () => {
      if (session?.sessionFile) sessionStatusRegistry.remove(session.sessionFile);
    },
    onRelayId: () => postPanelState(session?.sessionFile),
  });
  if (!session) {
    panel.dispose();
    return undefined;
  }
  postPanelState(session.sessionFile ?? opts.sessionFile);

  const handle: ChatPanelHandle = {
    panel,
    session,
    get rpc() {
      return session.rpc;
    },
    panelId,
    get sessionFile() {
      return session.sessionFile;
    },
    sync: session.sync,
  };
  activePanels.set(panelId, handle);
  lastActivePanelId = panelId;
  panel.onDidChangeViewState((e) => {
    if (e.webviewPanel.visible) lastActivePanelId = panelId;
  });
  if (opts.sessionFile) {
    sessionToPanel.set(opts.sessionFile, panelId);
    sessionStatusRegistry.upsert({
      sessionFile: opts.sessionFile,
      status: "idle",
      source: "chat",
      panelId,
    });
  }

  panel.onDidDispose(() => {
    langSub.dispose();
    disposed = true;
    activePanels.delete(panelId);
    if (lastActivePanelId === panelId) lastActivePanelId = undefined;
    if (handle.sessionFile) {
      sessionToPanel.delete(handle.sessionFile);
      sessionStatusRegistry.remove(handle.sessionFile);
    }
    if (detachingAll) return; // shutdown, not a user close: keep pi and the restore record
    opts.tracker.removePanel(panelId);
    closedEditors.addChat({ sessionFile: handle.sessionFile, cwd: opts.cwd });
    session.dispose();
  });

  return handle;
}

/** The most recently visible open chat panel, for context-menu targets. */
export function getActivePanelHandle(): ChatPanelHandle | undefined {
  if (lastActivePanelId) {
    const handle = activePanels.get(lastActivePanelId);
    if (handle) return handle;
  }
  for (const h of activePanels.values()) {
    if (h.panel.visible) return h;
  }
  return activePanels.values().next().value;
}

/** Extension host shutdown: leave every pi running under its relay for the next host. */
export function detachAllChatPanels(): void {
  detachingAll = true;
  for (const handle of activePanels.values()) handle.session.detach();
  activePanels.clear();
  sessionToPanel.clear();
  lastActivePanelId = undefined;
}

export function syncOpenChatSession(sessionFile: string, opts: ChatSessionUpdate): boolean {
  const panelId = sessionToPanel.get(sessionFile);
  if (!panelId) return false;
  const handle = activePanels.get(panelId);
  if (!handle?.sync) return false;
  handle.sync(opts);
  return true;
}

/** VS Code leaves chat tabs dead after "Restart Extension Host": reopen them from the tracker. */
export async function reopenChatPanelsAfterHostRestart(
  opts: Omit<OpenChatPanelOptions, "panel" | "panelId" | "sessionFile" | "cwd" | "relayId">,
): Promise<void> {
  const deadTabs = vscode.window.tabGroups.all.flatMap((group) =>
    group.tabs.filter(
      (tab) =>
        tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith(CHAT_VIEW_TYPE),
    ),
  );
  await opts.tracker.restore(async (entry, index) => {
    await openChatPanel({ ...opts, ...entry, viewColumn: deadTabs[index]?.group.viewColumn });
  });
  await vscode.window.tabGroups.close(deadTabs);
}
