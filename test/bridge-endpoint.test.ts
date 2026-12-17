import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveBridgeEndpoint } from "../bridge/bridge-endpoint.js";

const dirs: string[] = [];
const writeFile = (content: string) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-bridge-endpoint-"));
  dirs.push(dir);
  const file = join(dir, "bridge-endpoint.json");
  writeFileSync(file, content);
  return file;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const staleEnv = {
  PI_VSCODE_BRIDGE_URL: "http://127.0.0.1:1111",
  PI_VSCODE_BRIDGE_TOKEN: "stale-token",
};

describe("resolveBridgeEndpoint", () => {
  it("uses only the env vars when PI_VSCODE_BRIDGE_FILE is unset", () => {
    expect(resolveBridgeEndpoint({ ...staleEnv, PI_VSCODE_BRIDGE_SOCKET: "/tmp/a.sock" })).toEqual({
      url: "http://127.0.0.1:1111",
      socketPath: "/tmp/a.sock",
      token: "stale-token",
    });
    expect(resolveBridgeEndpoint({})).toEqual({
      url: undefined,
      socketPath: undefined,
      token: undefined,
    });
  });

  it("prefers the file over the env vars", () => {
    const file = writeFile(JSON.stringify({ url: "http://127.0.0.1:2222", token: "fresh-token" }));
    expect(resolveBridgeEndpoint({ ...staleEnv, PI_VSCODE_BRIDGE_FILE: file })).toEqual({
      url: "http://127.0.0.1:2222",
      socketPath: undefined,
      token: "fresh-token",
    });
  });

  it("reads the file fresh on every call", () => {
    const file = writeFile(JSON.stringify({ url: "http://127.0.0.1:2222", token: "one" }));
    const env = { ...staleEnv, PI_VSCODE_BRIDGE_FILE: file };
    expect(resolveBridgeEndpoint(env).token).toBe("one");
    writeFileSync(file, JSON.stringify({ socketPath: "/tmp/b.sock", token: "two" }));
    expect(resolveBridgeEndpoint(env)).toEqual({
      url: undefined,
      socketPath: "/tmp/b.sock",
      token: "two",
    });
  });

  it("falls back to the env vars when the file is missing", () => {
    const env = { ...staleEnv, PI_VSCODE_BRIDGE_FILE: join(tmpdir(), "does-not-exist-pi.json") };
    expect(resolveBridgeEndpoint(env).token).toBe("stale-token");
  });

  it.each([
    ["invalid JSON", "{not json"],
    ["a JSON null", "null"],
    ["a missing token", JSON.stringify({ url: "http://127.0.0.1:2222" })],
    ["a missing endpoint", JSON.stringify({ token: "t" })],
    ["non-string fields", JSON.stringify({ url: 5, token: 6 })],
  ])("falls back to the env vars for %s", (_name, content) => {
    const env = { ...staleEnv, PI_VSCODE_BRIDGE_FILE: writeFile(content) };
    expect(resolveBridgeEndpoint(env)).toEqual({
      url: "http://127.0.0.1:1111",
      socketPath: undefined,
      token: "stale-token",
    });
  });
});
