import type { ERDSchema, ProjectIndex, ProjectMeta } from '#lib/types/erd.ts';
import { SchemaConflictError, type CanvasData, type StorageProvider, type StoredSchema } from '#lib/storage/types.ts';
import { erdStore, defaultSchema, canvasState } from '#lib/store/erd.svelte.ts';
import { snapshotStore } from '#lib/store/snapshot.svelte.ts';
import { authStore } from '#lib/store/auth.svelte.ts';
import { permissionStore } from '#lib/store/permission.svelte.ts';
import { dialogStore } from '#lib/store/dialog.svelte.ts';
import * as m from '#lib/paraglide/messages.js';
import { generateId, now } from '#lib/utils/common.ts';
import { mergeSchemas, sameContent } from '#lib/utils/schema-merge.ts';
import { normalizeSchema } from '#lib/utils/schema-normalize.ts';

function migrateSchema(schema: ERDSchema): ERDSchema {
  normalizeSchema(schema);
  return schema;
}

/** The project as storage has it: `content` is its JSON without the time stamp. */
interface StoredState { id: string; opVersion: number; content: string; revision?: number }

/** Merging again is only needed when another change arrives during the retry. */
const MAX_SAVE_ATTEMPTS = 5;

class ProjectStore {
  index = $state<ProjectIndex>({ version: '1', activeProjectId: '', projects: [] });
  storageFull = $state(false);
  /** Storage could not be read. Nothing may be saved until the page reloads successfully. */
  loadError = $state(false);
  /** A share link is on screen; it belongs to no project and must never be saved into one. */
  previewing = $state(false);
  private _initialized = $state(false);
  private _loading = $state(false);
  private provider!: StorageProvider;
  private _saving: Promise<void> | null = null;
  /** The open project as storage last had it, from opening or saving it. */
  private _stored: StoredState | null = null;

  get initialized(): boolean {
    return this._initialized;
  }

  /** True when it's safe for auto-save to write (init done, no async project switch in progress) */
  get safeToSave(): boolean {
    return this._initialized && !this._loading && !this.loadError && !this.previewing;
  }

  async init(provider: StorageProvider) {
    this.provider = provider;
    this._loading = true;
    this.loadError = false;
    try {
      await this.migrate();
      this._initialized = true;
    } catch (e) {
      console.error('[projectStore] Failed to load projects', e);
      this.loadError = true;
    } finally {
      this._loading = false;
    }
  }

  private async migrate() {
    const existingIndex = await this.provider.loadIndex();
    if (existingIndex) {
      this.index = existingIndex;
      if (this.index.activeProjectId) {
        await this.loadProjectSchema(this.index.activeProjectId);
      }
      return;
    }

    // Migrate legacy localStorage schema (local mode)
    const legacyRaw = await this.provider.loadLegacySchema();
    if (legacyRaw) {
      const id = generateId();
      const ts = now();
      const meta: ProjectMeta = {
        id,
        name: 'My Project',
        createdAt: ts,
        updatedAt: ts,
        lastOpenedAt: ts,
      };
      this.index = { version: '1', activeProjectId: id, projects: [meta] };
      let schema: ERDSchema;
      try { schema = migrateSchema(JSON.parse(legacyRaw)); } catch { schema = defaultSchema(); }
      await this.provider.saveSchema(id, schema);
      await this.saveIndex();
      await this.provider.deleteLegacyKey();
      erdStore.loadSchema(schema);
      return;
    }

    // No existing data — show welcome screen (no auto-create)
    this.index = { version: '1', activeProjectId: '', projects: [] };
    erdStore.loadSchema(defaultSchema());
  }

