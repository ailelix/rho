import { randomUUID } from "node:crypto";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { authTypesOf, loginProvider, type Prompts } from "../models/login.ts";

export interface OAuthPromptView {
  promptId: string;
  kind: "select" | "text" | "secret" | "confirm";
  message: string;
  options?: { value: string; label: string }[];
}

export interface OAuthEventView {
  kind: "info" | "note";
  text: string;
}

export interface OAuthSessionState {
  id: string;
  provider: string;
  status: "running" | "waiting" | "done" | "error" | "cancelled";
  events: OAuthEventView[];
  pendingPrompt?: OAuthPromptView;
  error?: string;
}

interface InternalSession {
  state: OAuthSessionState;
  ac: AbortController;
  resolvePrompt?: (value: unknown) => void;
}

/** Coordinates interactive `loginProvider` flows over REST polling for WebUI settings. */
export class OAuthCoordinator {
  private readonly sessions = new Map<string, InternalSession>();

  start(runtime: ModelRuntime, provider: string): OAuthSessionState | { error: string } {
    if (!authTypesOf(runtime, provider).length) {
      return { error: `Provider "${provider}" does not have an interactive login flow` };
    }
    const id = randomUUID();
    const ac = new AbortController();
    const entry: InternalSession = {
      state: {
        id,
        provider,
        status: "running",
        events: [],
      },
      ac,
    };
    this.sessions.set(id, entry);
    while (this.sessions.size > 20) {
      const oldest = this.sessions.keys().next().value;
      if (!oldest) break;
      const old = this.sessions.get(oldest);
      old?.ac.abort();
      this.sessions.delete(oldest);
    }

    const ask = <T>(view: Omit<OAuthPromptView, "promptId">): Promise<T | undefined> =>
      new Promise((resolve) => {
        if (ac.signal.aborted) {
          resolve(undefined);
          return;
        }
        const promptId = randomUUID();
        entry.state.pendingPrompt = { promptId, ...view };
        entry.state.status = "waiting";
        const settle = (val: unknown) => {
          ac.signal.removeEventListener("abort", onAbort);
          delete entry.state.pendingPrompt;
          entry.resolvePrompt = undefined;
          entry.state.status = "running";
          resolve(val as T | undefined);
        };
        const onAbort = () => settle(undefined);
        ac.signal.addEventListener("abort", onAbort, { once: true });
        entry.resolvePrompt = settle;
      });

    const prompts: Prompts = {
      select: (o) =>
        ask<string>({
          kind: "select",
          message: o.message,
          options: o.options.map((opt) => ({ value: opt.value, label: opt.label })),
        }),
      autocomplete: (o) =>
        ask<string>({
          kind: "select",
          message: o.message,
          options: o.options.map((opt) => ({ value: opt.value, label: opt.label })),
        }),
      text: (o) => ask<string>({ kind: "text", message: o.message }),
      secret: (o) => ask<string>({ kind: "secret", message: o.message }),
      confirm: (o) => ask<boolean>({ kind: "confirm", message: o.message }),
      info: (line) => {
        entry.state.events.push({ kind: "info", text: line });
      },
      note: (line) => {
        entry.state.events.push({ kind: "note", text: line });
      },
    };

    void loginProvider({ runtime, provider, prompts, signal: ac.signal })
      .then((res) => {
        delete entry.state.pendingPrompt;
        entry.resolvePrompt = undefined;
        if (res === "ok") {
          entry.state.status = "done";
        } else if (res === "cancelled") {
          entry.state.status = "cancelled";
        } else {
          entry.state.status = "error";
          entry.state.error = entry.state.events.findLast((e) => e.kind === "note")?.text || "Login failed";
        }
      })
      .catch((e) => {
        delete entry.state.pendingPrompt;
        entry.resolvePrompt = undefined;
        entry.state.status = "error";
        entry.state.error = e instanceof Error ? e.message : String(e);
      });

    return this.snapshot(entry.state);
  }

  get(id: string): OAuthSessionState | undefined {
    const entry = this.sessions.get(id);
    return entry ? this.snapshot(entry.state) : undefined;
  }

  answer(id: string, promptId: string, opts: { value?: unknown; cancel?: boolean }): boolean {
    const entry = this.sessions.get(id);
    if (!entry || entry.state.pendingPrompt?.promptId !== promptId || !entry.resolvePrompt) {
      return false;
    }
    if (opts.cancel) {
      entry.ac.abort();
      entry.resolvePrompt?.(undefined);
      return true;
    }
    entry.resolvePrompt(opts.value);
    return true;
  }

  private snapshot(s: OAuthSessionState): OAuthSessionState {
    return {
      id: s.id,
      provider: s.provider,
      status: s.status,
      events: [...s.events],
      ...(s.pendingPrompt ? { pendingPrompt: { ...s.pendingPrompt } } : {}),
      ...(s.error ? { error: s.error } : {}),
    };
  }
}
