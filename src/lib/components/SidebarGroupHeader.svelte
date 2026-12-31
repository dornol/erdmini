<script lang="ts">
  import { erdStore } from '#lib/store/erd.svelte.ts';
  import { permissionStore } from '#lib/store/permission.svelte.ts';
  import { TABLE_COLORS } from '#lib/constants/table-colors.ts';
  import * as m from '#lib/paraglide/messages.js';
  import type { GroupData } from '#lib/utils/sidebar-rows.ts';
  import type { TableColorId } from '#lib/constants/table-colors.ts';

  interface Props {
    group: GroupData;
    collapsed: boolean;
    dragTarget: boolean;
    editing: boolean;
    editingName: string;
    ontoggle: () => void;
    ondragover: (e: DragEvent) => void;
    ondragleave: () => void;
    ondrop: (e: DragEvent) => void;
    oncolorclick: (e: MouseEvent) => void;
    oneditstart: (e: MouseEvent) => void;
    oneditconfirm: () => void;
    oneditcancel: () => void;
    oneditchange: (value: string) => void;
  }

  let {
    group, collapsed, dragTarget, editing, editingName,
    ontoggle, ondragover, ondragleave, ondrop,
    oncolorclick, oneditstart, oneditconfirm, oneditcancel, oneditchange,
  }: Props = $props();

  function getGroupColorDot(groupName: string): string | null {
    const colorId = erdStore.schema.groupColors?.[groupName];
    if (!colorId) return null;
    const entry = TABLE_COLORS[colorId as TableColorId];
    return entry?.dot ?? null;
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class={['group-header', { 'drag-target': dragTarget }]}
  onclick={ontoggle}
  ondragover={(e) => ondragover(e)}
  {ondragleave}
  ondrop={(e) => ondrop(e)}
>
  <span class={['group-chevron', { collapsed }]}>▸</span>
  {#if group.name}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <span
      class="group-color-dot"
      style="background:{getGroupColorDot(group.name) ?? 'transparent'};{getGroupColorDot(group.name) ? '' : 'border:1.5px dashed #94a3b8'}"
      onclick={oncolorclick}
      title={m.table_color()}
    ></span>
  {/if}
  {#if editing && group.name}
    <!-- svelte-ignore a11y_autofocus -->
    <input
      class="group-edit-input"
      type="text"
      value={editingName}
      oninput={(e) => oneditchange(e.currentTarget.value)}
      onkeydown={(e) => { if (e.key === 'Enter') oneditconfirm(); if (e.key === 'Escape') oneditcancel(); }}
      onblur={oneditconfirm}
      onclick={(e) => e.stopPropagation()}
      autofocus
    />
  {:else}
    <span class="group-label">{group.label}</span>
    {#if group.name && !permissionStore.isReadOnly}
      <button
        class="group-edit-btn"
        title={m.sidebar_rename_group()}
        onclick={oneditstart}
      >✎</button>
    {/if}
  {/if}
  <span class="group-count">{group.tables.length}</span>
</div>

<style>
  .group-header {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 6px 14px;
    cursor: pointer;
    background: var(--app-hover-bg, #f1f5f9);
    border-bottom: 1px solid var(--app-border, #e2e8f0);
    user-select: none;
  }

  .group-header:hover {
    background: var(--app-badge-bg, #e2e8f0);
  }

  .group-chevron {
    font-size: 10px;
    color: var(--app-text-muted, #64748b);
    transition: transform 0.15s;
    display: inline-block;
    transform: rotate(90deg);
  }

  .group-chevron.collapsed {
    transform: rotate(0deg);
  }

  .group-label {
    font-size: 11px;
    font-weight: 600;
    color: var(--app-text-secondary, #475569);
    flex: 1;
    text-transform: uppercase;
    letter-spacing: 0.03em;
  }

  .group-count {
    font-size: 10px;
    background: var(--app-badge-bg, #e2e8f0);
    color: var(--app-text-muted, #64748b);
    border-radius: 8px;
    padding: 0 6px;
  }

  .group-header.drag-target {
    background: #dbeafe;
    border-bottom-color: #3b82f6;
    box-shadow: inset 0 0 0 1px #93c5fd;
  }

  .group-color-dot {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    flex-shrink: 0;
    cursor: pointer;
    transition: transform 0.1s;
  }

  .group-color-dot:hover {
    transform: scale(1.3);
  }

  .group-edit-input {
    flex: 1;
    padding: 1px 4px;
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.03em;
    border: 1px solid #93c5fd;
    border-radius: 3px;
    outline: none;
    background: var(--app-input-bg, white);
    color: var(--app-text-secondary, #475569);
    min-width: 0;
  }

  .group-edit-btn {
    background: none;
    border: none;
    color: var(--app-text-faint, #94a3b8);
    cursor: pointer;
    font-size: 11px;
    padding: 0 2px;
    opacity: 0;
    transition: opacity 0.15s, color 0.15s;
    flex-shrink: 0;
  }

  .group-header:hover .group-edit-btn {
    opacity: 1;
  }

  .group-edit-btn:hover {
    color: #3b82f6;
  }
</style>
