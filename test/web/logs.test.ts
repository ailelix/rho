import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebConfig } from "../../src/config/load.ts";
import { openDb, WebSessionStore } from "../../src/store/db.ts";
import type { LogSliceResult } from "../../src/utils/log-file.ts";
import { handleLogsApi } from "../../src/web/logs.ts";
import { WebServer } from "../../src/web/server.ts";

describe("GET /api/logs", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  test("serves read-only filtered log slices, rejects bad filenames and write methods", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rho-web-logs-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, "rho.log"),
      [
        "2026-11-30T10:00:00.000Z INFO [serve] booted",
        "2026-11-30T10:00:01.000Z WARN [cron] job warn",
        "2026-11-30T10:00:02.000Z ERROR [web] bad req",
      ].join("\n") + "\n",
    );

    const db = openDb(":memory:");
    const sessions = new WebSessionStore(db);
    const webCfg: WebConfig = {
      enabled: true,
      listen: "127.0.0.1:0",
      hostname: "127.0.0.1",
      port: 0,
      trustedLan: [],
      trustedProxies: [],
      hosts: [],
    };
    const server = new WebServer({
      web: webCfg,
      sessions,
      onApi: async (ctx) => handleLogsApi(ctx, dir),
    });
    server.start();
    cleanups.push(async () => {
      await server.stop();
      db.close();
    });

    const res = await fetch(`${server.url}/api/logs?level=warn`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as LogSliceResult;
    expect(data.files.map((f) => f.name)).toEqual(["rho.log"]);
    expect(data.lines.map((l) => l.level)).toEqual(["warn", "error"]);

    const badFile = await fetch(`${server.url}/api/logs?file=../config.toml`);
    expect(badFile.status).toBe(400);

    const badLevel = await fetch(`${server.url}/api/logs?level=trace`);
    expect(badLevel.status).toBe(400);

    const del = await fetch(`${server.url}/api/logs`, {
      method: "DELETE",
      headers: { Origin: server.url },
    });
    expect(del.status).toBe(405);
  });
});
