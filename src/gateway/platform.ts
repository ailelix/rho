import type { ImageContent } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

export interface Place { platform: string; key: string; title: string }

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