  /**
   * Load schema for a project. Returns false if the project is inaccessible
   * (e.g. shared access revoked → 403), in which case the project is pruned
   * from the index and a fallback is attempted. A storage failure is not
   * inaccessibility: it blocks saving and throws, leaving the index alone.
   */
  private async loadProjectSchema(projectId: string, preloaded?: StoredSchema | null): Promise<boolean> {
    let stored = preloaded;
    if (stored === undefined) {
      try {
        stored = await this.provider.loadSchema(projectId);
      } catch (e) {
        // The canvas may still hold another project's schema.
        this.loadError = true;
        throw e;
      }
    }
    if (!stored) {
      // Project inaccessible — prune from index
      const had = this.index.projects.some((p) => p.id === projectId);
      if (had) {
        this.index.projects = this.index.projects.filter((p) => p.id !== projectId);
        if (this.index.projects.length > 0) {
          this.index.activeProjectId = this.index.projects[0].id;
          await this.saveIndex();
          return this.loadProjectSchema(this.index.activeProjectId);
        }
        // No projects left — save empty index (bypass the guard)
        this.index.activeProjectId = '';
        await this.provider.saveIndex($state.snapshot(this.index) as ProjectIndex);
      }
      this.showSchema(defaultSchema());
      return false;
    }
    // The viewport is not worth failing for once the schema has loaded.
    const canvas = await this.provider.loadCanvasState(projectId).catch(() => null);
    this.showSchema(migrateSchema(stored.schema), canvas, stored.revision);
    return true;
  }

  private showSchema(schema: ERDSchema, canvas?: CanvasData | null, revision?: number) {
    erdStore.loadSchema(schema);
    // Opening a stored schema is not an edit: broadcast, it would replace peers' newer work.
    erdStore.drainOperations();
    this._stored = { ...this.currentState(this.index.activeProjectId, $state.snapshot(erdStore.schema) as ERDSchema), revision };
    canvasState.x = canvas?.x ?? 0;
    canvasState.y = canvas?.y ?? 0;
    canvasState.scale = canvas?.scale ?? 1;
    this.previewing = false;
  }

  /** Show a schema from a share link without making it part of any project. */
  async previewSchema(schema: ERDSchema) {
    if (!permissionStore.isReadOnly) await this.saveCurrentSchema();
    this.previewing = true;
    permissionStore.set('viewer');
    erdStore.clearHistory();
    erdStore.loadSchema(schema);
  }

  /**
   * Store a new project and open it. The index goes first because the server
   * grants ownership from it; the open project changes only once both writes
   * succeed, so a failure cannot leave one project's schema under another's id.
   */
  private async addProject(meta: ProjectMeta, schema: ERDSchema) {
    const previous = $state.snapshot(this.index) as ProjectIndex;
    const next: ProjectIndex = { ...previous, activeProjectId: meta.id, projects: [...previous.projects, meta] };
    await this.provider.saveIndex(next);
    let revision: number | undefined;
    try {
      revision = await this.provider.saveSchema(meta.id, schema);
    } catch (e) {
      await this.provider.saveIndex(previous).catch(() => {});
      throw e;
    }
    this.index = next;
    erdStore.clearHistory();
    this.showSchema(schema, null, revision);
    await snapshotStore.init(this.provider, meta.id);
  }

  private async saveIndex() {
    if (this.index.projects.length === 0 && this._initialized) {
      console.warn('[projectStore] Refusing to save empty project index');
      return;
    }
    await this.provider.saveIndex($state.snapshot(this.index) as ProjectIndex);
  }

  get activeProject(): ProjectMeta | undefined {
    return this.index.projects.find((p) => p.id === this.index.activeProjectId);
  }

  async saveCurrentSchema() {
    await this.queueSave(async () => {
      const id = this.index.activeProjectId;
      if (id) await this.saveProjectState(id);
    });
  }

  async saveCurrentCanvas() {
    await this.queueSave(async () => {
      const id = this.index.activeProjectId;
      if (!id) return;
      try {
        await this.provider.saveCanvasState(id, {
          x: canvasState.x, y: canvasState.y, scale: canvasState.scale,
        });
        // A successful viewport write must not hide a failed schema save.
      } catch {
        this.storageFull = true;
      }
    });
  }

  private async queueSave(save: () => Promise<void>) {
    // A caller switching projects/locales must flush its latest edits, even if
    // an older autosave is still in flight. Serialize instead of dropping it.
    while (this._saving) await this._saving;
    if (this._loading || this.loadError || this.previewing) return;
    const saving = save();
    this._saving = saving;
    try {
      await saving;
    } finally {
      this._saving = null;
    }
  }

  private currentState(id: string, schema: ERDSchema): StoredState {
    const { updatedAt: _loadTime, ...content } = schema;
    return { id, opVersion: erdStore._opVersion, content: JSON.stringify(content) };
  }

  private isStored(current: StoredState) {
    // The version catches local edits that end at the same content, such as undoing a sync.
    return this._stored?.id === current.id && this._stored.opVersion === current.opVersion
      && this._stored.content === current.content;
  }

