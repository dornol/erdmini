<script lang="ts">
  import { erdStore } from '#lib/store/erd.svelte.ts';
  import { permissionStore } from '#lib/store/permission.svelte.ts';
  import type { TableColorId } from '#lib/constants/table-colors.ts';
  import ColorDotPicker from './ColorDotPicker.svelte';
  import * as m from '#lib/paraglide/messages.js';
  import FormModal from './FormModal.svelte';

  interface Props {
    tableIds: string[];
    onclose: () => void;
  }

  let { tableIds, onclose }: Props = $props();

  // Checkbox toggles for each field
  let colorEnabled = $state(false);
  let groupEnabled = $state(false);
  let commentEnabled = $state(false);
  let schemaEnabled = $state(false);

  // Field values
  let selectedColor = $state<TableColorId | undefined>(undefined);
  let groupValue = $state('');
  let commentValue = $state('');
  let schemaValue = $state('');

  // All distinct group names for datalist autocomplete
  let existingGroups = $derived(
    [...new Set(erdStore.schema.tables.map((t) => t.group).filter(Boolean))] as string[]
  );

  let hasSchemas = $derived((erdStore.schema.schemas ?? []).length > 0);

  let canSubmit = $derived(
    (colorEnabled || groupEnabled || commentEnabled || schemaEnabled) && !permissionStore.isReadOnly
  );

  function submit() {
    if (!canSubmit) return;
    // Push snapshot before bulk changes for single undo
    erdStore.pushSnapshotRaw(
      JSON.stringify($state.snapshot(erdStore.schema)),
      'history_edit',
      ''
    );
    for (const id of tableIds) {
      if (colorEnabled) {
        erdStore.updateTableColor(id, selectedColor);
      }
      if (groupEnabled) {
        erdStore.updateTableGroup(id, groupValue.trim() || undefined);
      }
      if (commentEnabled) {
        erdStore.updateTableComment(id, commentValue);
      }
      if (schemaEnabled) {
        erdStore.updateTableSchema(id, schemaValue || undefined);
      }
    }
    onclose();
  }

</script>

<FormModal title="{m.bulk_edit_title()} — {m.bulk_edit_count({ count: tableIds.length })}" ariaLabel={m.bulk_edit_title()} submitLabel={m.bulk_edit_apply()} submitDisabled={!canSubmit} onsubmit={submit} {onclose}>
  <div class="modal-body">
    <!-- Color -->
    <div class="field-row">
      <label class="field-toggle">
        <input type="checkbox" bind:checked={colorEnabled} />
        <span class="field-label">{m.bulk_edit_color()}</span>
      </label>
      {#if colorEnabled}
        <ColorDotPicker value={selectedColor} onchange={(c) => (selectedColor = c as TableColorId | undefined)} />
      {/if}
    </div>

    <!-- Group -->
    <div class="field-row">
      <label class="field-toggle">
        <input type="checkbox" bind:checked={groupEnabled} />
        <span class="field-label">{m.bulk_edit_group()}</span>
      </label>
      {#if groupEnabled}
        <input
          class="text-input"
          type="text"
          list="bulk-group-list"
          bind:value={groupValue}
          placeholder={m.table_group_placeholder()}
        />
        <datalist id="bulk-group-list">
          {#each existingGroups as g}
            <option value={g}></option>
          {/each}
        </datalist>
      {/if}
    </div>

    <!-- Comment -->
    <div class="field-row">
      <label class="field-toggle">
        <input type="checkbox" bind:checked={commentEnabled} />
        <span class="field-label">{m.bulk_edit_comment()}</span>
      </label>
      {#if commentEnabled}
        <input
          class="text-input"
          type="text"
          bind:value={commentValue}
          placeholder={m.column_comment()}
        />
      {/if}
    </div>

    <!-- Schema -->
    {#if hasSchemas}
      <div class="field-row">
        <label class="field-toggle">
          <input type="checkbox" bind:checked={schemaEnabled} />
          <span class="field-label">{m.bulk_edit_schema()}</span>
        </label>
        {#if schemaEnabled}
          <select class="text-input" bind:value={schemaValue}>
            <option value="">{m.bulk_edit_schema_none()}</option>
            {#each erdStore.schema.schemas ?? [] as s}
              <option value={s}>{s}</option>
            {/each}
          </select>
        {/if}
      </div>
    {/if}
  </div>
</FormModal>

<style>
  .modal-body {
    padding: 18px;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }

  .field-row {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .field-toggle {
    display: flex;
    align-items: center;
    gap: 8px;
    cursor: pointer;
    user-select: none;
  }

  .field-toggle input[type="checkbox"] {
    width: 16px;
    height: 16px;
    accent-color: #3b82f6;
    cursor: pointer;
    flex-shrink: 0;
  }

  .field-label {
    font-size: 13px;
    font-weight: 600;
    color: #1e293b;
  }

  .text-input {
    width: 100%;
    border: 1px solid #e2e8f0;
    border-radius: 5px;
    padding: 6px 10px;
    font-size: 13px;
    color: #1e293b;
    background: white;
    outline: none;
    box-sizing: border-box;
    transition: border-color 0.15s;
  }

  .text-input:focus {
    border-color: #3b82f6;
  }

</style>
