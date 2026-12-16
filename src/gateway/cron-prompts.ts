import type { ApprovalHandle, ApprovalView } from "../approval/view.ts";
import type { Outgoing } from "./platform.ts";
import { errMsg } from "./router-core.ts";

const noopHandle: ApprovalHandle = { settle: async () => {} };
const noopAsync = async () => {};

/**
 * Wraps a place's Outgoing for a cron task: only approval prompts and their outcome lines reach the place.
 * An unreachable place or a failed post logs a warning and returns a no-op handle so the prompt still waits in Activity.
 */
export function promptOnlyOut(out: Outgoing | undefined, warn: (message: string) => void): Outgoing {
  return {
    reply: noopAsync,
    notice: noopAsync,
    typing: noopAsync,
    progress: noopAsync,
    detail: noopAsync,
    finishProgress: noopAsync,
    ack: noopAsync,
    attach: noopAsync,
    status: () => {},
    history: () => {},
    canAskSecret: () => false,
    async approval(view: ApprovalView): Promise<ApprovalHandle> {
      if (!out) {
        warn("cron prompt not posted to its place: place is unreachable");
        return noopHandle;
      }
      try {
        return await out.approval(view);
      } catch (e) {
        warn(`cron prompt not posted to its place: ${errMsg(e)}`);
        return noopHandle;
      }
    },
  };
}
