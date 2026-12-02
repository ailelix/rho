import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface TelegramState {
  botId?: number;
  offset?: number;
}

export function telegramStatePath(dataDir: string): string {
  return join(dataDir, "telegram", "state.json");
}

export function readTelegramState(dataDir: string): TelegramState {
  const path = telegramStatePath(dataDir);
  if (!existsSync(path)) return {};
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return {
      ...(typeof raw.botId === "number" && Number.isInteger(raw.botId) ? { botId: raw.botId } : {}),
      ...(typeof raw.offset === "number" && Number.isInteger(raw.offset) && raw.offset >= 0 ? { offset: raw.offset } : {}),
    };
  } catch {
    return {};
  }
}

/** Atomically writes `<dataDir>/telegram/state.json` with mode 0600. */
export function writeTelegramState(dataDir: string, state: TelegramState): void {
  const path = telegramStatePath(dataDir);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  chmodSync(tmp, 0o600);
  try {
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}
