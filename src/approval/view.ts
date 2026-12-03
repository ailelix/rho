import type { PeerRequest } from "../utils/peer.ts";

export type ApprovalChoice = "once" | "session" | "always" | "deny";

export interface ApprovalView {
  id: string;
  tool: string;
  detail: string;
  /** The complete detail (whole rho's list and full report) when `detail` is a compact summary. */
  fullDetail?: string;
  reasons: string[];
  /** What "Always allow" saves; [] when not offered. */
  alwaysRules: string[];
  choices: ApprovalChoice[];
  /** The approval model's reason when it escalated. */
  escalated?: string;
  /** The session that raised it. Set by that session's sink, on every platform. */
  session?: { short: string; title: string };
  /** Whether that session was attached to the place the prompt is shown in. Set by the sink. */
  attached?: boolean;
  /** The A2A peer request behind an inbound-peer run, for platforms that forward the prompt. */
  peerRequest?: PeerRequest;
}

export interface ApprovalHandle {
  settle(outcome: string): Promise<void>;
}

/** Narrow platform output surface needed by the Approvals service. */
export interface ApprovalOut {
  approval(view: ApprovalView): Promise<ApprovalHandle>;
}
