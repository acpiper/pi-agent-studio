import { describe, expect, it } from "vitest";
import { stopTurn } from "./stop-turn.ts";

describe("stopTurn", () => {
  it("resolves stopped when abort completes in time", async () => {
    expect(await stopTurn(() => Promise.resolve(), 1000)).toBe("stopped");
  });

  it("resolves unresponsive when abort does not complete in time", async () => {
    expect(await stopTurn(() => new Promise(() => {}), 20)).toBe("unresponsive");
  });

  it("rejects when abort fails", async () => {
    await expect(stopTurn(() => Promise.reject(new Error("gone")), 1000)).rejects.toThrow("gone");
  });
});
