import type { ProjectIndex, ERDSchema, SchemaSnapshot } from '#lib/types/erd.ts';

export interface CanvasData {
  x: number;
  y: number;
  scale: number;
}

export interface StorageProvider {
  /** Largest schema, in bytes of JSON, that `saveSchema` can still store while the page closes. No limit if unset. */
  readonly exitSaveLimit?: number;

  loadIndex(): Promise<ProjectIndex | null>;
  saveIndex(index: ProjectIndex): Promise<void>;

  loadSchema(projectId: string): Promise<ERDSchema | null>;
  /** `leaving`: the page is closing, so the write must not depend on it staying open. */
  saveSchema(projectId: string, schema: ERDSchema, leaving?: boolean): Promise<void>;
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
