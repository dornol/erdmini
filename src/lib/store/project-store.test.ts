import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ERDSchema, ProjectIndex, SchemaSnapshot } from '#lib/types/erd.ts';
import { SchemaConflictError, type CanvasData, type SaveSchemaOptions, type StorageProvider } from '#lib/storage/types.ts';
import { canvasState, defaultSchema, erdStore } from './erd.svelte';
import { permissionStore } from './permission.svelte';
import { dialogStore } from './dialog.svelte';
import { snapshotStore } from './snapshot.svelte';
import { projectStore } from './project.svelte';

const TS = '2026-01-01T00:00:00.000Z';
const meta = (id: string) => ({ id, name: id, createdAt: TS, updatedAt: TS, lastOpenedAt: TS });

function schemaWith(name: string): ERDSchema {
  const schema = defaultSchema();
  schema.tables = [{ id: `t-${name}`, name, columns: [], foreignKeys: [], uniqueKeys: [], indexes: [], position: { x: 0, y: 0 } }];
  return schema;
}

/** Applies the server's rules: ownership comes from the index, and goes away with the schema. */
class ServerLikeProvider implements StorageProvider {
  index: ProjectIndex | null = null;
  schemas = new Map<string, ERDSchema>();
  revisions = new Map<string, number>();
  canvases = new Map<string, CanvasData>();
  owned = new Set<string>();
  snapshots: string[] = [];
  failing = new Set<string>();

  seed(...ids: string[]) {
    this.index = { version: '1', activeProjectId: ids[0], projects: ids.map(meta) };
    for (const id of ids) {
      this.owned.add(id);
      this.schemas.set(id, schemaWith(`table_${id}`));
    }
  }
  private check(key: string, id?: string) {
    if (this.failing.has(key)) throw new Error(`${key} (503)`);
    if (id && !this.owned.has(id)) throw new Error(`${key} (403)`);
  }
  async loadIndex() { this.check('loadIndex'); return structuredClone(this.index); }
  async saveIndex(index: ProjectIndex) {
    this.check('saveIndex');
    for (const p of index.projects) if (!this.schemas.has(p.id)) this.owned.add(p.id);
    this.index = structuredClone(index);
  }
  async loadSchema(id: string) { this.check(`loadSchema:${id}`); return this.owned.has(id) ? this.current(id) : null; }
  async saveSchema(id: string, schema: ERDSchema, { revision }: SaveSchemaOptions = {}) {
    this.check('saveSchema', id);
    const current = this.current(id);
    if (current && revision !== undefined && revision !== current.revision) throw new SchemaConflictError(current);
    if (current && revision === undefined) this.revisions.set(id, current.revision + 1);
    this.schemas.set(id, structuredClone(schema));
    return this.revisions.get(id) ?? 0;
  }
  /** What the MCP server does: change the stored schema and tell the open pages. */
  mcp(id: string, change: (schema: ERDSchema) => void) {
    const base = this.current(id)!.schema;
    const schema = structuredClone(base);
    change(schema);
    this.schemas.set(id, structuredClone(schema));
    this.revisions.set(id, (this.revisions.get(id) ?? 0) + 1);
    return { schema, base, revision: this.revisions.get(id)! };
  }
  private current(id: string) {
    const schema = this.schemas.get(id);
    return schema ? { schema: structuredClone(schema), revision: this.revisions.get(id) ?? 0 } : null;
  }
  async deleteSchema(id: string) { this.check('deleteSchema', id); this.schemas.delete(id); this.owned.delete(id); }
  async loadCanvasState(id: string) { this.check('loadCanvas'); return this.canvases.get(id) ?? null; }
  async saveCanvasState(id: string, data: CanvasData) { this.check('saveCanvas', id); this.canvases.set(id, data); }
  async deleteCanvasState(id: string) { this.check('deleteCanvas', id); this.canvases.delete(id); }
  async listSnapshots() { return []; }
  async saveSnapshot(id: string, _snapshot: SchemaSnapshot) { this.snapshots.push(id); }
  async loadSnapshot() { return null; }
  async deleteSnapshot() {}
  async loadLegacySchema() { return null; }
  async deleteLegacyKey() {}
}

const shown = () => erdStore.schema.tables.map((t) => t.name);
const stored = (provider: ServerLikeProvider, id: string) => provider.schemas.get(id)?.tables.map((t) => t.name);

