import { describe, expect, it } from "vitest";
import type { DaemonConfig } from "../config.js";
import { createReloadingConfigProvider } from "../runtime.js";
import { silentLogger } from "./helpers.js";

const initialConfig: DaemonConfig = {
  gatewayUrl: "",
  gatewayKey: "",
  summaryModel: "deepseek-chat",
  mem0Url: null,
  mem0Key: null,
  mem0UserId: null,
};

describe("daemon runtime config reload", () => {
  it("adopts a restored config and retains it after a later reload failure", async () => {
    const restored = {
      ...initialConfig,
      gatewayUrl: "https://gateway.example.invalid",
      gatewayKey: "restored-key",
      summaryModel: "restored-model",
    };
    let calls = 0;
    const provider = createReloadingConfigProvider(
      "/tmp/config.json",
      initialConfig,
      silentLogger(),
      async () => {
        calls += 1;
        if (calls === 1) return restored;
        throw new SyntaxError("temporary malformed config");
      },
    );

    await expect(provider()).resolves.toEqual(restored);
    await expect(provider()).resolves.toEqual(restored);
    expect(calls).toBe(2);
  });
});
