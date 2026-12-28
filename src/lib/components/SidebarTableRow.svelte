<script lang="ts">
  import { erdStore } from '#lib/store/erd.svelte.ts';
  import { dialogStore } from '#lib/store/dialog.svelte.ts';
  import { permissionStore } from '#lib/store/permission.svelte.ts';
  import { TABLE_COLORS } from '#lib/constants/table-colors.ts';
  import { getEffectiveColor } from '#lib/utils/table-color.ts';
  import * as m from '#lib/paraglide/messages.js';
  import type { Table } from '#lib/types/erd.ts';

  interface Props {
    table: Table;
    grouped: boolean;
    groupName: string;
    active: boolean;
    dragging: boolean;
    onclick: (e: MouseEvent) => void;
    ondragstart: (e: DragEvent) => void;
    ondragend: () => void;
    ondragover?: (e: DragEvent) => void;
    ondrop?: (e: DragEvent) => void;
    onmouseenter: (e: MouseEvent) => void;
    onmouseleave: () => void;
  }

  let {
    table, grouped, groupName, active, dragging,
    onclick, ondragstart, ondragend, ondragover, ondrop,
    onmouseenter, onmouseleave,
  }: Props = $props();

  function getColorDot(t: Table): string | null {
    const colorId = getEffectiveColor(t, erdStore.schema);
    if (!colorId) return null;
    const entry = TABLE_COLORS[colorId];
    return entry?.dot ?? null;
  }

  function duplicateTable(e: MouseEvent) {
    e.stopPropagation();
    erdStore.duplicateTable(table.id);
  }

  async function deleteTable(e: MouseEvent) {
    e.stopPropagation();
    const ok = await dialogStore.confirm(m.dialog_delete_table_confirm({ name: table.name }), {
      title: m.dialog_delete_table_title(),
      confirmText: m.action_delete(),
      variant: 'danger',
    });
    if (ok) erdStore.deleteTable(table.id);
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="table-item"
  class:table-item-grouped={grouped}
  class:active
  class:dragging
  draggable={grouped && !permissionStore.isReadOnly}
  {onclick}
  ondragstart={(e) => ondragstart(e)}
  ondragend={() => ondragend()}
  ondragover={grouped ? ondragover : undefined}
  ondrop={grouped ? ondrop : undefined}
  onmouseenter={(e) => onmouseenter(e)}
  onmouseleave={() => onmouseleave()}
>
  <div class="item-info">
    <div class="item-name-row">
      {#if getColorDot(table)}
        <span class="item-color-dot" style="background:{getColorDot(table)}"></span>
      {/if}
      <span class="item-name">{table.name}</span>
      {#if table.locked}<span class="item-lock" title={m.label_locked()}>🔒</span>{/if}
      <span class="badge badge-cols">{table.columns.length}</span>
    </div>
    {#if table.comment}
      <span class="item-comment">{table.comment}</span>
    {/if}
  </div>
  {#if !permissionStore.isReadOnly}
    <div class="item-actions">
      <button
        class="item-action-btn"
        title={m.action_duplicate()}
        onclick={duplicateTable}
      >⧉</button>
      <button
        class="item-action-btn item-delete"
        title={m.action_delete()}
        onclick={deleteTable}
      >✕</button>
    </div>
  {/if}
</div>

<style>
  .table-item {
    display: flex;
    align-items: flex-start;
    padding: 9px 14px;
    cursor: pointer;
    border-bottom: 1px solid var(--app-border-light, #f1f5f9);
    transition: background 0.1s;
  }

  .table-item:hover {
    background: var(--app-hover-bg, #f1f5f9);
  }

  .table-item.active {
    background: var(--app-active-bg, #eff6ff);
    border-left: 3px solid #3b82f6;
    padding-left: 11px;
  }

  .item-info {
    flex: 1;
    overflow: hidden;
  }

  .item-name-row {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
  }

  .item-name {
    font-size: 13px;
    font-weight: 500;
    color: var(--app-text, #1e293b);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex-shrink: 1;
    min-width: 0;
  }

  .item-lock {
    font-size: 10px;
    flex-shrink: 0;
    opacity: 0.6;
  }

  .badge {
    font-size: 10px;
    padding: 1px 5px;
    border-radius: 3px;
    font-weight: 600;
    border: 1px solid;
    white-space: nowrap;
    line-height: 1.4;
  }

  .badge-cols {
    background: var(--app-badge-bg, #f1f5f9);
    border-color: var(--app-badge-border, #e2e8f0);
    color: var(--app-text-muted, #64748b);
  }

  .item-comment {
    display: block;
    font-size: 11px;
    color: var(--app-text-faint, #94a3b8);
    font-style: italic;
    margin-top: 1px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .item-actions {
    display: flex;
    gap: 2px;
    flex-shrink: 0;
    opacity: 0;
    transition: opacity 0.15s;
  }

  .table-item:hover .item-actions {
    opacity: 1;
  }

  .item-action-btn {
    background: none;
    border: none;
    color: var(--app-text-faint, #cbd5e1);
    cursor: pointer;
    font-size: 11px;
    padding: 2px 4px;
    border-radius: 3px;
    transition: color 0.15s, background 0.15s;
  }

  .item-action-btn:hover {
    color: #3b82f6;
    background: var(--app-active-bg, #eff6ff);
  }

  .item-delete:hover {
    color: #ef4444;
    background: #fee2e2;
  }

  .table-item-grouped.dragging {
    opacity: 0.4;
  }

  .table-item-grouped {
    padding-left: 24px;
  }

  .table-item-grouped.active {
    padding-left: 21px;
  }
</style>
