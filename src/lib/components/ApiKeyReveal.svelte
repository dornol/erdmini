<script lang="ts">
  import { SNIPPET_TABS, getSnippet, getSnippetHint } from '#lib/utils/mcp-snippets.ts';

  /**
   * A newly created API key, shown once: the key with a copy button and the MCP
   * setup snippets for it. The host wraps it in its `.key-reveal` box and styles
   * `.key-value`; hosts with other colors set --reveal-tab-border,
   * --reveal-hint-color and --reveal-code-border.
   */
  interface Props {
    apiKey: string;
    warning: string;
    copyLabel: string;
    copiedLabel: string;
    dismissLabel: string;
    ondismiss: () => void;
  }

  let { apiKey, warning, copyLabel, copiedLabel, dismissLabel, ondismiss }: Props = $props();

  let keyCopied = $state(false);
  let activeSnippet = $state<string>('claude-code');
  let snippetCopied = $state(false);

  async function copyKey() {
    await navigator.clipboard.writeText(apiKey);
    keyCopied = true;
    setTimeout(() => (keyCopied = false), 2000);
  }

  async function copySnippet() {
    await navigator.clipboard.writeText(getSnippet(activeSnippet, apiKey));
    snippetCopied = true;
    setTimeout(() => (snippetCopied = false), 2000);
  }
</script>

<p class="key-reveal-warning">{warning}</p>
<div class="key-reveal-row">
  <code class="key-value">{apiKey}</code>
  <button class="btn-sm btn-copy" onclick={copyKey}>
    {keyCopied ? copiedLabel : copyLabel}
  </button>
</div>

<div class="snippet-section">
  <p class="snippet-title">MCP Setup — Copy & Paste</p>
  <div class="snippet-tabs">
    {#each SNIPPET_TABS as tab}
      <button
        class="snippet-tab"
        class:active={activeSnippet === tab.id}
        onclick={() => { activeSnippet = tab.id; snippetCopied = false; }}
      >{tab.label}</button>
    {/each}
  </div>
  <div class="snippet-hint">{getSnippetHint(activeSnippet)}</div>
  <div class="snippet-code-wrap">
    <pre class="snippet-code thin-scrollbar" style="--sb-thumb:#475569;--sb-thumb-hover:#64748b">{getSnippet(activeSnippet, apiKey)}</pre>
    <button class="btn-sm btn-copy snippet-copy-btn" onclick={copySnippet}>
      {snippetCopied ? copiedLabel : copyLabel}
    </button>
  </div>
</div>

<button class="btn-sm" onclick={ondismiss}>{dismissLabel}</button>

<style>
  .key-reveal-warning {
    font-size: 13px;
    color: #fbbf24;
    font-weight: 600;
    margin: 0 0 8px;
  }

  .key-reveal-row {
    display: flex;
    gap: 8px;
    align-items: center;
    margin-bottom: 8px;
  }

  .btn-sm {
    padding: 4px 10px;
    background: var(--app-badge-bg, #f1f5f9);
    color: var(--app-text-secondary, #475569);
    border: none;
    border-radius: 4px;
    font-size: 12px;
    cursor: pointer;
  }

  .btn-sm:hover {
    background: var(--app-hover-bg, #f1f5f9);
  }

  .btn-copy {
    background: #22c55e;
    color: white;
    white-space: nowrap;
  }

  .btn-copy:hover {
    background: #16a34a;
  }

  /* MCP snippet section */
  .snippet-section {
    margin-top: 12px;
    border-top: 1px solid var(--app-border, #e2e8f0);
    padding-top: 12px;
  }

  .snippet-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--app-text, #1e293b);
    margin: 0 0 8px 0;
  }

  .snippet-tabs {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-bottom: 8px;
  }

  .snippet-tab {
    padding: 4px 10px;
    font-size: 11px;
    border: 1px solid var(--reveal-tab-border, var(--app-input-border, #e2e8f0));
    border-radius: 4px;
    background: transparent;
    color: var(--app-text-muted, #94a3b8);
    cursor: pointer;
    transition: all 0.15s;
  }

  .snippet-tab:hover {
    background: var(--app-hover-bg, #f1f5f9);
    color: var(--app-text, #1e293b);
  }

  .snippet-tab.active {
    background: #3b82f6;
    border-color: #3b82f6;
    color: #fff;
  }

  .snippet-hint {
    font-size: 11px;
    color: var(--reveal-hint-color, var(--app-text-faint, #64748b));
    margin-bottom: 6px;
    font-family: monospace;
  }

  .snippet-code-wrap {
    position: relative;
  }

  .snippet-code {
    background: var(--app-input-bg, white);
    border: 1px solid var(--reveal-code-border, var(--app-border, #e2e8f0));
    border-radius: 6px;
    padding: 10px 12px;
    font-size: 12px;
    color: var(--app-text, #1e293b);
    overflow-x: auto;
    white-space: pre;
    margin: 0;
    line-height: 1.5;
  }

  .snippet-copy-btn {
    position: absolute;
    top: 6px;
    right: 6px;
  }
</style>
