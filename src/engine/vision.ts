import type { AssistantMessage, Context, ImageContent, Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { ConfigError } from "../config/load.ts";
import { log } from "../log.ts";
import type { ModelRef } from "../models/ref.ts";
import { retryWithBackoff, roleRefs, type RetryOptions } from "../models/retry.ts";
import type { ResolvedRole } from "../models/roles.ts";
import { findModel, supportsImages } from "../models/runtime.ts";
import type { UsageSink } from "../store/usage.ts";

const SYSTEM_PROMPT = "Describe each image in detail for someone who cannot see it.";

type Complete = (model: Model<any>, context: Context) => Promise<AssistantMessage>;

/** Describes images as text with the vision role's model (with retry + fallback), for sessions whose own model cannot see. */
export function makeImageDescriber(
  runtime: ModelRuntime,
  visionRefOrRole: ModelRef | Pick<ResolvedRole, "primary" | "fallback">,
  complete: Complete = (m, c) => runtime.completeSimple(m, c),
  retryOpts: Pick<RetryOptions, "maxRetries" | "baseDelayMs" | "sleep"> = {},
  onUsage?: UsageSink,
): (images: ImageContent[], o?: { sessionId?: string }) => Promise<string> {
  const refs = roleRefs(visionRefOrRole);
  const candidates: { ref: ModelRef; model: Model<any> }[] = [];
  let primaryNonImage: ModelRef | undefined;
  let firstErr: unknown;
  for (const ref of refs) {
    try {
      const m = findModel(runtime, ref);
      if (!supportsImages(m)) {
        if (!primaryNonImage && candidates.length === 0) primaryNonImage = ref;
        continue;
      }
      candidates.push({ ref, model: m });
    } catch (e) {
      if (firstErr === undefined) firstErr = e;
    }
  }
  if (candidates.length === 0) {
    if (primaryNonImage) {
      throw new ConfigError(`vision role model ${primaryNonImage.provider}/${primaryNonImage.model} cannot see images`);
    }
    throw firstErr instanceof Error ? firstErr : new Error(String(firstErr ?? "no vision model"));
  }
  return async (images, o) => {
    const parts: string[] = [];
    for (const [i, image] of images.entries()) {
      let lastErr: unknown;
      let described: string | undefined;
      for (const [idx, { ref, model }] of candidates.entries()) {
        try {
          const msg = await retryWithBackoff(
            async () => {
              const res = await complete(model, {
                systemPrompt: SYSTEM_PROMPT,
                messages: [{ role: "user", content: [image], timestamp: Date.now() }],
              });
              if (res.usage) {
                onUsage?.({
                  provider: res.provider ?? model.provider,
                  model: res.model ?? model.id,
                  source: "vision",
                  role: "vision",
                  sessionId: o?.sessionId ?? null,
                  usage: res.usage,
                  modelPricing: model,
                });
              }
              if (res.stopReason === "error" || res.stopReason === "aborted") {
                throw new Error(res.errorMessage ?? `vision model ${res.stopReason}`);
              }
              return res;
            },
            {
              ...retryOpts,
              onRetry: (attempt, maxRetries, delayMs, message) => {
                log.warn(`retrying vision model ${ref.provider}/${ref.model} (${attempt}/${maxRetries}) in ${delayMs}ms: ${message}`, "vision");
              },
            },
          );
          described = msg.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("").trim();
          break;
        } catch (e) {
          lastErr = e;
          if (idx + 1 < candidates.length) {
            log.warn(`vision model ${ref.provider}/${ref.model} failed (${e instanceof Error ? e.message : String(e)}); trying fallback`, "vision");
          }
        }
      }
      if (described === undefined) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
      parts.push(`[Image ${i + 1}: ${described}]`);
    }
    return parts.join("\n");
  };
}
