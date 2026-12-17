import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BridgeConfig } from "./types.ts";

export const BRIDGE_ENDPOINT_FILE_NAME = "bridge-endpoint.json";

export function bridgeEndpointFilePath(storageDir: string): string {
  return join(storageDir, BRIDGE_ENDPOINT_FILE_NAME);
}

// Atomic and 0600: the file holds the auth token and pi reads it while we rewrite.
export async function writeBridgeEndpointFile(
  filePath: string,
  config: BridgeConfig,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  const content = JSON.stringify({
    url: config.url,
    socketPath: config.socketPath,
    token: config.token,
  });
  try {
    await writeFile(tempPath, content, { mode: 0o600 });
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
}

/** Writes the endpoint file under `storageDir`; returns config with `endpointFile` set, or unchanged if there is no storage dir or the write fails. */
export async function publishBridgeEndpoint(
  storageDir: string | undefined,
  config: BridgeConfig,
): Promise<BridgeConfig> {
  if (!storageDir) return config;
  const endpointFile = bridgeEndpointFilePath(storageDir);
  try {
    await writeBridgeEndpointFile(endpointFile, config);
    return { ...config, endpointFile };
  } catch (error) {
    console.error("pi-agent-studio: failed to write bridge endpoint file", error);
    return config;
  }
}

export function bridgeEnvVars(config: BridgeConfig): Record<string, string> {
  const env: Record<string, string> = { PI_VSCODE_BRIDGE_TOKEN: config.token };
  if (config.socketPath) env.PI_VSCODE_BRIDGE_SOCKET = config.socketPath;
  else if (config.url) env.PI_VSCODE_BRIDGE_URL = config.url;
  if (config.endpointFile) env.PI_VSCODE_BRIDGE_FILE = config.endpointFile;
  return env;
}
