/**
 * The one module that imports `@clack/prompts`: the wizard's prompt surface, as a terminal.
 * `scripts/check-pi.ts` fails the build if anything else imports it.
 */
import * as clack from "@clack/prompts";
import type { Prompts } from "./login.ts";

/** clack's `validate` returns a string for a problem and undefined for none; the wizard's has the same shape. */
const validator = (validate?: (v: string) => string | undefined) =>
  validate ? (v: string | undefined) => validate(v ?? "") : undefined;

/** A cancelled prompt is `undefined` to the wizard; clack says so with its cancel symbol. */
const cancelled = (v: unknown): boolean => v === undefined || clack.isCancel(v);

export function clackPrompts(): Prompts {
  return {
    async select(o) {
      const v = await clack.select({
        message: o.message,
        options: o.options.map((x) => ({ value: x.value, label: x.label, ...(x.hint ? { hint: x.hint } : {}) })),
        ...(o.initial !== undefined ? { initialValue: o.initial } : {}),
      });
      return cancelled(v) ? undefined : String(v);
    },
    async autocomplete(o) {
      const v = await clack.autocomplete({
        message: o.message,
        options: o.options.map((x) => ({ value: x.value, label: x.label, ...(x.hint ? { hint: x.hint } : {}) })),
        maxItems: 10,
        placeholder: "type to filter",
        ...(o.initial !== undefined ? { initialValue: o.initial } : {}),
      });
      return cancelled(v) ? undefined : String(v);
    },
    async text(o) {
      const v = await clack.text({
        message: o.message,
        ...(o.placeholder ? { placeholder: o.placeholder } : {}),
        ...(o.initial !== undefined ? { initialValue: o.initial } : {}),
        ...(o.validate ? { validate: validator(o.validate) } : {}),
      });
      return cancelled(v) ? undefined : String(v);
    },
    async secret(o) {
      const v = await clack.password({
        message: o.message,
        ...(o.validate ? { validate: validator(o.validate) } : {}),
      });
      return cancelled(v) ? undefined : String(v);
    },
    info(line) { clack.log.info(line); },
    note(line) { clack.log.warn(line); },
    async confirm(o) {
      const v = await clack.confirm({ message: o.message, ...(o.initial !== undefined ? { initialValue: o.initial } : {}) });
      return cancelled(v) ? undefined : v === true;
    },
  };
}
