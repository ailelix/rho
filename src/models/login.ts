/**
 * Provider login for the wizard: pi's own flow (`ModelRuntime.login`) driven through a prompt surface rho
 * supplies. Tests script the prompts; `rho setup` supplies clack; neither path reimplements a provider's
 * OAuth dance.
 */
import type { AuthEvent, AuthInteraction, AuthPrompt, AuthType } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

export type CancelReason = "skip" | "quit";

/** The prompt surface the wizard needs. `undefined` from any prompt means the owner cancelled. */
export interface Prompts {
  select(o: { message: string; options: { value: string; label: string; hint?: string }[]; initial?: string }): Promise<string | undefined>;
  multiselect?(o: { message: string; options: { value: string; label: string; hint?: string }[]; initial?: string[]; required?: boolean }): Promise<string[] | undefined>;
  /** A select you filter by typing: for lists too long to scroll, such as a provider's models. */
  autocomplete(o: { message: string; options: { value: string; label: string; hint?: string }[]; initial?: string }): Promise<string | undefined>;
  text(o: { message: string; placeholder?: string; initial?: string; validate?(v: string): string | undefined }): Promise<string | undefined>;
  secret(o: { message: string; placeholder?: string; validate?(v: string): string | undefined }): Promise<string | undefined>;
  info(line: string): void;
  note(line: string): void;
  confirm(o: { message: string; initial?: boolean }): Promise<boolean | undefined>;
  /** Why the most recent cancelled prompt returned `undefined` (`skip` for Esc, `quit` for Ctrl+C). Defaults to `quit`. */
  cancelReason?(): CancelReason;
}

export type LoginResult = "ok" | "cancelled" | "no-login" | "failed";

/** A cancelled prompt is how the owner leaves a login: pi's flow sees an aborted signal. */
class Cancelled extends Error {}

function raceAbort<T>(promise: Promise<T>, ...signals: (AbortSignal | undefined)[]): Promise<T> {
  const active = signals.filter((s): s is AbortSignal => s !== undefined);
  if (!active.length) return promise;
  if (active.some((s) => s.aborted)) return Promise.reject(new Cancelled("cancelled"));
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      for (const s of active) s.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new Cancelled("cancelled"));
    };
    for (const s of active) s.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => { cleanup(); resolve(v); },
      (e) => { cleanup(); reject(e); },
    );
  });
}

/** pi's `AuthInteraction` over `Prompts`: prompts map one to one, events are printed. */
export function interaction(p: Prompts, signal?: AbortSignal): AuthInteraction {
  return {
    ...(signal ? { signal } : {}),
    async prompt(prompt: AuthPrompt): Promise<string> {
      const perPrompt = prompt.signal;
      if (perPrompt?.aborted === true || signal?.aborted === true) throw new Cancelled("cancelled");
      const message = prompt.message;
      let ask: Promise<string | undefined>;
      switch (prompt.type) {
        case "select":
          ask = p.select({ message, options: prompt.options.map((o) => ({ value: o.id, label: o.label, ...(o.description ? { hint: o.description } : {}) })) });
          break;
        case "secret":
          ask = p.secret({ message, ...(prompt.placeholder ? { placeholder: prompt.placeholder } : {}) });
          break;
        case "text":
        case "manual_code":
          ask = p.text({ message, ...(prompt.placeholder ? { placeholder: prompt.placeholder } : {}) });
          break;
      }
      const answer = await raceAbort(ask, signal, perPrompt);
      // A cancelled prompt aborts pi's flow rather than answering it with an empty string.
      if (answer === undefined || answer === "") throw new Cancelled("cancelled");
      return answer;
    },
    notify(event: AuthEvent): void {
      p.info(eventText(event));
    },
  };
}

function eventText(e: AuthEvent): string {
  switch (e.type) {
    case "info":
      return e.links?.length ? `${e.message} ${e.links.map((l) => l.label ?? l.url).join(", ")}` : e.message;
    case "auth_url":
      return e.instructions ? `Open ${e.url}\n${e.instructions}` : `Open ${e.url}`;
    case "device_code":
      return `Enter code ${e.userCode} at ${e.verificationUri}${e.expiresInSeconds ? ` (expires in ${Math.round(e.expiresInSeconds / 60)} min)` : ""}`;
    case "progress":
      return e.message;
  }
}

/** The auth kinds a provider offers, in the order the wizard asks about them. */
export function authTypesOf(runtime: ModelRuntime, provider: string): AuthType[] {
  const p = runtime.getProvider(provider);
  if (!p) return [];
  const types: AuthType[] = [];
  if (p.auth.oauth) types.push("oauth");
  if (p.auth.apiKey?.login) types.push("api_key");
  return types;
}

/**
 * Logs in through pi. Never throws: a provider without an interactive flow gives `"no-login"`, a cancelled
 * prompt gives `"cancelled"`, and a failure gives `"failed"` with pi's reason in a note. pi writes the credential
 * only when the flow succeeds, so a failed or cancelled attempt leaves the previous one untouched.
 */
export async function loginProvider(o: {
  runtime: ModelRuntime;
  provider: string;
  prompts: Prompts;
  signal?: AbortSignal;
}): Promise<LoginResult> {
  const types = authTypesOf(o.runtime, o.provider);
  if (!types.length) return "no-login";
  try {
    // Both kinds available: the owner chooses; one kind: it is used as is.
    let type: AuthType;
    if (types.length === 1) {
      type = types[0]!;
    } else {
      const chosen = await raceAbort(
        o.prompts.select({
          message: `How should rho log in to ${o.provider}?`,
          options: types.map((t) => ({ value: t, label: t === "oauth" ? "Sign in in the browser" : "An API key" })),
        }),
        o.signal,
      );
      if (chosen === undefined) throw new Cancelled("cancelled");
      type = chosen as AuthType;
    }
    await o.runtime.login(o.provider, type, interaction(o.prompts, o.signal), { agentName: "rho" });
    return "ok";
  } catch (e) {
    if (e instanceof Cancelled) return "cancelled";
    o.prompts.note(`Login for ${o.provider} failed: ${e instanceof Error ? e.message : String(e)}`);
    return "failed";
  }
}
