<script lang="ts" generics="T">
  import type { Snippet } from 'svelte';

  /**
   * A list of column choices with add / remove buttons: the columns of a unique key
   * or index (kind 'col'), the column pairs of an FK (kind 'pair'). Each row's
   * selects come from the `row` snippet; a row can be removed while more than one is left.
   */
  interface Props {
    rows: T[];
    kind: 'col' | 'pair';
    label: string;
    addLabel: string;
    newRow: () => T;
    row: Snippet<[T, number]>;
  }

  let { rows = $bindable(), kind, label, addLabel, newRow, row }: Props = $props();
</script>

<div class="picker {kind}s-section">
  <div class="picker-header">
    <span class="picker-label">{label}</span>
    <button class="picker-add btn-add-{kind}" onclick={() => (rows = [...rows, newRow()])}>{addLabel}</button>
  </div>
  {#each rows as item, idx}
    <div class="picker-row {kind}-row">
      {@render row(item, idx)}
      {#if rows.length > 1}
        <button class="picker-remove btn-remove-{kind}" onclick={() => (rows = rows.filter((_, i) => i !== idx))}>✕</button>
      {/if}
    </div>
  {/each}
</div>

<style>
  .picker {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .picker-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  .picker-label {
    font-size: 11px;
    font-weight: 600;
    color: #64748b;
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }

  .picker-add {
    font-size: 11px;
    color: #3b82f6;
    background: none;
    border: 1px solid #3b82f6;
    border-radius: 4px;
    padding: 2px 8px;
    cursor: pointer;
    transition: background 0.15s;
  }

  .picker-add:hover {
    background: #eff6ff;
  }

  .picker-row {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .picker-remove {
    background: none;
    border: 1px solid #e2e8f0;
    border-radius: 4px;
    padding: 2px 7px;
    font-size: 11px;
    color: #94a3b8;
    cursor: pointer;
    flex-shrink: 0;
  }

  .picker-remove:hover {
    background: #fee2e2;
    color: #ef4444;
    border-color: #fca5a5;
  }
</style>
