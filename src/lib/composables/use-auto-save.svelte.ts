import { erdStore, canvasState } from '#lib/store/erd.svelte.ts';
import { projectStore } from '#lib/store/project.svelte.ts';
import { permissionStore } from '#lib/store/permission.svelte.ts';
import { deriveLabel } from '#lib/utils/history-labels.ts';
import type { ERDSchema } from '#lib/types/erd.ts';

/**
 * Sets up auto-save and undo snapshot derivation.
 * Must be called during component initialization.
 * Returns a cleanup function for the save timer.
 */
export function useAutoSave(): () => void {
  let prevUpdatedAt = $state(erdStore.schema.updatedAt);
  let prevSchemaSnap: string = JSON.stringify($state.snapshot(erdStore.schema));
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let canvasSaveTimer: ReturnType<typeof setTimeout> | undefined;

  $effect(() => {
    const cur = erdStore.schema.updatedAt;
    if (cur !== prevUpdatedAt) {
      // Capture-and-clear: Svelte 5 batches sync state changes, so callers
      // can't clear these flags via try/finally — the effect would see the
      // final value (false) and misclassify the change as local.
      const skip =
        erdStore._isUndoRedoing || erdStore._isRemoteOp || erdStore._isLoadingSchema;
      erdStore._isUndoRedoing = false;
      erdStore._isRemoteOp = false;
      erdStore._isLoadingSchema = false;
      if (!skip) {
        const prevSchema: ERDSchema = JSON.parse(prevSchemaSnap);
        const curSchema = $state.snapshot(erdStore.schema) as ERDSchema;
        // Reimporting identical data can advance updatedAt without an edit.
        const { updatedAt: _previousTime, ...previousContent } = prevSchema;
        const { updatedAt: _currentTime, ...currentContent } = curSchema;
        if (JSON.stringify(previousContent) !== JSON.stringify(currentContent)) {
          const result = deriveLabel(prevSchema, curSchema);
          erdStore.pushSnapshotRaw(prevSchemaSnap, result.label, result.detail);
        }
      }
      prevUpdatedAt = cur;
      prevSchemaSnap = JSON.stringify($state.snapshot(erdStore.schema));
    }
    if (projectStore.safeToSave && !permissionStore.isReadOnly) {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(async () => { if (projectStore.safeToSave && !permissionStore.isReadOnly) await projectStore.saveCurrentSchema(); }, 300);
    }
  });

  $effect(() => {
    const projectId = projectStore.index.activeProjectId;
    // Track viewport navigation without rewriting schema data or undo history.
    void canvasState.x;
    void canvasState.y;
    void canvasState.scale;
    clearTimeout(canvasSaveTimer);
    if (!projectId || !projectStore.safeToSave || permissionStore.isReadOnly) return;
    canvasSaveTimer = setTimeout(async () => {
      if (projectStore.safeToSave && !permissionStore.isReadOnly && projectStore.index.activeProjectId === projectId) {
        await projectStore.saveCurrentCanvas();
      }
    }, 300);
  });

  // Edits wait 300ms for the autosave, so save them at once when the page goes away.
  let closing = false;
  const saveNow = () => {
    if (!permissionStore.isReadOnly && projectStore.hasUnsavedEdits) void projectStore.saveCurrentSchema();
  };
  const onBeforeUnload = (e: BeforeUnloadEvent) => {
    if (permissionStore.isReadOnly || !projectStore.closingLosesEdits) return;
    // Let the browser ask before leaving; the save usually finishes meanwhile.
    saveNow();
    e.preventDefault();
  };
  const onPageHide = () => {
    closing = true;
    if (!permissionStore.isReadOnly) projectStore.saveOnExit();
  };
  const onPageShow = () => { closing = false; };
  // Mobile browsers may end a hidden tab without any further event.
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden' && !closing) saveNow();
  };
  $effect(() => {
    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  });

  return () => {
    clearTimeout(saveTimer);
    clearTimeout(canvasSaveTimer);
    // Another page of the app is opening.
    saveNow();
  };
}
