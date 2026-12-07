import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { synthesize } from "./client.ts";
import type { TtsConfig } from "./config.ts";

export interface SpeakTarget {
  attach(path: string, caption?: string): Promise<void>;
}

const params = Type.Object({
  text: Type.String({ description: "Short plain text to speak aloud (no markdown, code, or links)" }),
});

const result = (text: string, isError = false) => ({
  content: [{ type: "text" as const, text }],
  details: undefined,
  ...(isError ? { isError } : {}),
});

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const pad = (n: number) => String(n).padStart(2, "0");

function stampOf(d: Date): string {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function uniqueSpeechPath(outbox: string, now: Date): string {
  const base = `speech-${stampOf(now)}`;
  let candidate = join(outbox, `${base}.ogg`);
  for (let i = 1; existsSync(candidate); i++) {
    candidate = join(outbox, `${base}-${i}.ogg`);
  }
  return candidate;
}

/** `speak(text)`: synthesizes `text` into Ogg/Opus audio and sends it to the current place. */
export function speakTool(o: {
  tts: TtsConfig;
  outbox: string;
  out: SpeakTarget;
  now?: () => Date;
}): ToolDefinition<typeof params> {
  const now = o.now ?? (() => new Date());
  return {
    name: "speak",
    label: "Speak",
    description:
      "Synthesize speech and send it to the current place. Use when the owner asks to hear something, or when a short spoken answer clearly helps. Speech is in addition to the written reply, not instead of it. Keep spoken text short and plain: no markdown, code, or links.",
    parameters: params,
    async execute(_id, args, signal) {
      if (args.text.trim() === "") {
        return result("Cannot speak empty text.", true);
      }
      if (args.text.length > o.tts.maxChars) {
        return result(`Text is ${args.text.length} characters, exceeding the ${o.tts.maxChars}-character limit.`, true);
      }

      let bytes: Uint8Array;
      try {
        bytes = await synthesize(o.tts, args.text, signal);
      } catch (e) {
        return result(`Could not synthesize speech: ${errMsg(e)}`, true);
      }

      let filePath: string;
      try {
        await mkdir(o.outbox, { recursive: true });
        filePath = uniqueSpeechPath(o.outbox, now());
        await writeFile(filePath, bytes);
      } catch (e) {
        return result(`Could not write speech file: ${errMsg(e)}`, true);
      }

      try {
        await o.out.attach(filePath);
      } catch (e) {
        return result(`Could not send speech: ${errMsg(e)}`, true);
      }

      return result(`Spoke ${args.text.length} characters.`);
    },
  };
}
