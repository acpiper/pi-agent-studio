import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  bridgeEndpointFilePath,
  bridgeEnvVars,
  publishBridgeEndpoint,
  writeBridgeEndpointFile,
} from "./endpoint-file.ts";

const dirs: string[] = [];
const makeDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-endpoint-file-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("writeBridgeEndpointFile", () => {
  it("writes url, socketPath and token as JSON, creating missing directories", async () => {
    const file = bridgeEndpointFilePath(join(makeDir(), "nested", "storage"));
    await writeBridgeEndpointFile(file, { url: "http://127.0.0.1:4242", token: "tok-1" });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      url: "http://127.0.0.1:4242",
      token: "tok-1",
    });

    await writeBridgeEndpointFile(file, { socketPath: "/tmp/pi.sock", token: "tok-2" });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      socketPath: "/tmp/pi.sock",
      token: "tok-2",
    });
  });

  it.skipIf(process.platform === "win32")("creates the file with mode 0600", async () => {
    const file = bridgeEndpointFilePath(makeDir());
    await writeBridgeEndpointFile(file, { url: "http://127.0.0.1:1", token: "secret" });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("replaces an existing file via rename and leaves no temp file behind", async () => {
    const dir = makeDir();
    const file = bridgeEndpointFilePath(dir);
    await writeBridgeEndpointFile(file, { url: "http://127.0.0.1:1", token: "old" });
    const inodeBefore = statSync(file).ino;
    await writeBridgeEndpointFile(file, { url: "http://127.0.0.1:2", token: "new" });
    expect(JSON.parse(readFileSync(file, "utf8")).token).toBe("new");
    // A rename replaces the directory entry with a new inode; an in-place write would keep it.
    if (process.platform !== "win32") expect(statSync(file).ino).not.toBe(inodeBefore);
    expect(readdirSync(dir)).toEqual(["bridge-endpoint.json"]);
  });
});

describe("writeBridgeEndpointFile concurrency", () => {
  it("survives overlapping writes to the same file", async () => {
    const dir = makeDir();
    const file = bridgeEndpointFilePath(dir);
    await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        writeBridgeEndpointFile(file, { url: `http://127.0.0.1:${n}`, token: `t${n}` }),
      ),
    );
    expect(JSON.parse(readFileSync(file, "utf8")).token).toMatch(/^t[1-5]$/);
    expect(readdirSync(dir)).toEqual(["bridge-endpoint.json"]);
  });
});

describe("publishBridgeEndpoint", () => {
  it("writes the file and returns the config with endpointFile set", async () => {
    const dir = makeDir();
    const config = await publishBridgeEndpoint(dir, { url: "http://127.0.0.1:9", token: "tok" });
    expect(config.endpointFile).toBe(join(dir, "bridge-endpoint.json"));
    expect(JSON.parse(readFileSync(config.endpointFile!, "utf8")).token).toBe("tok");
  });

  it("leaves the config untouched and writes nothing without a storage dir", async () => {
    const input = { url: "http://127.0.0.1:9", token: "tok" };
    expect(await publishBridgeEndpoint(undefined, input)).toEqual(input);
  });

  it("returns the config without endpointFile when the write fails", async () => {
    const dir = makeDir();
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "");
    const input = { url: "http://127.0.0.1:9", token: "tok" };
    expect(await publishBridgeEndpoint(blocker, input)).toEqual(input);
  });
});

describe("bridgeEnvVars", () => {
  it("includes PI_VSCODE_BRIDGE_FILE alongside the legacy vars", () => {
    expect(
      bridgeEnvVars({ url: "http://127.0.0.1:9", token: "tok", endpointFile: "/s/b.json" }),
    ).toEqual({
      PI_VSCODE_BRIDGE_TOKEN: "tok",
      PI_VSCODE_BRIDGE_URL: "http://127.0.0.1:9",
      PI_VSCODE_BRIDGE_FILE: "/s/b.json",
    });
  });

  it("prefers the socket path and omits the file var when there is no endpoint file", () => {
    expect(bridgeEnvVars({ url: "http://x", socketPath: "/tmp/a.sock", token: "tok" })).toEqual({
      PI_VSCODE_BRIDGE_TOKEN: "tok",
      PI_VSCODE_BRIDGE_SOCKET: "/tmp/a.sock",
    });
  });
});
