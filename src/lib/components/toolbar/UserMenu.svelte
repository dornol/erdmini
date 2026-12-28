<script lang="ts">
  import { authStore } from '#lib/store/auth.svelte.ts';
  import * as m from '#lib/paraglide/messages.js';
  import { appPath } from '#lib/utils/paths.ts';

  interface Props {
    open: boolean;
    ontoggle: () => void;
    onclose: () => void;
    onaction: (action: 'change-password' | 'api-keys') => void;
  }

  let { open, ontoggle, onclose, onaction }: Props = $props();
</script>

{#if authStore.isLoggedIn}
  <div class="dropdown-wrap">
    <button
      class="btn-user"
      data-testid="user-menu-toggle"
      onclick={ontoggle}
      aria-expanded={open}
      aria-haspopup="menu"
    >
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
        <circle cx="8" cy="5" r="3" stroke="currentColor" stroke-width="1.3"/>
        <path d="M2 14c0-3.31 2.69-5 6-5s6 1.69 6 5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>
      </svg>
      {authStore.user?.displayName ?? ''} ▾
    </button>
    {#if open}
      <div
        class="dropdown-menu dropdown-right"
        role="menu"
        tabindex="-1"
        onmouseleave={onclose}
      >
        <div class="dropdown-user-info">
          <span class="dropdown-user-name">{authStore.user?.displayName}</span>
          <span class="dropdown-user-role">{authStore.user?.role}</span>
        </div>
        {#if authStore.isAdmin}
          <a href={appPath('/admin')} class="dropdown-item" role="menuitem" onclick={onclose}>
            {m.nav_admin()}
          </a>
        {/if}
        {#if authStore.user?.username}
          <button
            class="dropdown-item"
            role="menuitem"
            onclick={() => { onclose(); onaction('change-password'); }}
          >
            {m.auth_change_password()}
          </button>
        {/if}
        {#if authStore.user?.canCreateApiKey}
          <button
            class="dropdown-item"
            role="menuitem"
            onclick={() => { onclose(); onaction('api-keys'); }}
          >
            {m.api_keys_title()}
          </button>
        {/if}
        <button
          class="dropdown-item dropdown-item-danger"
          data-testid="logout"
          role="menuitem"
          onclick={() => { onclose(); authStore.logout(); }}
        >
          {m.nav_sign_out()}
        </button>
      </div>
    {/if}
  </div>
{/if}

<style>
  .btn-user {
    display: flex;
    align-items: center;
    gap: 5px;
    background: #334155;
    color: #cbd5e1;
    border: 1px solid #475569;
    border-radius: 6px;
    padding: 5px 10px;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    transition: background 0.15s;
    flex-shrink: 0;
    white-space: nowrap;
  }

  .btn-user:hover {
    background: #475569;
    color: #f1f5f9;
  }

  .dropdown-user-info {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 8px 12px;
    border-bottom: 1px solid #475569;
  }

  .dropdown-user-name {
    font-size: 13px;
    font-weight: 600;
    color: #f1f5f9;
  }

  .dropdown-user-role {
    font-size: 11px;
    color: #64748b;
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }
</style>