  /** The open project if it has edits storage does not have yet. */
  private unsavedProject() {
    const id = this.index.activeProjectId;
    if (!id || !this.safeToSave) return null;
    const schema = $state.snapshot(erdStore.schema) as ERDSchema;
    const current = this.currentState(id, schema);
    return this.isStored(current) ? null : { id, schema, current };
  }

  get hasUnsavedEdits(): boolean {
    return this.unsavedProject() !== null;
  }

  /** True when the unsaved edits are too large to store while the page closes. */
  get closingLosesEdits(): boolean {
    const unsaved = this.unsavedProject();
    const limit = this.provider?.exitSaveLimit;
    return !!unsaved && limit !== undefined && new Blob([JSON.stringify(unsaved.schema)]).size > limit;
  }

  /** Store unsaved edits while the page closes. It cannot wait for a save already in flight. */
  saveOnExit(): void {
    const unsaved = this.unsavedProject();
    if (!unsaved) return;
    // The page may come back from the back/forward cache, so record the result.
    const base = this._stored;
    this.provider.saveSchema(unsaved.id, unsaved.schema, { revision: base?.revision, leaving: true }).then(
      (revision) => { if (this._stored === base) this._stored = { ...unsaved.current, revision }; },
      (e) => {
        // Not reached if the page is gone: then the change that caused the conflict stays.
        if (e instanceof SchemaConflictError) void this.saveCurrentSchema();
        else this.storageFull = true;
      },
    );
  }

  /** Store the open project if it was edited. Returns whether anything was written. */
  private async saveChanges(id: string): Promise<boolean> {
    for (let attempt = 1; attempt <= MAX_SAVE_ATTEMPTS; attempt++) {
      const schema = $state.snapshot(erdStore.schema) as ERDSchema;
      const current = this.currentState(id, schema);
      // Writing back what was only opened would undo changes made meanwhile by MCP or a peer.
      if (this.isStored(current)) return attempt > 1;
      const base = this._stored;
      try {
        const revision = await this.provider.saveSchema(id, schema, { revision: base?.revision });
        if (this._stored === base) {
          this._stored = { ...current, revision };
          return true;
        }
        // A change arrived during the save and was merged on screen: store the result too.
      } catch (e) {
        if (!(e instanceof SchemaConflictError)) throw e;
        // Unless a newer change was merged during the save, bring in the one that caused the refusal.
        if (this._stored === base) this.mergeStored(e.current, 'mcp');
        if (attempt === MAX_SAVE_ATTEMPTS) throw e;
      }
    }
    return true;
  }

  /**
   * The server sent the stored schema: MCP changed it, or this page reconnected.
   * Edits not stored yet are kept and saved on top of it.
   */
  receiveSchema(message: StoredSchema & { base?: ERDSchema }, source: 'mcp' | 'sync') {
    // Not in the open project yet: what is being loaded is at least as new, or the next save merges.
    if (this._loading || this.loadError || this.previewing) return;
    const known = this._stored?.id === this.index.activeProjectId ? this._stored.revision : undefined;
    const { revision, base } = message;
    // A refused save has already brought this change in.
    if (source === 'mcp' && revision !== undefined && known !== undefined && revision <= known) return;
    // The message explains only the latest change. If one was missed, compare with the last stored state.
    const complete = known === undefined || revision === known + 1;
    this.mergeStored(message, source, complete ? base : undefined);
  }

  /** Bring a stored schema onto the screen, keeping edits made since `base`. */
  private mergeStored({ schema: remote, revision }: StoredSchema, source: 'mcp' | 'sync', base?: ERDSchema) {
    const id = this.index.activeProjectId;
    normalizeSchema(remote);
    // A viewer has no edits to keep, and nothing it was sent by peers counts as stored.
    if (!base && this._stored?.id === id && !permissionStore.isReadOnly) base = { ...JSON.parse(this._stored.content), updatedAt: '' };
    if (base) normalizeSchema(base);
    const local = $state.snapshot(erdStore.schema) as ERDSchema;
    const merged = base ? mergeSchemas(base, local, remote) : remote;
    this._stored = { ...this.currentState(id, remote), revision };
    if (sameContent({ ...merged, updatedAt: '' }, { ...local, updatedAt: '' })) return;
    if (source === 'mcp') {
      erdStore.loadSchemaFromMcp(merged);
    } else {
      erdStore._isRemoteOp = true;
      erdStore.loadSchema(merged);
    }
  }

