<script lang="ts">
  import { erdStore } from '#lib/store/erd.svelte.ts';
  import { authStore } from '#lib/store/auth.svelte.ts';
  import { permissionStore } from '#lib/store/permission.svelte.ts';
  import { lintSchema } from '#lib/utils/schema-lint.ts';
  import { namingRuleStore } from '#lib/store/naming-rules.svelte.ts';
  import * as m from '#lib/paraglide/messages.js';

  interface Props {
    open: boolean;
    ontoggle: () => void;
    onclose: () => void;
    onaction: (action: 'domains' | 'lint' | 'history' | 'diff' | 'snapshots' | 'sql-playground' | 'embed' | 'naming-rules') => void;
  }

  let { open, ontoggle, onclose, onaction }: Props = $props();

  let lintIssueCount = $derived(lintSchema(
    erdStore.schema,
    namingRuleStore.hasActiveRules ? namingRuleStore.effectiveRules : undefined,
    namingRuleStore.dictionaryWords.size > 0 ? namingRuleStore.dictionaryWords : undefined,
  ).length);
</script>

<div class="dropdown-wrap">
  <button
    class="btn-secondary btn-tools"
    class:tools-active={false}
    onclick={ontoggle}
    aria-expanded={open}
    aria-haspopup="menu"
  >
    {m.toolbar_tools()}
    {#if lintIssueCount > 0}
      <span class="lint-badge">{lintIssueCount}</span>
    {/if}
    ▾
  </button>
  {#if open}
    <div
      class="dropdown-menu"
      role="menu"
      tabindex="-1"
      onmouseleave={onclose}
    >
      <button class="dropdown-item" role="menuitem" onclick={() => { onaction('domains'); onclose(); }}>
        {m.toolbar_domains()}
      </button>
      <button class="dropdown-item" role="menuitem" onclick={() => { onaction('lint'); onclose(); }}>
        {m.toolbar_lint()}
        {#if lintIssueCount > 0}
          <span class="lint-badge">{lintIssueCount}</span>
        {/if}
      </button>
      {#if namingRuleStore.hasActiveRules || namingRuleStore.dictionaries.length > 0}
        <button class="dropdown-item" role="menuitem" onclick={() => { onaction('naming-rules'); onclose(); }}>
          {m.naming_rule_title()}
        </button>
      {/if}
      <div class="dropdown-sep"></div>
      <button class="dropdown-item" role="menuitem" onclick={() => { onaction('history'); onclose(); }}>
        {m.history_title()}
      </button>
      <button class="dropdown-item" role="menuitem" onclick={() => { onaction('diff'); onclose(); }}>
        {m.diff_title()}
      </button>
      <button class="dropdown-item" role="menuitem" onclick={() => { onaction('snapshots'); onclose(); }}>
        {m.toolbar_snapshots()}
      </button>
      <div class="dropdown-sep"></div>
      <button class="dropdown-item" role="menuitem" onclick={() => { onaction('sql-playground'); onclose(); }}>
        {m.sql_playground_title()}
      </button>
      {#if authStore.isLoggedIn && (permissionStore.current === 'owner' || (authStore.user?.canCreateEmbed && permissionStore.current === 'editor'))}
        <div class="dropdown-sep"></div>
        <button class="dropdown-item" role="menuitem" onclick={() => { onaction('embed'); onclose(); }}>
          {m.embed_title()}
        </button>
      {/if}
    </div>
  {/if}
</div>

