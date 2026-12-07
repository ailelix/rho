import { afterEach, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import { synthesize, transcribe } from "../../src/speech/client.ts";
import type { SttConfig, TtsConfig } from "../../src/speech/config.ts";

let server: Server<undefined> | null = null;

afterEach(() => {
  server?.stop(true);
  server = null;
});

function serve(handler: (req: Request) => Response | Promise<Response>): string {
  server = Bun.serve({ port: 0, fetch: handler });
  return `http://127.0.0.1:${server.port}`;
}

const sampleAudio = { bytes: new Uint8Array([1, 2, 3, 4]), name: "voice.ogg", mimeType: "audio/ogg" };

describe("speech client", () => {
  test("openai transcribe sends multipart and reads text", async () => {
    const seen: {
      path?: string;
      auth?: string | null;
      model?: FormDataEntryValue | null;
      lang?: FormDataEntryValue | null;
      fileName?: string;
      bytes?: Uint8Array;
    } = {};

    const base = serve(async (req) => {
      seen.path = new URL(req.url).pathname;
      seen.auth = req.headers.get("authorization");
      const form = await req.formData();
      seen.model = form.get("model");
      seen.lang = form.get("language");
      const file = form.get("file");
      if (file instanceof File) {
        seen.fileName = file.name;
        seen.bytes = new Uint8Array(await file.arrayBuffer());
      }
      return Response.json({ text: "你好" });
    });

    const cfg: SttConfig = {
      provider: "openai",
      baseUrl: `${base}/v1`,
      model: "whisper-large-v3",
      language: "zh",
      apiKey: "stt-key",
      timeoutMs: 5000,
    };
    const text = await transcribe(cfg, sampleAudio);
    expect(text).toBe("你好");
    expect(seen.path).toBe("/v1/audio/transcriptions");
    expect(seen.auth).toBe("Bearer stt-key");
    expect(seen.model).toBe("whisper-large-v3");
    expect(seen.lang).toBe("zh");
    expect(seen.fileName).toBe("voice.ogg");
    expect(seen.bytes).toEqual(sampleAudio.bytes);
  });

  test("elevenlabs transcribe uses xi-api-key and model_id", async () => {
    const seen: {
      path?: string;
      key?: string | null;
      modelId?: FormDataEntryValue | null;
      langCode?: FormDataEntryValue | null;
      hasFile?: boolean;
    } = {};

    const base = serve(async (req) => {
      seen.path = new URL(req.url).pathname;
      seen.key = req.headers.get("xi-api-key");
      const form = await req.formData();
      seen.modelId = form.get("model_id");
      seen.langCode = form.get("language_code");
      seen.hasFile = form.get("file") instanceof File;
      return Response.json({ text: "hello there" });
    });

    const cfg: SttConfig = {
      provider: "elevenlabs",
      baseUrl: base,
      model: "scribe_v2",
      language: "en",
      apiKey: "el-key",
      timeoutMs: 5000,
    };
    const text = await transcribe(cfg, sampleAudio);
    expect(text).toBe("hello there");
    expect(seen.path).toBe("/v1/speech-to-text");
    expect(seen.key).toBe("el-key");
    expect(seen.modelId).toBe("scribe_v2");
    expect(seen.langCode).toBe("en");
    expect(seen.hasFile).toBe(true);
  });

  test("transcribe fails on 200 without text or with non-JSON", async () => {
    let mode: "empty" | "missing" | "nonjson" = "missing";
    const base = serve(() => {
      if (mode === "nonjson") return new Response("<html>oops</html>", { status: 200 });
      if (mode === "empty") return Response.json({ text: "   " });
      return Response.json({ ok: true });
    });
    const cfg: SttConfig = { provider: "openai", baseUrl: base, model: "w", timeoutMs: 5000 };

    await expect(transcribe(cfg, sampleAudio)).rejects.toThrow("no transcript in the response");
    mode = "empty";
    await expect(transcribe(cfg, sampleAudio)).rejects.toThrow("no transcript in the response");
    mode = "nonjson";
    await expect(transcribe(cfg, sampleAudio)).rejects.toThrow();
  });

  test("transcribe fails on 500", async () => {
    const base = serve(() => new Response("server exploded", { status: 500 }));
    const cfg: SttConfig = { provider: "openai", baseUrl: base, model: "w", timeoutMs: 5000 };
    await expect(transcribe(cfg, sampleAudio)).rejects.toThrow(/^500 server exploded/);
  });

  test("transcribe times out", async () => {
    const base = serve(async () => {
      await Bun.sleep(200);
      return Response.json({ text: "late" });
    });
    const cfg: SttConfig = { provider: "openai", baseUrl: base, model: "w", timeoutMs: 50 };
    await expect(transcribe(cfg, sampleAudio)).rejects.toThrow(/timed out/);
  });

  test("openai synthesize body", async () => {
    const seen: { path?: string; auth?: string | null; body?: Record<string, unknown> } = {};
    const audioOut = new Uint8Array([79, 103, 103, 83, 1, 2, 3]);

    const base = serve(async (req) => {
      seen.path = new URL(req.url).pathname;
      seen.auth = req.headers.get("authorization");
      seen.body = (await req.json()) as Record<string, unknown>;
      return new Response(audioOut, { headers: { "content-type": "audio/ogg" } });
    });

    const cfg: TtsConfig = {
      provider: "openai",
      baseUrl: `${base}/v1`,
      model: "indextts-2",
      voice: "felix",
      extra: { input: "x", model: "evil", response_format: "mp3", emo_text: "平静" },
      apiKey: "tts-key",
      timeoutMs: 5000,
      maxChars: 2000,
    };
    const bytes = await synthesize(cfg, "你好");
    expect(seen.path).toBe("/v1/audio/speech");
    expect(seen.auth).toBe("Bearer tts-key");
    expect(seen.body).toEqual({
      model: "indextts-2",
      voice: "felix",
      input: "你好",
      response_format: "opus",
      emo_text: "平静",
    });
    expect(bytes).toEqual(audioOut);
  });

  test("elevenlabs synthesize path and query", async () => {
    const seen: { url?: string; key?: string | null; body?: Record<string, unknown> } = {};
    const audioOut = new Uint8Array([9, 8, 7]);

    const base = serve(async (req) => {
      const u = new URL(req.url);
      seen.url = `${u.pathname}${u.search}`;
      seen.key = req.headers.get("xi-api-key");
      seen.body = (await req.json()) as Record<string, unknown>;
      return new Response(audioOut);
    });

    const cfg: TtsConfig = {
      provider: "elevenlabs",
      baseUrl: base,
      model: "eleven_multilingual_v2",
      voice: "v123",
      extra: { text: "wrong", model_id: "wrong", stability: 0.5 },
      apiKey: "el-key",
      timeoutMs: 5000,
      maxChars: 2000,
    };
    const bytes = await synthesize(cfg, "speak this");
    expect(seen.url).toBe("/v1/text-to-speech/v123?output_format=opus_48000_64");
    expect(seen.key).toBe("el-key");
    expect(seen.body).toEqual({
      text: "speak this",
      model_id: "eleven_multilingual_v2",
      stability: 0.5,
    });
    expect(bytes).toEqual(audioOut);
  });
});