  private async saveProjectState(id: string) {
    try {
      const changed = await this.saveChanges(id);
      await this.provider.saveCanvasState(id, {
        x: canvasState.x, y: canvasState.y, scale: canvasState.scale,
      });
      this.storageFull = false;
      const meta = this.index.projects.find((p) => p.id === id);
      if (changed && meta) {
        meta.updatedAt = now();
        await this.saveIndex();
      }
    } catch {
      this.storageFull = true;
    }
  }

  async switchProject(id: string) {
    if ((id === this.index.activeProjectId && !this.previewing) || this._loading) return;
    await this.saveCurrentSchema();
    this._loading = true;
    try {
      let schema: StoredSchema | null;
      try {
        schema = await this.provider.loadSchema(id);
      } catch {
        // Stay on the current project instead of saving its schema under the new id.
        void dialogStore.alert(m.project_load_failed());
        return;
      }
      erdStore.clearHistory();
      this.index.activeProjectId = id;
      const meta = this.index.projects.find((p) => p.id === id);
      if (meta) meta.lastOpenedAt = now();
      const ok = await this.loadProjectSchema(id, schema);
      if (ok) await this.saveIndex();
      if (this.index.activeProjectId) {
        await snapshotStore.init(this.provider, this.index.activeProjectId);
      }
    } finally {
      this._loading = false;
    }
  }

  async createProject(name: string) {
    if (this._loading) return;
    await this.saveCurrentSchema();
    this._loading = true;
    try {
      const id = generateId();
      const ts = now();
      const meta: ProjectMeta = {
        id,
        name: name || 'My Project',
        createdAt: ts,
        updatedAt: ts,
        lastOpenedAt: ts,
      };
      await this.addProject(meta, defaultSchema());
    } finally {
      this._loading = false;
    }
  }

  async renameProject(id: string, name: string) {
    const meta = this.index.projects.find((p) => p.id === id);
    if (!meta) return;
    meta.name = name;
    meta.updatedAt = now();
    await this.saveIndex();
  }

  async deleteProject(id: string) {
    if (this.index.projects.length <= 1 || this._loading) return;
    // Finish outstanding schema/canvas writes before removing their records.
    while (this._saving) await this._saving;
    if (this.index.projects.length <= 1 || this._loading) return;
    this._loading = true;
    try {
      // Canvas first: deleting the schema also removes the owner permission.
      await this.provider.deleteCanvasState(id);
      await this.provider.deleteSchema(id);
      this.index.projects = this.index.projects.filter((p) => p.id !== id);
      if (this.index.activeProjectId === id) {
        const next = this.index.projects[0];
        this.index.activeProjectId = next.id;
        next.lastOpenedAt = now();
        await this.saveIndex();
        erdStore.clearHistory();
        await this.loadProjectSchema(next.id);
        await snapshotStore.init(this.provider, next.id);
      } else {
        await this.saveIndex();
      }
    } finally {
      this._loading = false;
    }
  }

  /** Add a project someone shared to the list and open it. Returns false if it cannot be opened. */
  async loadSharedProject(projectId: string, name: string): Promise<boolean> {
    if (this._loading) return false;
    await this.saveCurrentSchema();
    // Check if project already exists in our index
    const existing = this.index.projects.find((p) => p.id === projectId);
    if (existing) {
      // Already exists — just switch to it
      await this.switchProject(projectId);
      return true;
    }
    this._loading = true;
    try {
      const stored = await this.provider.loadSchema(projectId);
      if (!stored) return false;
      // Add as a new project entry pointing to the shared schema
      const ts = now();
      const meta: ProjectMeta = {
        id: projectId,
        name: `[shared] ${name}`,
        createdAt: ts,
        updatedAt: ts,
        lastOpenedAt: ts,
      };
      const canvas = await this.provider.loadCanvasState(projectId);
      this.index.projects = [...this.index.projects, meta];
      this.index.activeProjectId = projectId;
      erdStore.clearHistory();
      this.showSchema(migrateSchema(stored.schema), canvas, stored.revision);
      await this.saveIndex();
      await snapshotStore.init(this.provider, projectId);
      return true;
    } finally {
      this._loading = false;
    }
  }

