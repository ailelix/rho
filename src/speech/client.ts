import type { SpeechProvider, SttConfig, TtsConfig } from "./config.ts";

function authHeaders(provider: SpeechProvider, apiKey?: string): Record<string, string> {
  if (!apiKey) return {};
  return provider === "elevenlabs" ? { "xi-api-key": apiKey } : { Authorization: `Bearer ${apiKey}` };
}

function formatSeconds(ms: number): string {
  const s = ms / 1000;
  return Number.isInteger(s) ? String(s) : String(Number(s.toFixed(2)));
}

async function postAndCheck<T>(
  url: string,
  timeoutMs: number,
  init: RequestInit,
  read: (res: Response) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  try {
    const res = await fetch(url, { ...init, method: "POST", signal: combined });
    if (!res.ok) {
      const snippet = (await res.text()).slice(0, 200).trim();
      throw new Error(snippet ? `${res.status} ${snippet}` : String(res.status));
    }
    return await read(res);
  } catch (err) {
    if (timeoutSignal.aborted && !signal?.aborted) {
      throw new Error(`timed out after ${formatSeconds(timeoutMs)}s`);
    }
    throw err instanceof Error ? err : new Error(String(err));
  }
}

/** Transcribes a voice message using an OpenAI-compatible or ElevenLabs STT endpoint. */
export async function transcribe(
  cfg: SttConfig,
  audio: { bytes: Uint8Array; name: string; mimeType?: string },
  signal?: AbortSignal,
): Promise<string> {
  const base = cfg.baseUrl.replace(/\/+$/, "");
  const form = new FormData();
  form.append("file", new Blob([audio.bytes as BlobPart], { type: audio.mimeType ?? "application/octet-stream" }), audio.name);

  let url: string;
  if (cfg.provider === "elevenlabs") {
    url = `${base}/v1/speech-to-text`;
    form.append("model_id", cfg.model);
    if (cfg.language) form.append("language_code", cfg.language);
  } else {
    url = `${base}/audio/transcriptions`;
    form.append("model", cfg.model);
    if (cfg.language) form.append("language", cfg.language);
  }

  return postAndCheck(
    url,
    cfg.timeoutMs,
    { headers: authHeaders(cfg.provider, cfg.apiKey), body: form },
    async (res) => {
      let data: unknown;
      try {
        data = await res.json();
      } catch {
        throw new Error("invalid JSON in the response");
      }
      const text = typeof data === "object" && data !== null && "text" in data
        ? (data as { text?: unknown }).text
        : undefined;
      if (typeof text !== "string" || text.trim() === "") {
        throw new Error("no transcript in the response");
      }
      return text.trim();
    },
    signal,
  );
}

/** Synthesizes `text` into Ogg/Opus bytes using an OpenAI-compatible or ElevenLabs TTS endpoint. */
export async function synthesize(cfg: TtsConfig, text: string, signal?: AbortSignal): Promise<Uint8Array> {
  const base = cfg.baseUrl.replace(/\/+$/, "");
  const url = cfg.provider === "elevenlabs"
    ? `${base}/v1/text-to-speech/${encodeURIComponent(cfg.voice)}?output_format=opus_48000_64`
    : `${base}/audio/speech`;
  const body = cfg.provider === "elevenlabs"
    ? { ...cfg.extra, text, model_id: cfg.model }
    : { ...cfg.extra, model: cfg.model, voice: cfg.voice, input: text, response_format: "opus" };

  return postAndCheck(
    url,
    cfg.timeoutMs,
    {
      headers: { ...authHeaders(cfg.provider, cfg.apiKey), "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    async (res) => new Uint8Array(await res.arrayBuffer()),
    signal,
  );
}
