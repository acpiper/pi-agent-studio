import { existsSync } from "node:fs";
import { access } from "node:fs/promises";
import * as vscode from "vscode";
import { relaySocketPath } from "./relay-socket.ts";

const SESSIONS_KEY = "pi-agent-studio.chatSessions";

export interface ChatTrackerEntry {
  sessionFile?: string;
  relayId?: string;
  cwd?: string;
}

/** Older versions stored only the session file path per panel. */
type StoredEntry = string | ChatTrackerEntry;
type ChatSessionMap = Record<string, ChatTrackerEntry>;

export interface ChatTracker {
  update(panelId: string, entry: ChatTrackerEntry): void;
  removePanel(panelId: string): void;
  /** Skips panels with neither a live relay nor an existing session file. */
  restore(
    openFn: (entry: ChatTrackerEntry & { panelId: string }, index: number) => Promise<void>,
  ): Promise<void>;
}

export function createChatTracker(context: vscode.ExtensionContext): ChatTracker {
  const read = (): ChatSessionMap => {
    const stored = context.workspaceState.get<Record<string, StoredEntry>>(SESSIONS_KEY) ?? {};
    return Object.fromEntries(
      Object.entries(stored).map(([panelId, entry]) => [
        panelId,
        typeof entry === "string" ? { sessionFile: entry } : entry,
      ]),
    );
  };
  const write = (map: ChatSessionMap) => context.workspaceState.update(SESSIONS_KEY, map);

  return {
    update(panelId, entry) {
      const map = read();
      const prev = map[panelId];
      if (
        prev?.sessionFile === entry.sessionFile &&
        prev?.relayId === entry.relayId &&
        prev?.cwd === entry.cwd
      ) {
        return;
      }
      map[panelId] = entry;
      void write(map);
    },
    removePanel(panelId) {
      const map = read();
      if (!(panelId in map)) return;
      delete map[panelId];
      void write(map);
    },
    async restore(openFn) {
      const map = read();
      const entries = Object.entries(map);
      const checks = await Promise.all(
        entries.map(async ([panelId, entry]) => {
          let sessionFile = entry.sessionFile;
          if (sessionFile) {
            try {
              await access(sessionFile);
            } catch {
              sessionFile = undefined;
            }
          }
          const relayId =
            entry.relayId && existsSync(relaySocketPath(entry.relayId)) ? entry.relayId : undefined;
          if (!sessionFile && !relayId) return null;
          return [panelId, { sessionFile, relayId, cwd: entry.cwd }] as const;
        }),
      );
      const valid = Object.fromEntries(
        checks.filter((e): e is NonNullable<typeof e> => e !== null),
      );
      await write(valid);
      await Promise.all(
        Object.entries(valid).map(async ([panelId, entry], index) => {
          try {
            await openFn({ ...entry, panelId }, index);
          } catch (err) {
            console.error("[pi-agent-studio] Failed to restore chat session", entry, err);
          }
        }),
      );
    },
  };
}