  async createProjectWithSchema(name: string, schema: ERDSchema) {
    if (this._loading) return;
    await this.saveCurrentSchema();
    this._loading = true;
    try {
      const id = generateId();
      const ts = now();
      const meta: ProjectMeta = {
        id,
        name: name || 'Shared Project',
        createdAt: ts,
        updatedAt: ts,
        lastOpenedAt: ts,
      };
      await this.addProject(meta, schema);
    } finally {
      this._loading = false;
    }
  }

  async exportAll(): Promise<string> {
    await this.saveCurrentSchema();
    const backup: Record<string, unknown> = {
      _type: 'erdmini_backup',
      _version: 1,
      index: $state.snapshot(this.index),
      schemas: {} as Record<string, unknown>,
    };
    const schemas = backup.schemas as Record<string, unknown>;
    for (const proj of this.index.projects) {
      const stored = await this.provider.loadSchema(proj.id);
      schemas[proj.id] = stored?.schema ?? null;
    }
    return JSON.stringify(backup, null, 2);
  }

  async importAll(json: string): Promise<{ ok: boolean; error?: string }> {
    if (this._loading) return { ok: false, error: 'Operation in progress' };
    this._loading = true;
    try {
      const backup = JSON.parse(json);
      if (backup._type !== 'erdmini_backup') {
        return { ok: false, error: 'Invalid backup file' };
      }
      const index = backup.index as ProjectIndex;
      const schemas = backup.schemas as Record<string, unknown>;
      if (!index?.projects?.length) {
        return { ok: false, error: 'No projects in backup' };
      }
      // Projects new to this server need the index first to be granted ownership.
      const knownIds = new Set(this.index.projects.map((p) => p.id));
      const added = index.projects.filter((p) => !knownIds.has(p.id) && schemas[p.id]);
      const previous = $state.snapshot(this.index) as ProjectIndex;
      if (added.length > 0) {
        try {
          await this.provider.saveIndex({ ...previous, projects: [...previous.projects, ...added] });
        } catch {
          // Not allowed to create projects: those fail below, existing ones still restore.
        }
      }
      const failedIds = new Set<string>();
      for (const proj of index.projects) {
        const schema = schemas[proj.id];
        if (schema) {
          try {
            await this.provider.saveSchema(proj.id, schema as ERDSchema);
          } catch {
            failedIds.add(proj.id);
          }
        } else if (!knownIds.has(proj.id)) {
          failedIds.add(proj.id);
        }
      }
      // Exclude projects that failed to save (e.g. no permission)
      if (failedIds.size > 0) {
        index.projects = index.projects.filter((p) => !failedIds.has(p.id));
      }
      if (index.projects.length === 0) {
        if (added.length > 0) await this.provider.saveIndex(previous).catch(() => {});
        return { ok: false, error: 'No projects could be restored (permission denied)' };
      }
      if (!index.projects.some((p) => p.id === index.activeProjectId)) {
        index.activeProjectId = index.projects[0].id;
      }
      this.index = index;
      await this.saveIndex();
      erdStore.clearHistory();
      await this.loadProjectSchema(this.index.activeProjectId);
      // Peers in the restored project must take it over, or their next save would undo it.
      if (this.index.activeProjectId === previous.activeProjectId) {
        erdStore.loadSchema($state.snapshot(erdStore.schema) as ERDSchema);
      }
      await snapshotStore.init(this.provider, this.index.activeProjectId);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    } finally {
      this._loading = false;
    }
  }

  async duplicateProject(id: string) {
    if (this._loading) return;
    const src = this.index.projects.find((p) => p.id === id);
    if (!src) return;
    if (id === this.index.activeProjectId) {
      await this.saveCurrentSchema();
    }
    this._loading = true;
    try {
      const newId = generateId();
      const ts = now();
      const meta: ProjectMeta = {
        id: newId,
        name: `${src.name} (copy)`,
        createdAt: ts,
        updatedAt: ts,
        lastOpenedAt: ts,
      };
      const stored = await this.provider.loadSchema(id);
      await this.addProject(meta, stored ? migrateSchema(stored.schema) : defaultSchema());
    } finally {
      this._loading = false;
    }
  }
}

export const projectStore = new ProjectStore();
