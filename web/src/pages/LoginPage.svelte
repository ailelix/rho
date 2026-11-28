<script lang="ts">
  import { apiPost, ApiError } from "../lib/api.ts";
  import { i18n } from "../lib/i18n.svelte.ts";

  let { onSuccess }: { onSuccess: () => void } = $props();

  let username = $state("");
  let password = $state("");
  let busy = $state(false);
  let error = $state<string | null>(null);

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    error = null;
    busy = true;
    try {
      await apiPost("/api/auth/login", { username, password });
      onSuccess();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        error = i18n.t("auth.invalidCredentials");
      } else {
        error = err instanceof Error ? err.message : i18n.t("auth.failed");
      }
    } finally {
      busy = false;
    }
  }
</script>

<div class="login-wrap">
  <form class="card login-card" onsubmit={submit}>
    <div class="login-brand">
      <div class="logo-mark">ρ</div>
      <div>
        <h1>{i18n.t("auth.title")}</h1>
        <p class="subtitle">{i18n.t("auth.subtitle")}</p>
      </div>
    </div>

    {#if error}
      <div class="alert alert-error">{error}</div>
    {/if}

    <div class="field">
      <label for="rho-user">{i18n.t("auth.username")}</label>
      <input
        id="rho-user"
        class="input"
        type="text"
        autocomplete="username"
        required
        bind:value={username}
      />
    </div>

    <div class="field">
      <label for="rho-pass">{i18n.t("auth.password")}</label>
      <input
        id="rho-pass"
        class="input"
        type="password"
        autocomplete="current-password"
        required
        bind:value={password}
      />
    </div>

    <button class="btn btn-primary" type="submit" disabled={busy}>
      {busy ? i18n.t("common.loading") : i18n.t("auth.signIn")}
    </button>
  </form>
</div>

<style>
  .login-wrap {
    min-height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: var(--space-4);
  }
  .login-card {
    width: 100%;
    max-width: 380px;
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    padding: var(--space-6);
  }
  .login-brand {
    display: flex;
    align-items: center;
    gap: var(--space-3);
  }
  .logo-mark {
    width: 44px;
    height: 44px;
    border-radius: 12px;
    background: #13151b;
    color: #a3bcf9;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 24px;
    font-weight: 600;
    flex-shrink: 0;
  }
  h1 {
    margin: 0;
    font-size: 18px;
    font-weight: 600;
  }
  .subtitle {
    margin: 2px 0 0;
    color: var(--text-muted);
    font-size: 13px;
  }
</style>
