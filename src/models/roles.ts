import { ConfigError, parseConfig, type RhoConfig, type RoleSpec } from "../config/load.ts";
import { parseModelRef, type ModelRef } from "./ref.ts";

export const KNOWN_ROLES = ["default", "smol", "vision", "compact", "title", "cron", "reflect", "memory", "approval", "plan"] as const;
export interface ResolvedRole { primary: ModelRef; fallback: ModelRef[] }

const isKnown = (n: string) => (KNOWN_ROLES as readonly string[]).includes(n);

export interface ResolveRolesOptions {
  /** When true, `roles.approval` holds a decision model ref (not a chat model) and cannot use or be referenced via `@role`. */
  approvalDecision?: boolean;
}

export function resolveRoles(roles: Record<string, RoleSpec>, opts?: ResolveRolesOptions): Map<string, ResolvedRole | null> {
  if (!roles.default) throw new ConfigError("roles.default is required");
  // Every unset role falls back to default, so it is where a model is actually named.
  const defaultRef = [roles.default.model, ...roles.default.fallback].find((s) => s.startsWith("@"));
  if (defaultRef) throw new ConfigError(`roles.default must name a model (provider/model), not reference another role (${defaultRef})`);
  for (const name of Object.keys(roles))
    if (!isKnown(name)) throw new ConfigError(`roles.${name}: unknown role (known: ${KNOWN_ROLES.join(", ")})`);

  if (opts?.approvalDecision) {
    const approvalSpec = roles.approval;
    if (!approvalSpec) {
      throw new ConfigError("roles.approval is required when experimental.approval_decision is true");
    }
    if (approvalSpec.model.startsWith("@") || approvalSpec.fallback.some((f) => f.startsWith("@"))) {
      throw new ConfigError("roles.approval cannot use @role references when experimental.approval_decision is true");
    }
    for (const [name, spec] of Object.entries(roles)) {
      if (name === "approval") continue;
      if (spec.model === "@approval" || spec.fallback.includes("@approval")) {
        throw new ConfigError(`roles.${name} cannot reference @approval when experimental.approval_decision is true`);
      }
    }
  }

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

/**
 * Parses the rendered config with the real loader and resolves its roles, so `rho serve` never meets a config
 * that cannot be loaded. A bot token the owner has not set yet does not stop it: the loader leaves the token out,
 * and serve still refuses to start without the real one.
 */
export function validateConfig(text: string, env: Record<string, string | undefined>, configFile: string): RhoConfig {
  const cfg = parseConfig(text, env, configFile);
  // role cycles, unknown roles, and experimental.approval_decision rules are checked here, not by the parser
  resolveRoles(cfg.roles, { approvalDecision: cfg.experimental.approvalDecision });
  return cfg;
}

/**
 * resolveRoles gives every unset role the same object as the role it falls back to. A live config change updates
 * role objects in place (holders such as the Router keep a reference), so each name needs an object of its own;
 * otherwise setting one role would change every role sharing it.
 */
export function unaliasRoles(roles: Map<string, ResolvedRole | null>): Map<string, ResolvedRole | null> {
  return new Map([...roles].map(([name, r]) => [name, r && { ...r, fallback: [...r.fallback] }]));
}
