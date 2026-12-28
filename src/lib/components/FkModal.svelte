<script lang="ts">
  import { erdStore } from '#lib/store/erd.svelte.ts';
  import { permissionStore } from '#lib/store/permission.svelte.ts';
  import { REFERENTIAL_ACTIONS } from '#lib/types/erd.ts';
  import { defaultConstraintName } from '#lib/utils/ddl-export.ts';
  import type { ReferentialAction } from '#lib/types/erd.ts';
  import * as m from '#lib/paraglide/messages.js';
  import SearchableSelect from './SearchableSelect.svelte';
  import ColumnRowsPicker from './ColumnRowsPicker.svelte';
  import FormModal from './FormModal.svelte';

  interface Props {
    tableId: string;
    editFkId?: string;
    onclose: () => void;
  }

  let { tableId, editFkId, onclose }: Props = $props();

  let selectedTable = $derived(erdStore.schema.tables.find((t) => t.id === tableId));
  let allTables = $derived(erdStore.schema.tables);

  let fkRefTableId = $state('');
  let fkOnDelete = $state<ReferentialAction>('RESTRICT');
  let fkOnUpdate = $state<ReferentialAction>('RESTRICT');
  let fkLabel = $state('');
  let fkName = $state('');

  // Composite FK: list of column pairs
  let columnPairs = $state<{ srcColId: string; refColId: string }[]>([{ srcColId: '', refColId: '' }]);

  let isEditMode = $derived(!!editFkId);

  // Initialize from existing FK when editing
  $effect(() => {
    if (editFkId && selectedTable) {
      const fk = selectedTable.foreignKeys.find((f) => f.id === editFkId);
      if (fk) {
        fkRefTableId = fk.referencedTableId;
        fkOnDelete = fk.onDelete ?? 'RESTRICT';
        fkOnUpdate = fk.onUpdate ?? 'RESTRICT';
        fkLabel = fk.label ?? '';
        fkName = fk.name ?? '';
        columnPairs = fk.columnIds.map((srcId, i) => ({
          srcColId: srcId,
          refColId: fk.referencedColumnIds[i] ?? '',
        }));
      }
    }
  });

  // the name the DDL export gives a constraint without one
  let defaultFkName = $derived.by(() => {
    const cols = columnPairs.map((p) => selectedTable?.columns.find((c) => c.id === p.srcColId)?.name).filter(Boolean);
    return selectedTable && cols.length ? defaultConstraintName('fk', selectedTable.name, cols as string[], erdStore.schema.dialect) : '';
  });

  let refTableColumns = $derived(
    erdStore.schema.tables.find((t) => t.id === fkRefTableId)?.columns ?? [],
  );

  function changeReferencedTable(id: string) {
    if (id === fkRefTableId) return;
    fkRefTableId = id;
    columnPairs = columnPairs.map((pair) => ({ ...pair, refColId: '' }));
  }

  let setNullWarning = $derived.by(() => {
    if (fkOnDelete !== 'SET NULL' && fkOnUpdate !== 'SET NULL') return false;
    if (!selectedTable) return false;
    return columnPairs.some((p) => {
      const col = selectedTable!.columns.find((c) => c.id === p.srcColId);
      return col && !col.nullable;
    });
  });

  let canSubmit = $derived(
    fkRefTableId !== '' &&
    columnPairs.length > 0 &&
    columnPairs.every((p) =>
      selectedTable?.columns.some((c) => c.id === p.srcColId) &&
      refTableColumns.some((c) => c.id === p.refColId),
    ) &&
    new Set(columnPairs.map((p) => p.srcColId)).size === columnPairs.length &&
    new Set(columnPairs.map((p) => p.refColId)).size === columnPairs.length,
  );

  function submit() {
    if (!canSubmit || permissionStore.isReadOnly) return;
    const columnIds = columnPairs.map((p) => p.srcColId);
    const referencedColumnIds = columnPairs.map((p) => p.refColId);
    if (isEditMode && editFkId) {
      erdStore.updateForeignKey(tableId, editFkId, columnIds, fkRefTableId, referencedColumnIds, fkOnDelete, fkOnUpdate);
      erdStore.updateFkLabel(tableId, editFkId, fkLabel.trim());
      const prevName = selectedTable?.foreignKeys.find((f) => f.id === editFkId)?.name ?? '';
      if (fkName.trim() !== prevName) erdStore.updateFkName(tableId, editFkId, fkName);
    } else {
      erdStore.addForeignKey(tableId, columnIds, fkRefTableId, referencedColumnIds, fkOnDelete, fkOnUpdate);
      // Set label on newly created FK (last one added)
      const table = erdStore.schema.tables.find((t) => t.id === tableId);
      const newFk = table?.foreignKeys[table.foreignKeys.length - 1];
      if (newFk && fkLabel.trim()) erdStore.updateFkLabel(tableId, newFk.id, fkLabel.trim());
      if (newFk && fkName.trim()) erdStore.updateFkName(tableId, newFk.id, fkName);
    }
    onclose();
  }

