import { readFileSync } from "node:fs";

// Read per call: the host rewrites the file on bridge restart; env vars are the frozen fallback.
export function resolveBridgeEndpoint(env = process.env) {
  const fromEnv = {
    url: env.PI_VSCODE_BRIDGE_URL || undefined,
    socketPath: env.PI_VSCODE_BRIDGE_SOCKET || undefined,
    token: env.PI_VSCODE_BRIDGE_TOKEN || undefined,
  };
  const filePath = env.PI_VSCODE_BRIDGE_FILE;
  if (!filePath) return fromEnv;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    const url = typeof parsed?.url === "string" && parsed.url ? parsed.url : undefined;
    const socketPath =
      typeof parsed?.socketPath === "string" && parsed.socketPath ? parsed.socketPath : undefined;
    const token = typeof parsed?.token === "string" && parsed.token ? parsed.token : undefined;
    if ((!url && !socketPath) || !token) return fromEnv;
    return { url, socketPath, token };
  } catch {
    return fromEnv;
  }
}
