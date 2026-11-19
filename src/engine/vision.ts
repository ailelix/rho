import type { AssistantMessage, Context, ImageContent, Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { ConfigError } from "../config/load.ts";
import type { ModelRef } from "../models/ref.ts";
import { findModel, supportsImages } from "../models/runtime.ts";

const SYSTEM_PROMPT = "Describe each image in detail for someone who cannot see it.";

type Complete = (model: Model<any>, context: Context) => Promise<AssistantMessage>;

/** Describes images as text with the vision role's model, for sessions whose own model cannot see. */
export function makeImageDescriber(
  runtime: ModelRuntime,
  visionRef: ModelRef,
  complete: Complete = (m, c) => runtime.completeSimple(m, c),
): (images: ImageContent[]) => Promise<string> {
  const model = findModel(runtime, visionRef);
  if (!supportsImages(model)) {
    throw new ConfigError(`vision role model ${visionRef.provider}/${visionRef.model} cannot see images`);
  }
  return async (images) => {
    const parts: string[] = [];
    for (const [i, image] of images.entries()) {
      const msg = await complete(model, {
        systemPrompt: SYSTEM_PROMPT,
        messages: [{ role: "user", content: [image], timestamp: Date.now() }],
      });
      if (msg.stopReason === "error" || msg.stopReason === "aborted") {
        throw new Error(msg.errorMessage ?? `vision model ${msg.stopReason}`);
      }
      const text = msg.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("").trim();
      parts.push(`[Image ${i + 1}: ${text}]`);
    }
    return parts.join("\n");
  };
}
