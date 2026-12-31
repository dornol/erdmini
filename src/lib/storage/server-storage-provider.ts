import type { ProjectIndex, ERDSchema, SchemaSnapshot } from '#lib/types/erd.ts';
import { SchemaConflictError, type CanvasData, type SaveSchemaOptions, type StorageProvider, type StoredSchema } from './types';
import { SCHEMA_REVISION_HEADER } from '#lib/constants/schema-revision.ts';
import { appPath } from '#lib/utils/paths.ts';

/** The schema revision a response reports, if any. */
function revisionOf(res: Response): number | undefined {
  const value = res.headers.get(SCHEMA_REVISION_HEADER);
  return value === null ? undefined : Number(value);
}

export class ServerStorageProvider implements StorageProvider {
  // Browsers reject keepalive requests over 64 KiB, counting all that are in flight.
  readonly exitSaveLimit = 60_000;

  async loadIndex(): Promise<ProjectIndex | null> {
    const res = await fetch(appPath('/api/storage/index'));
    if (res.status === 404) return null;
    // An outage must not look like "no projects yet": the next save would replace the index.
    if (!res.ok) throw new Error(`Failed to load index (${res.status})`);
    const data = await res.json();
    return data as ProjectIndex;
  }

  async saveIndex(index: ProjectIndex): Promise<void> {
    const res = await fetch(appPath('/api/storage/index'), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(index),
    });
    if (!res.ok) throw new Error(`Failed to save index (${res.status})`);
  }

  async loadSchema(projectId: string): Promise<StoredSchema | null> {
    const res = await fetch(appPath(`/api/storage/schemas/${encodeURIComponent(projectId)}`));
    if (res.status === 403 || res.status === 404) return null;
    if (!res.ok) throw new Error(`Failed to load schema (${res.status})`);
    return { schema: (await res.json()) as ERDSchema, revision: revisionOf(res) };
  }

  async saveSchema(projectId: string, schema: ERDSchema, { revision, leaving }: SaveSchemaOptions = {}): Promise<number | undefined> {
    const body = JSON.stringify(schema);
    const res = await fetch(appPath(`/api/storage/schemas/${encodeURIComponent(projectId)}`), {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        ...(revision !== undefined && { [SCHEMA_REVISION_HEADER]: String(revision) }),
      },
      body,
      ...(leaving && new Blob([body]).size <= this.exitSaveLimit && { keepalive: true }),
    });
    if (res.status === 409) {
      throw new SchemaConflictError({ schema: (await res.json()) as ERDSchema, revision: revisionOf(res) });
    }
    if (!res.ok) throw new Error(`Failed to save schema (${res.status})`);
    return revisionOf(res);
  }

  async deleteSchema(projectId: string): Promise<void> {
    const res = await fetch(appPath(`/api/storage/schemas/${encodeURIComponent(projectId)}`), {
      method: 'DELETE',
    });
    // 403: a project shared with this user. It only leaves their list; the owner keeps it.
    if (!res.ok && res.status !== 403) throw new Error(`Failed to delete schema (${res.status})`);
  }

  async loadCanvasState(projectId: string): Promise<CanvasData | null> {
    const res = await fetch(appPath(`/api/storage/canvas/${encodeURIComponent(projectId)}`));
    if (!res.ok) return null;
    return (await res.json()) as CanvasData;
  }

  async saveCanvasState(projectId: string, data: CanvasData): Promise<void> {
    const res = await fetch(appPath(`/api/storage/canvas/${encodeURIComponent(projectId)}`), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    if (!res.ok) throw new Error(`Failed to save canvas state (${res.status})`);
  }

  async deleteCanvasState(projectId: string): Promise<void> {
    const res = await fetch(appPath(`/api/storage/canvas/${encodeURIComponent(projectId)}`), {
      method: 'DELETE',
    });
    if (!res.ok && res.status !== 403) throw new Error(`Failed to delete canvas state (${res.status})`);
  }

  async listSnapshots(projectId: string): Promise<SchemaSnapshot[]> {
    const res = await fetch(appPath(`/api/storage/schemas/${encodeURIComponent(projectId)}/snapshots`));
    if (!res.ok) return [];
    return (await res.json()) as SchemaSnapshot[];
  }

  async saveSnapshot(projectId: string, snapshot: SchemaSnapshot): Promise<void> {
    const res = await fetch(appPath(`/api/storage/schemas/${encodeURIComponent(projectId)}/snapshots`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(snapshot),
    });
    if (!res.ok) throw new Error(`Failed to save snapshot (${res.status})`);
  }

  async loadSnapshot(projectId: string, snapshotId: string): Promise<SchemaSnapshot | null> {
    const res = await fetch(appPath(`/api/storage/schemas/${encodeURIComponent(projectId)}/snapshots/${encodeURIComponent(snapshotId)}`));
    if (!res.ok) return null;
    return (await res.json()) as SchemaSnapshot;
  }

  async deleteSnapshot(projectId: string, snapshotId: string): Promise<void> {
    const res = await fetch(appPath(`/api/storage/schemas/${encodeURIComponent(projectId)}/snapshots/${encodeURIComponent(snapshotId)}`), {
      method: 'DELETE',
    });
    if (!res.ok) throw new Error(`Failed to delete snapshot (${res.status})`);
  }

  async loadLegacySchema(): Promise<string | null> {
    // Server mode has no legacy data
    return null;
  }

  async deleteLegacyKey(): Promise<void> {
    // No-op for server mode
  }
}