describe('ProjectStore with server ownership rules', () => {
  let provider: ServerLikeProvider;

  beforeEach(() => {
    provider = new ServerLikeProvider();
    projectStore.previewing = false;
    projectStore.storageFull = false;
    permissionStore.set(null);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('duplicates a project the user owns and saves later edits and snapshots to the copy', async () => {
    provider.seed('a');
    await projectStore.init(provider);
    await projectStore.duplicateProject('a');
    const copy = projectStore.index.activeProjectId;
    expect(copy).not.toBe('a');
    expect(provider.index?.projects.map((p) => p.id)).toEqual(['a', copy]);
    expect(stored(provider, copy)).toEqual(['table_a']);
    await snapshotStore.create('on the copy');
    expect(provider.snapshots).toEqual([copy]);
  });

  it('does not broadcast a schema that was only opened, but does broadcast a restored one', async () => {
    provider.seed('a', 'b');
    await projectStore.init(provider);
    expect(erdStore.drainOperations()).toEqual([]);
    await projectStore.switchProject('b');
    expect(erdStore.drainOperations()).toEqual([]);
    const backup = { _type: 'erdmini_backup', index: { version: '1', activeProjectId: 'b', projects: [meta('b')] }, schemas: { b: schemaWith('restored') } };
    await projectStore.importAll(JSON.stringify(backup));
    expect(erdStore.drainOperations()).toMatchObject([{ kind: 'load-schema', schema: { tables: [{ name: 'restored' }] } }]);
  });

  it('does not write a project that was only opened, so a concurrent change survives', async () => {
    provider.seed('a', 'b');
    await projectStore.init(provider);
    provider.schemas.set('a', schemaWith('from_mcp'));
    await projectStore.saveCurrentSchema();
    expect(stored(provider, 'a')).toEqual(['from_mcp']);
    await projectStore.switchProject('b');
    expect(stored(provider, 'a')).toEqual(['from_mcp']);
    provider.schemas.set('b', schemaWith('from_mcp_b'));
    await projectStore.saveCurrentSchema();
    expect(stored(provider, 'b')).toEqual(['from_mcp_b']);
    expect(provider.index!.projects.map((p) => p.updatedAt)).toEqual([TS, TS]);
  });

  it('writes each edit once, retries a failed write and keeps saving the viewport', async () => {
    provider.seed('a');
    await projectStore.init(provider);
    const save = vi.spyOn(provider, 'saveSchema');
    canvasState.x = 42;
    await projectStore.saveCurrentSchema();
    expect(save).not.toHaveBeenCalled();
    expect(provider.canvases.get('a')).toMatchObject({ x: 42 });
    erdStore.updateTableName('t-table_a', 'renamed');
    provider.failing.add('saveSchema');
    await projectStore.saveCurrentSchema();
    expect(projectStore.storageFull).toBe(true);
    provider.failing.clear();
    await projectStore.saveCurrentSchema();
    expect(projectStore.storageFull).toBe(false);
    expect(stored(provider, 'a')).toEqual(['renamed']);
    await projectStore.saveCurrentSchema();
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('writes a synced change, and an undo back to the opened content', async () => {
    provider.seed('a');
    await projectStore.init(provider);
    const opened = structuredClone(provider.schemas.get('a')!);
    erdStore.loadSchemaFromMcp(schemaWith('synced'));
    provider.schemas.set('a', schemaWith('synced'));
    erdStore._isRemoteOp = false;
    erdStore.undo();
    await projectStore.saveCurrentSchema();
    expect(stored(provider, 'a')).toEqual(opened.tables.map((t) => t.name));
    erdStore.loadSchemaFromMcp(schemaWith('synced_again'));
    await projectStore.saveCurrentSchema();
    expect(stored(provider, 'a')).toEqual(['synced_again']);
    erdStore._isRemoteOp = false;
  });

  describe('changes made by MCP', () => {
    const column = (id: string) => ({ id, name: id, type: 'INT' as const, nullable: true, primaryKey: false, unique: false, autoIncrement: false });
    const addTable = (name: string) => (schema: ERDSchema) => { schema.tables.push(schemaWith(name).tables[0]); };
    /** What useAutoSave's effect does after every change. */
    const settle = () => { erdStore._isRemoteOp = false; };

    beforeEach(async () => {
      provider.seed('a');
      await projectStore.init(provider);
      erdStore.clearHistory();
      settle();
    });

    it('are merged when a save based on the older schema is refused', async () => {
      provider.mcp('a', addTable('from_mcp'));
      erdStore.updateTableName('t-table_a', 'edited');
      await projectStore.saveCurrentSchema();
      expect(shown()).toEqual(['edited', 'from_mcp']);
      expect(stored(provider, 'a')).toEqual(['edited', 'from_mcp']);
      expect(projectStore.storageFull).toBe(false);
      expect(projectStore.hasUnsavedEdits).toBe(false);
    });

    it('do not replace an edit that is not stored yet', async () => {
      erdStore.updateTableName('t-table_a', 'edited');
      projectStore.receiveSchema(provider.mcp('a', addTable('from_mcp')), 'mcp');
      expect(shown()).toEqual(['edited', 'from_mcp']);
      await projectStore.saveCurrentSchema();
      expect(stored(provider, 'a')).toEqual(['edited', 'from_mcp']);
    });

    it('are not written back by a page without edits, and can be undone', async () => {
      const save = vi.spyOn(provider, 'saveSchema');
      projectStore.receiveSchema(provider.mcp('a', addTable('from_mcp')), 'mcp');
      settle();
      await projectStore.saveCurrentSchema();
      expect(save).not.toHaveBeenCalled();
      erdStore.undo();
      await projectStore.saveCurrentSchema();
      expect(stored(provider, 'a')).toEqual(['table_a']);
    });

    it('are applied once when the notice arrives after the refused save', async () => {
      const notice = provider.mcp('a', addTable('from_mcp'));
      erdStore.updateTableName('t-table_a', 'edited');
      await projectStore.saveCurrentSchema();
      settle();
      erdStore.deleteTable('t-from_mcp');
      projectStore.receiveSchema(notice, 'mcp');
      expect(shown()).toEqual(['edited']);
    });

    it('that arrive while a save is running are stored together with it', async () => {
      erdStore.updateTableName('t-table_a', 'edited');
      const real = provider.saveSchema.bind(provider);
      vi.spyOn(provider, 'saveSchema').mockImplementationOnce(async (...args) => {
        const revision = await real(...args);
        projectStore.receiveSchema(provider.mcp('a', addTable('from_mcp')), 'mcp');
        return revision;
      });
      await projectStore.saveCurrentSchema();
      expect(shown()).toEqual(['edited', 'from_mcp']);
      expect(stored(provider, 'a')).toEqual(['edited', 'from_mcp']);
      expect(projectStore.hasUnsavedEdits).toBe(false);
    });

    it('are not reverted by the older schema in a late refusal', async () => {
      erdStore.updateTableName('t-table_a', 'edited');
      provider.mcp('a', addTable('first'));
      vi.spyOn(provider, 'saveSchema').mockImplementationOnce(async () => {
        const older = (await provider.loadSchema('a'))!;
        projectStore.receiveSchema(provider.mcp('a', addTable('second')), 'mcp');
        throw new SchemaConflictError(older);
      });
      await projectStore.saveCurrentSchema();
      expect(stored(provider, 'a')).toEqual(['edited', 'first', 'second']);
    });

    it('include an earlier one whose notice was missed', async () => {
      provider.mcp('a', addTable('missed'));
      projectStore.receiveSchema(provider.mcp('a', addTable('noticed')), 'mcp');
      expect(shown()).toEqual(['table_a', 'missed', 'noticed']);
    });

    it('keep what a peer added and deleted meanwhile', () => {
      // Peers' operations are on screen before this page stores anything.
      erdStore._isRemoteOp = true;
      erdStore.schema.tables = [...erdStore.schema.tables, schemaWith('from_peer').tables[0]];
      projectStore.receiveSchema(provider.mcp('a', (s) => { s.tables[0].columns.push(column('c1')); }), 'mcp');
      expect(shown()).toEqual(['table_a', 'from_peer']);
      expect(erdStore.schema.tables[0].columns.map((c) => c.id)).toEqual(['c1']);
    });

    it('survive an edit sent while the page closes, which is merged if the page returns', async () => {
      provider.mcp('a', addTable('from_mcp'));
      erdStore.updateTableName('t-table_a', 'edited');
      projectStore.saveOnExit();
      expect(stored(provider, 'a')).toEqual(['table_a', 'from_mcp']);
      await vi.waitFor(() => expect(stored(provider, 'a')).toEqual(['edited', 'from_mcp']));
    });

    it('stop after a few attempts when every retry is refused', async () => {
      const save = vi.spyOn(provider, 'saveSchema').mockImplementation(async () => {
        provider.mcp('a', addTable(`t${provider.revisions.get('a')}`));
        throw new SchemaConflictError((await provider.loadSchema('a'))!);
      });
      erdStore.updateTableName('t-table_a', 'edited');
      await projectStore.saveCurrentSchema();
      expect(save).toHaveBeenCalledTimes(5);
      expect(projectStore.storageFull).toBe(true);
      expect(shown()[0]).toBe('edited');
    });

    it('reach a reconnecting page without losing its edits, and replace a viewer\'s copy', async () => {
      erdStore.updateTableName('t-table_a', 'offline_edit');
      provider.mcp('a', addTable('from_mcp'));
      projectStore.receiveSchema((await provider.loadSchema('a'))!, 'sync');
      expect(shown()).toEqual(['offline_edit', 'from_mcp']);
      permissionStore.set('viewer');
      projectStore.receiveSchema((await provider.loadSchema('a'))!, 'sync');
      expect(shown()).toEqual(['table_a', 'from_mcp']);
    });
  });

  it('opens a shared project once and reports one that is gone', async () => {
    provider.seed('a');
    await projectStore.init(provider);
    provider.owned.add('b');
    provider.schemas.set('b', schemaWith('theirs'));
    expect(await projectStore.loadSharedProject('b', 'B')).toBe(true);
    expect(shown()).toEqual(['theirs']);
    expect(await projectStore.loadSharedProject('gone', 'Gone')).toBe(false);
    expect(projectStore.index.projects.map((p) => p.id)).toEqual(['a', 'b']);
  });

  it('keeps the open project and index when a new project cannot be stored', async () => {
    provider.seed('a');
    await projectStore.init(provider);
    const save = vi.spyOn(provider, 'saveSchema').mockImplementation(async (id, schema) => {
      if (!provider.schemas.has(id)) throw new Error('503');
      provider.schemas.set(id, structuredClone(schema));
      return 0;
    });
    await expect(projectStore.createProject('new')).rejects.toThrow('503');
    save.mockRestore();
    expect(projectStore.index.activeProjectId).toBe('a');
    expect(provider.index?.projects.map((p) => p.id)).toEqual(['a']);
    expect(shown()).toEqual(['table_a']);
  });

  it('deletes schema and canvas and removes the project from the index', async () => {
    provider.seed('a', 'b');
    provider.canvases.set('b', { x: 1, y: 2, scale: 1 });
    await projectStore.init(provider);
    await projectStore.deleteProject('b');
    expect(provider.schemas.has('b')).toBe(false);
    expect(provider.canvases.has('b')).toBe(false);
    expect(provider.index?.projects.map((p) => p.id)).toEqual(['a']);
  });

  it('keeps a project listed when deleting it fails', async () => {
    provider.seed('a', 'b');
    await projectStore.init(provider);
    provider.failing.add('deleteSchema');
    await expect(projectStore.deleteProject('b')).rejects.toThrow();
    expect(projectStore.index.projects.map((p) => p.id)).toEqual(['a', 'b']);
  });

  it('restores a backup holding projects that are new to this account', async () => {
    provider.seed('a');
    await projectStore.init(provider);
    const backup = { _type: 'erdmini_backup', index: { version: '1', activeProjectId: 'n', projects: [meta('a'), meta('n')] }, schemas: { a: schemaWith('restored_a'), n: schemaWith('restored_n') } };
    expect(await projectStore.importAll(JSON.stringify(backup))).toEqual({ ok: true });
    expect(stored(provider, 'a')).toEqual(['restored_a']);
    expect(stored(provider, 'n')).toEqual(['restored_n']);
    expect(shown()).toEqual(['restored_n']);
  });

  it('leaves the index alone and refuses to save when a schema fails to load', async () => {
    provider.seed('a', 'b');
    provider.failing.add('loadSchema:a');
    await projectStore.init(provider);
    expect(projectStore.loadError).toBe(true);
    expect(projectStore.safeToSave).toBe(false);
    await projectStore.saveCurrentSchema();
    expect(provider.index?.projects.map((p) => p.id)).toEqual(['a', 'b']);
    expect(stored(provider, 'a')).toEqual(['table_a']);
  });

  it('does not treat a failed index load as an empty account', async () => {
    provider.seed('a', 'b');
    provider.failing.add('loadIndex');
    await projectStore.init(provider);
    expect(projectStore.loadError).toBe(true);
    expect(provider.index?.projects).toHaveLength(2);
  });

  it('still prunes a project whose access was revoked', async () => {
    provider.seed('a', 'b');
    provider.owned.delete('a');
    await projectStore.init(provider);
    expect(projectStore.loadError).toBe(false);
    expect(provider.index?.projects.map((p) => p.id)).toEqual(['b']);
    expect(shown()).toEqual(['table_b']);
  });

  it('stays on the current project when switching fails', async () => {
    provider.seed('a', 'b');
    await projectStore.init(provider);
    const alert = vi.spyOn(dialogStore, 'alert').mockResolvedValue(true);
    provider.failing.add('loadSchema:b');
    await projectStore.switchProject('b');
    expect(alert).toHaveBeenCalledOnce();
    expect(projectStore.index.activeProjectId).toBe('a');
    await projectStore.saveCurrentSchema();
    expect(stored(provider, 'b')).toEqual(['table_b']);
    alert.mockRestore();
  });

  it('opens a project whose viewport cannot be read', async () => {
    provider.seed('a');
    provider.failing.add('loadCanvas');
    await projectStore.init(provider);
    expect(projectStore.loadError).toBe(false);
    expect(shown()).toEqual(['table_a']);
    expect(canvasState.scale).toBe(1);
  });

  it('never saves a previewed share link and reopens the project afterwards', async () => {
    provider.seed('a');
    await projectStore.init(provider);
    await projectStore.previewSchema(schemaWith('shared'));
    expect(shown()).toEqual(['shared']);
    expect(permissionStore.isReadOnly).toBe(true);
    // The periodic refresh used to restore the owner's own permission here.
    permissionStore.set('owner');
    expect(projectStore.safeToSave).toBe(false);
    await projectStore.saveCurrentSchema();
    await projectStore.saveCurrentCanvas();
    expect(stored(provider, 'a')).toEqual(['table_a']);
    await projectStore.switchProject('a');
    expect(projectStore.previewing).toBe(false);
    expect(shown()).toEqual(['table_a']);
  });

  describe('leaving the page', () => {
    const saves = () => vi.spyOn(provider, 'saveSchema');

    it('has nothing to store after opening or saving a project', async () => {
      provider.seed('a');
      await projectStore.init(provider);
      const save = saves();
      expect(projectStore.hasUnsavedEdits).toBe(false);
      projectStore.saveOnExit();
      expect(save).not.toHaveBeenCalled();
      erdStore.addTable();
      expect(projectStore.hasUnsavedEdits).toBe(true);
      await projectStore.saveCurrentSchema();
      expect(projectStore.hasUnsavedEdits).toBe(false);
    });

    it('sends the latest edit at once, even while an older save is in flight', async () => {
      provider.seed('a');
      await projectStore.init(provider);
      let finish = () => {};
      const save = saves().mockImplementationOnce(() => new Promise<number>((resolve) => { finish = () => resolve(0); }));
      erdStore.addTable();
      const older = projectStore.saveCurrentSchema();
      erdStore.addTable();
      projectStore.saveOnExit();
      expect(save).toHaveBeenCalledTimes(2);
      expect(save).toHaveBeenLastCalledWith('a', expect.objectContaining({ tables: expect.any(Array) }), { revision: 0, leaving: true });
      expect(stored(provider, 'a')).toHaveLength(3);
      finish();
      await older;
    });

    it('never stores a previewed share link', async () => {
      provider.seed('a');
      await projectStore.init(provider);
      await projectStore.previewSchema(schemaWith('shared'));
      const save = saves();
      projectStore.saveOnExit();
      expect(save).not.toHaveBeenCalled();
      expect(projectStore.closingLosesEdits).toBe(false);
    });

    it('warns only about unsaved edits over the limit of the storage', async () => {
      provider.seed('a');
      await projectStore.init(provider);
      const limited = provider as StorageProvider & { exitSaveLimit?: number };
      limited.exitSaveLimit = 10;
      expect(projectStore.closingLosesEdits).toBe(false);
      erdStore.addTable();
      expect(projectStore.closingLosesEdits).toBe(true);
      limited.exitSaveLimit = 1_000_000;
      expect(projectStore.closingLosesEdits).toBe(false);
      limited.exitSaveLimit = undefined;
      expect(projectStore.closingLosesEdits).toBe(false);
    });
  });
});
