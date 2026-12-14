<script lang="ts">
  import { onMount } from "svelte";
  import Icon from "./components/Icon.svelte";
  import Logo from "./components/Logo.svelte";
  import { apiGet, apiPost, setUnauthorizedHandler } from "./lib/api.ts";
  import { initFonts } from "./lib/fonts.ts";
  import { canLeave } from "./lib/leave-guard.ts";
  import { i18n } from "./lib/i18n.svelte.ts";
  import "./lib/theme.svelte.ts";
  import ActivityPage from "./pages/ActivityPage.svelte";
  import ChatPage from "./pages/ChatPage.svelte";
  import LoginPage from "./pages/LoginPage.svelte";
  import MemoryPage from "./pages/MemoryPage.svelte";
  import SettingsPage from "./pages/SettingsPage.svelte";
  import StatsPage from "./pages/StatsPage.svelte";

  type Route = "chat" | "memory" | "activity" | "stats" | "settings";

  interface AuthMe {
    authenticated: boolean;
    authRequired: boolean;
    trusted: boolean;
    language?: "en" | "zh-CN";
  }

  let auth = $state<AuthMe | null>(null);
  let route = $state<Route>(parseRoute());

  function parseRoute(): Route {
    if (typeof window === "undefined") return "chat";
    const h = window.location.hash.replace(/^#\/?/, "").split("?")[0];
    if (h === "memory" || h === "activity" || h === "stats" || h === "settings") return h;
    return "chat";
  }

  /** Unsaved work on the current page (the Memory editor) is confirmed before leaving it. */
  const confirmLeave = () => canLeave(() => confirm(i18n.t("app.memory.unsavedChangesConfirm")));

  function navigate(next: Route) {
    if (next === route || !confirmLeave()) return;
    route = next;
    if (typeof window !== "undefined") window.location.hash = `#/${next}`;
  }

  async function refreshAuth() {
    const me = await apiGet<AuthMe>("/api/auth/me");
    auth = me;
    if (me.language && typeof localStorage !== "undefined" && !localStorage.getItem("rho_lang")) {
      i18n.setLang(me.language);
    }
  }

  async function logout() {
    await apiPost("/api/auth/logout");
    await refreshAuth();
  }

  onMount(() => {
    initFonts(i18n.lang);
    setUnauthorizedHandler(() => {
      if (auth) auth = { ...auth, authenticated: false };
    });
    void refreshAuth();
    const onHash = () => {
      const next = parseRoute();
      if (next === route) return;
      // The browser's Back/Forward already changed the hash: put it back when the owner keeps editing.
      if (!confirmLeave()) {
        history.replaceState(null, "", `#/${route}`);
        return;
      }
      route = next;
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  });
</script>

{#if !auth}
  <div class="boot-loading">{i18n.t("common.loading")}</div>
{:else if !auth.authenticated}
  <LoginPage onSuccess={refreshAuth} />
{:else}
  <div class="shell">
    <nav class="nav-rail" aria-label="Primary">
      <div class="rail-brand"><Logo size={40} radius={10} /></div>
      <div class="rail-items">
        <button
          type="button"
          class="rail-btn"
          class:active={route === "chat"}
          onclick={() => navigate("chat")}
        >
          <span class="rail-pill"><Icon name="chat" /></span>
          <span class="rail-label">{i18n.t("app.nav.chat")}</span>
        </button>
        <button
          type="button"
          class="rail-btn"
          class:active={route === "memory"}
          onclick={() => navigate("memory")}
        >
          <span class="rail-pill"><Icon name="memory" /></span>
          <span class="rail-label">{i18n.t("app.nav.memory")}</span>
        </button>
        <button
          type="button"
          class="rail-btn"
          class:active={route === "activity"}
          onclick={() => navigate("activity")}
        >
          <span class="rail-pill"><Icon name="activity" /></span>
          <span class="rail-label">{i18n.t("app.nav.activity")}</span>
        </button>
        <button
          type="button"
          class="rail-btn"
          class:active={route === "stats"}
          onclick={() => navigate("stats")}
        >
          <span class="rail-pill"><Icon name="stats" /></span>
          <span class="rail-label">{i18n.t("app.nav.stats")}</span>
        </button>
        <button
          type="button"
          class="rail-btn"
          class:active={route === "settings"}
          onclick={() => navigate("settings")}
        >
          <span class="rail-pill"><Icon name="settings" /></span>
          <span class="rail-label">{i18n.t("app.nav.settings")}</span>
        </button>
      </div>
      {#if auth.authRequired && !auth.trusted}
        <button type="button" class="rail-btn rail-logout" onclick={logout} title={i18n.t("app.nav.logout")}>
          <span class="rail-pill"><Icon name="logout" /></span>
          <span class="rail-label">{i18n.t("app.nav.logout")}</span>
        </button>
      {/if}
    </nav>

    <main class="shell-main">
      {#if route === "chat"}
        <ChatPage />
      {:else if route === "memory"}
        <MemoryPage />
      {:else if route === "activity"}
        <ActivityPage />
      {:else if route === "stats"}
        <StatsPage />
      {:else}
        <SettingsPage />
      {/if}
    </main>
  </div>
{/if}

<style>
  .boot-loading {
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--text-muted);
  }

  .shell {
    height: 100%;
    display: flex;
    flex-direction: row;
    overflow: hidden;
  }

  .nav-rail {
    width: 76px;
    flex-shrink: 0;
    background: var(--surface);
    border-right: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    align-items: center;
    padding: var(--space-3) var(--space-1);
    gap: var(--space-3);
  }

  .rail-brand {
    display: flex;
  }

  .rail-items {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    flex: 1;
    width: 100%;
    align-items: center;
  }

  .rail-btn {
    border: none;
    background: transparent;
    padding: 4px 2px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    color: var(--text-muted);
    width: 100%;
    font-size: 11px;
    font-weight: 500;
  }

  .rail-pill {
    width: 52px;
    height: 30px;
    border-radius: var(--radius-pill);
    display: flex;
    align-items: center;
    justify-content: center;
    transition: background 0.12s ease, color 0.12s ease;
  }

  .rail-btn:hover .rail-pill {
    background: var(--surface-1);
  }

  .rail-btn.active {
    color: var(--text);
  }

  .rail-btn.active .rail-pill {
    background: var(--primary-container);
    color: var(--on-primary-container);
  }

  .rail-label {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 72px;
  }

  .shell-main {
    flex: 1;
    min-width: 0;
    height: 100%;
    overflow: hidden;
    display: flex;
    flex-direction: column;
  }

  @media (max-width: 767px) {
    .shell {
      flex-direction: column-reverse;
    }

    .nav-rail {
      width: 100%;
      height: 60px;
      flex-direction: row;
      border-right: none;
      border-top: 1px solid var(--border);
      padding: 0 var(--space-2);
      justify-content: space-around;
    }

    .rail-brand {
      display: none;
    }

    .rail-items {
      flex-direction: row;
      justify-content: space-around;
    }

    .rail-btn {
      width: auto;
      flex: 1;
      max-width: 96px;
    }

    .rail-logout {
      flex: 0 0 auto;
    }
  }
</style>
