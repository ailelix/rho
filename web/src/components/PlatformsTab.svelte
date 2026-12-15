<script lang="ts">
  import { untrack } from "svelte";
  import { copyText } from "../lib/clipboard.ts";
  import { i18n } from "../lib/i18n.svelte.ts";
  import { slackManifestJson } from "../../../src/platforms/slack/manifest.ts";
  import type { PlatformsSnapshot, SettingsSnapshot } from "../../../src/web/settings.ts";

  interface Props {
    snapshot: SettingsSnapshot;
    saving: boolean;
    onSave: (payload: Record<string, unknown>) => Promise<void>;
  }

  let { snapshot, saving, onSave }: Props = $props();

  type FieldKind = "text" | "list" | "token" | "number";
  interface FieldSpec {
    key: string;
    labelKey: string;
    kind: FieldKind;
    placeholderKey?: string;
    placeholder?: string;
    hasSecretKey?: string;
  }

  interface PlatformSpec {
    id: keyof PlatformsSnapshot;
    label: string;
    fields: FieldSpec[];
    defaults: () => Record<string, string | boolean>;
  }

  const PLATFORMS: PlatformSpec[] = [
    {
      id: "discord",
      label: "Discord",
      fields: [
        { key: "ownerId", labelKey: "app.settings.platforms.ownerId", kind: "text", placeholder: "123456789012345678" },
        { key: "channels", labelKey: "app.settings.platforms.channels", kind: "list", placeholder: "111, 222" },
        { key: "homeChannel", labelKey: "app.settings.platforms.homeChannel", kind: "text", placeholderKey: "app.settings.platforms.homeChannelHint" },
        { key: "tokenEnv", labelKey: "app.settings.platforms.tokenEnv", kind: "text", placeholder: "DISCORD_BOT_TOKEN" },
        { key: "tokenValue", labelKey: "app.settings.platforms.tokenValue", kind: "token", hasSecretKey: "hasToken" },
      ],
      defaults: () => ({
        enabled: true,
        ownerId: "",
        channels: "",
        homeChannel: "",
        tokenEnv: "DISCORD_BOT_TOKEN",
        tokenValue: "",
      }),
    },
    {
      id: "telegram",
      label: "Telegram",
      fields: [
        { key: "ownerId", labelKey: "app.settings.platforms.ownerId", kind: "text", placeholder: "123456789" },
        { key: "chats", labelKey: "app.settings.platforms.chats", kind: "list", placeholder: "-1001234567890" },
        { key: "homeChannel", labelKey: "app.settings.platforms.homeChannel", kind: "text", placeholderKey: "app.settings.platforms.homeChannelHint" },
        { key: "tokenEnv", labelKey: "app.settings.platforms.tokenEnv", kind: "text", placeholder: "TELEGRAM_BOT_TOKEN" },
        { key: "tokenValue", labelKey: "app.settings.platforms.tokenValue", kind: "token", hasSecretKey: "hasToken" },
      ],
      defaults: () => ({
        enabled: true,
        ownerId: "",
        chats: "",
        homeChannel: "dm",
        tokenEnv: "TELEGRAM_BOT_TOKEN",
        tokenValue: "",
      }),
    },
    {
      id: "slack",
      label: "Slack",
      fields: [
        { key: "ownerId", labelKey: "app.settings.platforms.ownerId", kind: "text", placeholder: "U01234567" },
        { key: "channels", labelKey: "app.settings.platforms.channels", kind: "list", placeholder: "C01234567" },
        { key: "homeChannel", labelKey: "app.settings.platforms.homeChannel", kind: "text", placeholderKey: "app.settings.platforms.homeChannelHint" },
        { key: "botTokenEnv", labelKey: "app.settings.platforms.botTokenEnv", kind: "text", placeholder: "SLACK_BOT_TOKEN" },
        { key: "botTokenValue", labelKey: "app.settings.platforms.botTokenValue", kind: "token", hasSecretKey: "hasBotToken" },
        { key: "appTokenEnv", labelKey: "app.settings.platforms.appTokenEnv", kind: "text", placeholder: "SLACK_APP_TOKEN" },
        { key: "appTokenValue", labelKey: "app.settings.platforms.appTokenValue", kind: "token", hasSecretKey: "hasAppToken" },
      ],
      defaults: () => ({
        enabled: true,
        ownerId: "",
        channels: "",
        homeChannel: "dm",
        botTokenEnv: "SLACK_BOT_TOKEN",
        botTokenValue: "",
        appTokenEnv: "SLACK_APP_TOKEN",
        appTokenValue: "",
      }),
    },
    {
      id: "matrix",
      label: "Matrix",
      fields: [
        { key: "homeserver", labelKey: "app.settings.platforms.homeserver", kind: "text", placeholder: "https://matrix.org" },
        { key: "ownerId", labelKey: "app.settings.platforms.ownerId", kind: "text", placeholder: "@you:matrix.org" },
        { key: "rooms", labelKey: "app.settings.platforms.rooms", kind: "list", placeholder: "!room:matrix.org, #ops:matrix.org" },
        { key: "homeChannel", labelKey: "app.settings.platforms.homeChannel", kind: "text", placeholderKey: "app.settings.platforms.homeChannelHint" },
        { key: "accessTokenEnv", labelKey: "app.settings.platforms.accessTokenEnv", kind: "text", placeholder: "MATRIX_ACCESS_TOKEN" },
        { key: "accessTokenValue", labelKey: "app.settings.platforms.accessTokenValue", kind: "token", hasSecretKey: "hasAccessToken" },
      ],
      defaults: () => ({
        enabled: true,
        homeserver: "",
        ownerId: "",
        rooms: "",
        homeChannel: "dm",
        accessTokenEnv: "MATRIX_ACCESS_TOKEN",
        accessTokenValue: "",
      }),
    },
    {
      id: "qq",
      label: "QQ",
      fields: [
        { key: "appId", labelKey: "app.settings.platforms.appId", kind: "text", placeholder: "102000000" },
        { key: "ownerId", labelKey: "app.settings.platforms.ownerId", kind: "text", placeholderKey: "app.settings.platforms.userOpenidHint" },
        { key: "groupOwnerIds", labelKey: "app.settings.platforms.groupOwnerIds", kind: "list", placeholderKey: "app.settings.platforms.memberOpenidHint" },
        { key: "groups", labelKey: "app.settings.platforms.groups", kind: "list", placeholderKey: "app.settings.platforms.groupOpenidHint" },
        { key: "homeChannel", labelKey: "app.settings.platforms.homeChannel", kind: "text", placeholderKey: "app.settings.platforms.qqHomeChannelHint" },
        { key: "appSecretEnv", labelKey: "app.settings.platforms.appSecretEnv", kind: "text", placeholder: "QQ_APP_SECRET" },
        { key: "appSecretValue", labelKey: "app.settings.platforms.appSecretValue", kind: "token", hasSecretKey: "hasAppSecret" },
      ],
      defaults: () => ({
        enabled: true,
        appId: "",
        ownerId: "",
        groupOwnerIds: "",
        groups: "",
        homeChannel: "dm",
        appSecretEnv: "QQ_APP_SECRET",
        appSecretValue: "",
      }),
    },
    {
      id: "a2a",
      label: "A2A",
      fields: [
        { key: "name", labelKey: "app.settings.a2a.serverName", kind: "text", placeholder: "rho" },
        { key: "description", labelKey: "app.settings.a2a.description", kind: "text" },
        { key: "idleOffloadDays", labelKey: "app.settings.a2a.idleOffloadDays", kind: "number", placeholder: "30" },
        { key: "tokenEnv", labelKey: "app.settings.a2a.tokenEnv", kind: "text", placeholder: "RHO_A2A_TOKEN" },
        { key: "tokenValue", labelKey: "app.settings.a2a.tokenValue", kind: "token", hasSecretKey: "hasToken" },
      ],
      defaults: () => ({
        enabled: true,
        name: "rho",
        description: "rho's personal agent",
        idleOffloadDays: "30",
        tokenEnv: "RHO_A2A_TOKEN",
        tokenValue: "",
      }),
    },
  ];

  const SLACK_MANIFEST = slackManifestJson();
  let manifestCopied = $state(false);

  async function copySlackManifest(): Promise<void> {
    if (!(await copyText(SLACK_MANIFEST))) return;
    manifestCopied = true;
    setTimeout(() => { manifestCopied = false; }, 1800);
  }

  type DraftMap = Partial<Record<keyof PlatformsSnapshot, Record<string, string | boolean>>>;
  let drafts = $state<DraftMap>({});
  let open = $state<Record<string, boolean>>({});

  function buildDraft(spec: PlatformSpec, view: Record<string, unknown> | null): Record<string, string | boolean> | undefined {
    if (!view) return undefined;
    const d: Record<string, string | boolean> = { enabled: Boolean(view.enabled) };
    for (const f of spec.fields) {
      if (f.kind === "token") {
        d[f.key] = "";
      } else if (f.kind === "list") {
        const arr = Array.isArray(view[f.key]) ? (view[f.key] as string[]) : [];
        d[f.key] = arr.join(", ");
      } else if (f.kind === "number") {
        d[f.key] = typeof view[f.key] === "number" ? String(view[f.key]) : "";
      } else {
        d[f.key] = typeof view[f.key] === "string" ? (view[f.key] as string) : "";
      }
    }
    return d;
  }

  // Rebuilt from the saved snapshot only. Reading `open` here made every toggle or "Add" rerun it and drop the
  // draft "Add" had just created, since an unsaved platform has no snapshot view yet.
  $effect(() => {
    const next: DraftMap = {};
    for (const spec of PLATFORMS) {
      const view = snapshot.platforms[spec.id] as Record<string, unknown> | null;
      const d = buildDraft(spec, view);
      if (d) {
        next[spec.id] = d;
        untrack(() => {
          if (!(spec.id in open)) open[spec.id] = true;
        });
      }
    }
    drafts = next;
  });

  function addPlatform(spec: PlatformSpec): void {
    drafts = { ...drafts, [spec.id]: spec.defaults() };
    open = { ...open, [spec.id]: true };
  }

  async function savePlatform(spec: PlatformSpec): Promise<void> {
    const d = drafts[spec.id];
    if (!d) return;
    const body: Record<string, unknown> = { enabled: Boolean(d.enabled) };
    for (const f of spec.fields) {
      const val = String(d[f.key] ?? "");
      if (f.kind === "list") {
        body[f.key] = val.split(",").map((x) => x.trim()).filter(Boolean);
      } else if (f.kind === "token") {
        if (val !== "") body[f.key] = val;
      } else if (f.kind === "number") {
        body[f.key] = Number(val);
      } else {
        body[f.key] = val.trim();
      }
    }
    await onSave({ [spec.id]: body });
  }

  async function removePlatform(spec: PlatformSpec): Promise<void> {
    const existed = snapshot.platforms[spec.id] !== null;
    if (!existed) {
      const next = { ...drafts };
      delete next[spec.id];
      drafts = next;
      return;
    }
    await onSave({ [spec.id]: null });
  }
