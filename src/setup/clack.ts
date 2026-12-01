/**
 * The one module that imports `@clack/prompts`: the wizard's prompt surface, as a terminal.
 * `scripts/check-pi.ts` fails the build if anything else imports it.
 */
import * as clack from "@clack/prompts";
import type { Readable, Writable } from "node:stream";
import type { CancelReason, Prompts } from "../models/login.ts";

export interface ClackIo {
  input?: Readable;
  output?: Writable;
}

/** clack's `validate` returns a string for a problem and undefined for none; the wizard's has the same shape. */
const validator = (validate?: (v: string) => string | undefined) =>
  validate ? (v: string | undefined) => validate(v ?? "") : undefined;

/** A cancelled prompt is `undefined` to the wizard; clack says so with its cancel symbol. */
const cancelled = (v: unknown): boolean => v === undefined || clack.isCancel(v);

export function clackPrompts(io: ClackIo = {}): Prompts {
  const input = io.input ?? process.stdin;
  const output = io.output ?? process.stdout;
  let reason: CancelReason = "quit";

  // clack 1.9 returns CANCEL_SYMBOL for both Esc and Ctrl+C; watch raw keypresses on `input` during each
  // prompt (after clack's own readline/emitKeypressEvents attaches, so ANSI sequences like arrows are already decoded)
  // to tell a bare Esc apart from Ctrl+C.
  async function track<T>(run: () => Promise<T>): Promise<T> {
    const last = { kind: "other" as "escape" | "other" };
    const onKey = (_str: string | undefined, key: { name?: string } | undefined) => {
      last.kind = key?.name === "escape" ? "escape" : "other";
    };
    input.on("keypress", onKey);
    try {
      const v = await run();
      reason = cancelled(v) ? (last.kind === "escape" ? "skip" : "quit") : "quit";
      return v;
    } finally {
      input.off("keypress", onKey);
    }
  }

  return {
    cancelReason: () => reason,
    async select(o) {
      const v = await track(() => clack.select({
        message: o.message,
        options: o.options.map((x) => ({ value: x.value, label: x.label, ...(x.hint ? { hint: x.hint } : {}) })),
        ...(o.initial !== undefined ? { initialValue: o.initial } : {}),
        input,
        output,
      }));
      return cancelled(v) ? undefined : String(v);
    },
    async multiselect(o) {
      const v = await track(() => clack.multiselect({
        message: o.message,
        options: o.options.map((x) => ({ value: x.value, label: x.label, ...(x.hint ? { hint: x.hint } : {}) })),
        ...(o.initial !== undefined ? { initialValues: o.initial } : {}),
        required: o.required ?? false,
        input,
        output,
      }));
      return cancelled(v) ? undefined : (v as unknown[]).map(String);
    },
    async autocomplete(o) {
      const v = await track(() => clack.autocomplete({
        message: o.message,
        options: o.options.map((x) => ({ value: x.value, label: x.label, ...(x.hint ? { hint: x.hint } : {}) })),
        maxItems: 10,
        placeholder: "type to filter",
        ...(o.initial !== undefined ? { initialValue: o.initial } : {}),
        input,
        output,
      }));
      return cancelled(v) ? undefined : String(v);
    },
    async text(o) {
      const v = await track(() => clack.text({
        message: o.message,
        ...(o.placeholder ? { placeholder: o.placeholder } : {}),
        ...(o.initial !== undefined ? { initialValue: o.initial } : {}),
        ...(o.validate ? { validate: validator(o.validate) } : {}),
        input,
        output,
      }));
      return cancelled(v) ? undefined : String(v);
    },
    async secret(o) {
      const v = await track(() => clack.password({
        message: o.message,
        ...(o.validate ? { validate: validator(o.validate) } : {}),
        input,
        output,
      }));
      return cancelled(v) ? undefined : String(v);
    },
    info(line) { clack.log.info(line, { output }); },
    note(line) { clack.log.warn(line, { output }); },
    async confirm(o) {
      const v = await track(() => clack.confirm({
        message: o.message,
        ...(o.initial !== undefined ? { initialValue: o.initial } : {}),
        input,
        output,
      }));
      return cancelled(v) ? undefined : v === true;
    },
  };
}
