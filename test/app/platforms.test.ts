import { expect, test } from "bun:test";
import { buildPlatforms, checkPlatformTokens, type PlatformDeps } from "../../src/app/platforms.ts";
import type { RhoConfig } from "../../src/config/load.ts";
import type { QqConfig } from "../../src/config/platforms.ts";

const qq = (overrides: Partial<QqConfig> = {}): QqConfig => ({
  enabled: true,
  appId: "app-1",
  appSecretEnv: "CUSTOM_QQ_SECRET",
  ownerId: "owner-1",
  groupOwnerIds: [],
  groups: [],
  ...overrides,
});

test("an enabled QQ platform needs its env-resolved AppSecret, while a disabled one does not", () => {
  expect(() => checkPlatformTokens({ qq: qq() })).toThrow("CUSTOM_QQ_SECRET is not set (platforms.qq.app_secret_env)");
  expect(() => checkPlatformTokens({ qq: qq({ appSecret: "from-env" }) })).not.toThrow();
  expect(() => checkPlatformTokens({ qq: qq({ enabled: false }) })).not.toThrow();
});

test("buildPlatforms constructs an enabled QQ platform from its env-resolved secret", () => {
  const cfg = {
    runs: {},
    platforms: { qq: qq({ appSecret: "from-env" }) },
  } as unknown as RhoConfig;
  const deps = {} as PlatformDeps;
  const built = buildPlatforms(cfg, deps);
  expect([...built.keys()]).toEqual(["qq"]);
  expect(built.get("qq")?.name).toBe("qq");
});
