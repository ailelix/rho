import { ConfigError, type RoleSpec } from "../config/load.ts";
import { parseModelRef, type ModelRef } from "./ref.ts";

export const KNOWN_ROLES = ["default", "smol", "vision", "compact", "title", "cron", "reflect", "memory", "approval", "plan"] as const;
export interface ResolvedRole { primary: ModelRef; fallback: ModelRef[] }

const isKnown = (n: string) => (KNOWN_ROLES as readonly string[]).includes(n);

export function resolveRoles(roles: Record<string, RoleSpec>): Map<string, ResolvedRole | null> {
  if (!roles.default) throw new ConfigError("roles.default is required");
  for (const name of Object.keys(roles))
    if (!isKnown(name)) throw new ConfigError(`roles.${name}: unknown role (known: ${KNOWN_ROLES.join(", ")})`);

  const done = new Map<string, ResolvedRole | null>();

  function resolve(name: string, visiting: string[]): ResolvedRole | null {
    if (done.has(name)) return done.get(name)!;
    if (visiting.includes(name)) throw new ConfigError(`roles: reference cycle ${[...visiting, name].join(" -> ")}`);
    const spec = roles[name];
    let out: ResolvedRole | null;
    if (!spec) {
      out = name === "default" ? null : name === "reflect" ? null : resolve("default", [...visiting, name]);
    } else {
      const path = [...visiting, name];
      const expand = (s: string): ModelRef[] => {
        if (!s.startsWith("@")) {
          try {
            return [parseModelRef(s)];
          } catch (e) {
            if (e instanceof ConfigError) throw new ConfigError(`roles.${name}: ${e.message}`);
            throw e;
          }
        }
        const target = s.slice(1);
        if (!isKnown(target)) throw new ConfigError(`roles.${name} references unknown role ${s}`);
        const r = resolve(target, path);
        if (!r) throw new ConfigError(`roles.${name} references ${s}, which is off`);
        return [r.primary, ...r.fallback];
      };
      const [primary, ...inherited] = expand(spec.model);
      out = { primary: primary!, fallback: [...inherited, ...spec.fallback.flatMap(expand)] };
    }
    done.set(name, out);
    return out;
  }

  const result = new Map<string, ResolvedRole | null>();
  for (const name of KNOWN_ROLES) result.set(name, resolve(name, []));
  return result;
}
