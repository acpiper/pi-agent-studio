import * as vscode from "vscode";

export function hasPiChatTab(): boolean {
  return vscode.window.tabGroups.all.some((group) =>
    group.tabs.some(
      (tab) =>
        tab.input instanceof vscode.TabInputWebview &&
        tab.input.viewType.includes("pi-agent-studio.chat"),
    ),
  );
}