</script>

<FormModal title={isEditMode ? m.fk_edit_title({ name: selectedTable?.name ?? '' }) : m.fk_modal_title({ name: selectedTable?.name ?? '' })} ariaLabel={m.fk_add()} width={480} testid="fk-modal" submitLabel={isEditMode ? m.action_confirm() : m.action_add_submit()} submitDisabled={!canSubmit || permissionStore.isReadOnly} submitTestid="fk-submit" onsubmit={submit} {onclose}>
  <div class="modal-body">
    <div class="form-row">
      <label for="fkm-ref-table">{m.fk_ref_table()}</label>
      <SearchableSelect
        options={allTables.map((t) => ({ value: t.id, label: t.name }))}
        value={fkRefTableId}
        onchange={changeReferencedTable}
        placeholder={m.select_placeholder()}
        size="md"
      />
    </div>

    <!-- Column pairs -->
    <ColumnRowsPicker bind:rows={columnPairs} kind="pair" label="{m.fk_column_label()} / {m.fk_ref_column()}" addLabel={m.fk_add_pair()} newRow={() => ({ srcColId: '', refColId: '' })}>
      {#snippet row(pair)}
        <div class="pair-select">
          <SearchableSelect
            options={(selectedTable?.columns ?? [])
              .filter((c) => c.id === pair.srcColId || !columnPairs.some((p) => p.srcColId === c.id))
              .map((c) => ({ value: c.id, label: c.name }))}
            value={pair.srcColId}
            onchange={(v) => (pair.srcColId = v)}
            placeholder={m.fk_source_column()}
            size="md"
          />
        </div>
        <span class="pair-arrow">→</span>
        <div class="pair-select">
          <SearchableSelect
            options={refTableColumns
              .filter((c) => c.id === pair.refColId || !columnPairs.some((p) => p.refColId === c.id))
              .map((c) => ({ value: c.id, label: c.name }))}
            value={pair.refColId}
            onchange={(v) => (pair.refColId = v)}
            placeholder={m.fk_ref_column()}
            disabled={!fkRefTableId}
            size="md"
          />
        </div>
      {/snippet}
    </ColumnRowsPicker>

    <div class="form-row-2col">
      <div class="form-row">
        <span class="form-label">ON DELETE</span>
        <SearchableSelect
          options={REFERENTIAL_ACTIONS.map((a) => ({ value: a, label: a }))}
          value={fkOnDelete}
          onchange={(v) => (fkOnDelete = v as ReferentialAction)}
          size="md"
        />
      </div>
      <div class="form-row">
        <span class="form-label">ON UPDATE</span>
        <SearchableSelect
          options={REFERENTIAL_ACTIONS.map((a) => ({ value: a, label: a }))}
          value={fkOnUpdate}
          onchange={(v) => (fkOnUpdate = v as ReferentialAction)}
          size="md"
        />
      </div>
    </div>

    <div class="form-row">
      <label for="fkm-label">{m.fk_label()}</label>
      <input
        id="fkm-label"
        type="text"
        class="label-input"
        bind:value={fkLabel}
        placeholder={m.fk_label_placeholder()}
      />
    </div>

    <div class="form-row">
      <label for="fkm-name">{m.fk_constraint_name()}</label>
      <input
        id="fkm-name"
        type="text"
        class="label-input"
        data-testid="fk-name-input"
        maxlength="128"
        bind:value={fkName}
        placeholder={defaultFkName}
      />
    </div>
  </div>

  {#if setNullWarning}
    <div class="set-null-warning">
      ⚠ {m.fk_warn_set_null_not_nullable()}
    </div>
  {/if}
</FormModal>

<style>
  .modal-body {
    padding: 18px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .form-row {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .form-row-2col {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
  }

  .form-row label,
  .form-label {
    font-size: 11px;
    font-weight: 600;
    color: #64748b;
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }

  .pair-select {
    flex: 1;
    min-width: 0;
  }

  .pair-arrow {
    color: #94a3b8;
    font-size: 14px;
    flex-shrink: 0;
  }

  .set-null-warning {
    margin: 0 18px;
    padding: 8px 12px;
    background: #fef3c7;
    border: 1px solid #fbbf24;
    border-radius: 6px;
    font-size: 12px;
    color: #92400e;
    line-height: 1.4;
  }

  .label-input {
    padding: 6px 10px;
    border: 1px solid #e2e8f0;
    border-radius: 6px;
    font-size: 13px;
    color: #1e293b;
    outline: none;
    transition: border-color 0.15s;
  }

  .label-input:focus {
    border-color: #3b82f6;
    box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.15);
  }
</style>
