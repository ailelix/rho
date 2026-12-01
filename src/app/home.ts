import type { Platform } from "../gateway/platform.ts";
import { log as defaultLog, type Logger } from "../log.ts";

export const SHUTDOWN_NOTICE = "⚠️ rho is shutting down...";

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Posts `text` to every platform's home channel, each at most `timeoutMs`: a platform that is slow or down must
 * not hold up what comes next (a shutdown). Platforms without a home channel, or without `post`, are skipped.
 */
export async function postToHomeChannels(
  platforms: readonly (Platform | undefined)[],
  text: string,
  o: { timeoutMs?: number; log?: Logger } = {},
): Promise<void> {
  const logger = o.log ?? defaultLog;
  const timeoutMs = o.timeoutMs ?? 5000;
  await Promise.all(platforms.map(async (p) => {
    if (!p?.homePlace || !p.post) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), timeoutMs); });
    const send = (async () => {
      const place = await p.homePlace!();
      if (place) await p.post!(place, text);
    })();
    try {
      if ((await Promise.race([send, timedOut])) === "timeout") logger.warn(`home channel post timed out after ${timeoutMs} ms`, p.name);
    } catch (e) {
      logger.warn(`home channel post failed: ${errMsg(e)}`, p.name);
    } finally {
      clearTimeout(timer);
      send.catch(() => {});
    }
  }));
}
