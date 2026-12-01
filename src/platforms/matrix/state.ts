import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface MatrixState {
  userId?: string;
  deviceId?: string;
  nextBatch?: string;
  dmRoomId?: string;
}

export function matrixStatePath(dataDir: string): string {
  return join(dataDir, "matrix", "state.json");
}

export function readMatrixState(dataDir: string): MatrixState {
  const path = matrixStatePath(dataDir);
  if (!existsSync(path)) return {};
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return {
      ...(typeof raw.userId === "string" ? { userId: raw.userId } : {}),
      ...(typeof raw.deviceId === "string" ? { deviceId: raw.deviceId } : {}),
      ...(typeof raw.nextBatch === "string" ? { nextBatch: raw.nextBatch } : {}),
      ...(typeof raw.dmRoomId === "string" ? { dmRoomId: raw.dmRoomId } : {}),
    };
  } catch {
    return {};
  }
}

/** Atomically writes `<dataDir>/matrix/state.json` with mode 0600. */
export function writeMatrixState(dataDir: string, state: MatrixState): void {
  const path = matrixStatePath(dataDir);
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