</script>

<div class="platforms-list">
  {#each PLATFORMS as spec}
    {@const view = snapshot.platforms[spec.id] as Record<string, unknown> | null}
    {@const draft = drafts[spec.id]}
    {@const isOpen = Boolean(open[spec.id])}
    <section class="card section-card platform-card">
      <div class="platform-head">
        <button
          type="button"
          class="platform-toggle"
          aria-expanded={isOpen}
          onclick={() => (open = { ...open, [spec.id]: !isOpen })}
        >
          <span class="chevron">{isOpen ? "▾" : "▸"}</span>
          <strong>{spec.label}</strong>
        </button>
        <div class="platform-status">
          {#if view}
            <span class="status-pill" class:ok={Boolean(view.enabled)}>
              {view.enabled ? i18n.t("app.settings.platforms.enabled") : i18n.t("app.settings.platforms.disabled")}
            </span>
          {:else if draft}
            <span class="status-pill">{i18n.t("app.settings.platforms.notConfigured")}</span>
          {:else}
            <span class="status-pill">{i18n.t("app.settings.platforms.notConfigured")}</span>
            <button type="button" class="btn btn-sm" disabled={saving} onclick={() => addPlatform(spec)}>
              {i18n.t("app.settings.platforms.add", { name: spec.label })}
            </button>
          {/if}
        </div>
      </div>

      {#if draft && isOpen}
        <div class="platform-body">
          <label class="check-row">
            <input type="checkbox" bind:checked={draft.enabled as boolean} />
            <span>{i18n.t("app.settings.platforms.enabled")}</span>
          </label>

          <div class="form-grid">
            {#each spec.fields as field}
              {@const inputId = `plat-${spec.id}-${field.key}`}
              <div class="field">
                <label for={inputId}>{i18n.t(field.labelKey)}</label>
                {#if field.kind === "token"}
                  {@const hasSecret = Boolean(view && field.hasSecretKey && view[field.hasSecretKey])}
                  <input
                    id={inputId}
                    type="password"
                    class="input mono"
                    bind:value={draft[field.key] as string}
                    placeholder={hasSecret ? i18n.t("app.common.set") : i18n.t("app.common.notSet")}
                    autocomplete="off"
                  />
                {:else if field.kind === "number"}
                  <input
                    id={inputId}
                    type="number"
                    min="0"
                    class="input mono"
                    bind:value={draft[field.key] as string}
                    placeholder={field.placeholder ?? ""}
                  />
                {:else}
                  <input
                    id={inputId}
                    class="input mono"
                    bind:value={draft[field.key] as string}
                    placeholder={field.placeholderKey ? i18n.t(field.placeholderKey) : (field.placeholder ?? "")}
                  />
                {/if}
              </div>
            {/each}
          </div>

          {#if spec.id === "a2a" && typeof view?.agentCardUrl === "string" && view.agentCardUrl}
            <div class="field">
              <span class="muted">{i18n.t("app.settings.a2a.agentCardUrl")}: <span class="mono">{view.agentCardUrl}</span></span>
            </div>
          {/if}

          {#if spec.id === "slack"}
            <details class="manifest-box">
              <summary>{i18n.t("app.settings.platforms.showManifest")}</summary>
              <div class="manifest-actions">
                <button type="button" class="btn btn-sm" onclick={copySlackManifest}>
                  {manifestCopied ? i18n.t("app.settings.platforms.copied") : i18n.t("app.settings.platforms.copyManifest")}
                </button>
              </div>
              <pre class="manifest-code mono">{SLACK_MANIFEST}</pre>
            </details>
          {/if}

          <div class="btn-row">
            <button type="button" class="btn btn-primary" disabled={saving} onclick={() => savePlatform(spec)}>
              {i18n.t("app.common.save")}
            </button>
            <button type="button" class="btn" disabled={saving} onclick={() => removePlatform(spec)}>
              {i18n.t("app.settings.platforms.remove")}
            </button>
          </div>
        </div>
      {/if}
    </section>
  {/each}
</div>

<style>
  .platforms-list {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .platform-card {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .platform-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  .platform-toggle {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    background: none;
    border: none;
    color: inherit;
    font: inherit;
    cursor: pointer;
    padding: 0;
  }

  .chevron {
    display: inline-block;
    width: 14px;
    color: var(--text-muted);
  }

  .platform-status {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }

  .platform-body {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding-top: 8px;
    border-top: 1px solid var(--border);
  }

  .form-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 12px;
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .field label {
    font-size: 12px;
    color: var(--text-muted);
    font-weight: 500;
  }

  .check-row {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
  }

  .btn-row {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }

  .manifest-box {
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 8px 10px;
    font-size: 12px;
  }

  .manifest-box summary {
    cursor: pointer;
    color: var(--text-muted);
    font-weight: 500;
  }

  .manifest-actions {
    margin: 8px 0 6px;
  }

  .manifest-code {
    margin: 0;
    max-height: 240px;
    overflow: auto;
    font-size: 11px;
    line-height: 1.4;
    white-space: pre;
  }
</style>
