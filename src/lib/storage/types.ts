import type { ProjectIndex, ERDSchema, SchemaSnapshot } from '#lib/types/erd.ts';

export interface CanvasData {
  x: number;
  y: number;
  scale: number;
}

export interface StoredSchema {
  schema: ERDSchema;
  /** Counts the changes made outside the editor, such as by MCP. Unset where that cannot happen. */
  revision?: number;
}

/** The save was refused: the stored schema holds a change this page has not seen yet. */
export class SchemaConflictError extends Error {
  constructor(readonly current: StoredSchema) {
    super('The stored schema was changed elsewhere');
  }
}

export interface SaveSchemaOptions {
  /** The revision the schema is based on; the save is refused if it is no longer the current one. Unset: replace whatever is stored. */
  revision?: number;
  /** The page is closing, so the write must not depend on it staying open. */
  leaving?: boolean;
}

export interface StorageProvider {
  /** Largest schema, in bytes of JSON, that `saveSchema` can still store while the page closes. No limit if unset. */
  readonly exitSaveLimit?: number;

  loadIndex(): Promise<ProjectIndex | null>;
  saveIndex(index: ProjectIndex): Promise<void>;

  loadSchema(projectId: string): Promise<StoredSchema | null>;
  /** Returns the revision now stored. Throws `SchemaConflictError` when `options.revision` is outdated. */
  saveSchema(projectId: string, schema: ERDSchema, options?: SaveSchemaOptions): Promise<number | undefined>;
  deleteSchema(projectId: string): Promise<void>;

  loadCanvasState(projectId: string): Promise<CanvasData | null>;
  saveCanvasState(projectId: string, data: CanvasData): Promise<void>;
  deleteCanvasState(projectId: string): Promise<void>;

  /** Snapshots */
  listSnapshots(projectId: string): Promise<SchemaSnapshot[]>;
  saveSnapshot(projectId: string, snapshot: SchemaSnapshot): Promise<void>;
  loadSnapshot(projectId: string, snapshotId: string): Promise<SchemaSnapshot | null>;
  deleteSnapshot(projectId: string, snapshotId: string): Promise<void>;

  /** Load legacy single-schema (pre-project migration) */
  loadLegacySchema(): Promise<string | null>;
  deleteLegacyKey(): Promise<void>;
}
