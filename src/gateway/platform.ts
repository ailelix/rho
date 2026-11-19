import type { ImageContent } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

export interface Place {
  /** The platform's name, e.g. "discord". */
  platform: string;
  /**
   * The place's key within its platform, without the platform prefix: "dm-123", not "discord:dm-123".
   * The Router adds the prefix (`${platform}:${key}`) for rho.db and its own bookkeeping.
   */
  key: string;
  /** A human-readable name for the place, e.g. "DM" or "#general". */
  title: string;
}

export interface Outgoing {
  reply(text: string): Promise<void>;
  typing(): Promise<void>;
  progress(line: string): Promise<void>;
  finishProgress(ok: boolean): Promise<void>;
  ack(kind: "steered" | "queued"): Promise<void>;
  attach(path: string, caption?: string): Promise<void>;
}

export interface Platform {
  readonly name: string;
  start(gateway: Gateway): Promise<void>;
  stop(): Promise<void>;
  messageTools(place: Place, out: Outgoing): ToolDefinition[];
}

export interface Gateway {
  message(place: Place, out: Outgoing, text: string, images?: ImageContent[]): Promise<void>;
}
