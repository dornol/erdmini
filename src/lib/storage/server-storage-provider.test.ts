import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ServerStorageProvider } from './server-storage-provider';
import { SchemaConflictError } from './types';
import type { ERDSchema, SchemaSnapshot } from '#lib/types/erd.ts';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

function jsonResponse(data: unknown, status = 200, revision?: number) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(revision === undefined ? {} : { 'X-Schema-Revision': String(revision) }),
    json: async () => data,
  };
}

function emptySchema(): ERDSchema {
  return {
    version: '1',
    tables: [],
    domains: [],
    memos: [],
    createdAt: '2024-01-01',
    updatedAt: '2024-01-01',
  };
}

describe('ServerStorageProvider', () => {
  let provider: ServerStorageProvider;

  beforeEach(() => {
    provider = new ServerStorageProvider();
    mockFetch.mockReset();
  });

  // ─── Index ───

  describe('loadIndex', () => {
    it('returns index on success', async () => {
      const index = { version: '1', activeProjectId: 'p1', projects: [] };
      mockFetch.mockResolvedValue(jsonResponse(index));

      const result = await provider.loadIndex();
      expect(result).toEqual(index);
      expect(mockFetch).toHaveBeenCalledWith('/api/storage/index');
    });

    it('returns null only when the server has no index', async () => {
      mockFetch.mockResolvedValue(jsonResponse(null, 404));
      expect(await provider.loadIndex()).toBeNull();
    });

    it.each([401, 500, 503])('throws on %i instead of reporting an empty account', async (status) => {
      mockFetch.mockResolvedValue(jsonResponse(null, status));
      await expect(provider.loadIndex()).rejects.toThrow(String(status));
    });
  });

  describe('saveIndex', () => {
    it('sends PUT with JSON body', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ ok: true }));
      const index = { version: '1', activeProjectId: 'p1', projects: [] };

      await provider.saveIndex(index);

      expect(mockFetch).toHaveBeenCalledWith('/api/storage/index', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(index),
      });
    });
  });

  // ─── Schema ───

  describe('loadSchema', () => {
    it('returns schema on success', async () => {
      const schema = emptySchema();
      mockFetch.mockResolvedValue(jsonResponse(schema, 200, 3));

      const result = await provider.loadSchema('proj1');
      expect(result).toEqual({ schema, revision: 3 });
    });

    it('encodes projectId in URL', async () => {
      mockFetch.mockResolvedValue(jsonResponse(null, 404));
      await provider.loadSchema('project with spaces');
      expect(mockFetch).toHaveBeenCalledWith('/api/storage/schemas/project%20with%20spaces');
    });

    it('returns null on 404', async () => {
      mockFetch.mockResolvedValue(jsonResponse(null, 404));
      expect(await provider.loadSchema('nonexistent')).toBeNull();
    });
  });

  describe('deleting a project', () => {
    it('lets a shared project leave the list without deleting it for the owner', async () => {
      mockFetch.mockResolvedValue(jsonResponse(null, 403));
      await expect(provider.deleteCanvasState('p')).resolves.toBeUndefined();
      await expect(provider.deleteSchema('p')).resolves.toBeUndefined();
    });

    it('reports a server error', async () => {
      mockFetch.mockResolvedValue(jsonResponse(null, 500));
      await expect(provider.deleteCanvasState('p')).rejects.toThrow('500');
      await expect(provider.deleteSchema('p')).rejects.toThrow('500');
    });
  });

  describe('loadSchema failures', () => {
    it('returns null when access was revoked', async () => {
      mockFetch.mockResolvedValue(jsonResponse(null, 403));
      expect(await provider.loadSchema('p')).toBeNull();
    });

    it('throws on a server error', async () => {
      mockFetch.mockResolvedValue(jsonResponse(null, 503));
      await expect(provider.loadSchema('p')).rejects.toThrow('503');
    });
  });

  describe('saveSchema', () => {
    it('sends PUT with schema JSON', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ ok: true }));
      const schema = emptySchema();

      await provider.saveSchema('proj1', schema);

      expect(mockFetch).toHaveBeenCalledWith(
        '/api/storage/schemas/proj1',
        expect.objectContaining({
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      expect(mockFetch.mock.calls[0][1].keepalive).toBeUndefined();
    });

    it('names the revision it is based on and reports the stored schema when refused', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ ok: true }, 200, 4));
      expect(await provider.saveSchema('proj1', emptySchema(), { revision: 4 })).toBe(4);
      expect(mockFetch.mock.calls[0][1].headers).toMatchObject({ 'X-Schema-Revision': '4' });

      const current = { ...emptySchema(), dialect: 'mysql' };
      mockFetch.mockResolvedValue(jsonResponse(current, 409, 5));
      const refused = provider.saveSchema('proj1', emptySchema(), { revision: 4 });
      await expect(refused).rejects.toBeInstanceOf(SchemaConflictError);
      await expect(refused).rejects.toMatchObject({ current: { schema: current, revision: 5 } });
    });

    it('outlives the page only when leaving with a body browsers accept', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ ok: true }));
      await provider.saveSchema('proj1', emptySchema(), { leaving: true });
      expect(mockFetch.mock.calls[0][1].keepalive).toBe(true);

      // 3 bytes per character in UTF-8: under the limit in characters, over it in bytes.
      const large = { ...emptySchema(), createdAt: '가'.repeat(30_000) };
      await provider.saveSchema('proj1', large, { leaving: true });
      expect(mockFetch.mock.calls[1][1].keepalive).toBeUndefined();
    });
  });

  describe('deleteSchema', () => {
    it('sends DELETE request', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ ok: true }));

      await provider.deleteSchema('proj1');

      expect(mockFetch).toHaveBeenCalledWith(
        '/api/storage/schemas/proj1',
        { method: 'DELETE' },
      );
    });
  });

  // ─── Canvas State ───

  describe('loadCanvasState', () => {
    it('returns canvas data', async () => {
      const data = { x: 100, y: 200, scale: 1.5 };
      mockFetch.mockResolvedValue(jsonResponse(data));

      const result = await provider.loadCanvasState('proj1');
      expect(result).toEqual(data);
    });

    it('returns null on error', async () => {
      mockFetch.mockResolvedValue(jsonResponse(null, 404));
      expect(await provider.loadCanvasState('proj1')).toBeNull();
    });
  });

  describe('saveCanvasState', () => {
    it('sends PUT with canvas data', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ ok: true }));

      await provider.saveCanvasState('proj1', { x: 10, y: 20, scale: 2 });

      expect(mockFetch).toHaveBeenCalledWith(
        '/api/storage/canvas/proj1',
        expect.objectContaining({ method: 'PUT' }),
      );
    });
  });

  describe('deleteCanvasState', () => {
    it('sends DELETE', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ ok: true }));
      await provider.deleteCanvasState('proj1');
      expect(mockFetch).toHaveBeenCalledWith(
        '/api/storage/canvas/proj1',
        { method: 'DELETE' },
      );
    });
  });

  // ─── Snapshots ───

  describe('listSnapshots', () => {
    it('returns snapshot list', async () => {
      const snapshots: SchemaSnapshot[] = [
        { id: 's1', name: 'v1', snap: '{}', createdAt: 1000 },
        { id: 's2', name: 'v2', snap: '{}', createdAt: 2000 },
      ];
      mockFetch.mockResolvedValue(jsonResponse(snapshots));

      const result = await provider.listSnapshots('proj1');
      expect(result).toHaveLength(2);
      expect(result[0].name).toBe('v1');
    });

    it('returns empty array on error', async () => {
      mockFetch.mockResolvedValue(jsonResponse(null, 500));
      const result = await provider.listSnapshots('proj1');
      expect(result).toEqual([]);
    });

    it('encodes projectId in URL', async () => {
      mockFetch.mockResolvedValue(jsonResponse([]));
      await provider.listSnapshots('proj/special');
      expect(mockFetch).toHaveBeenCalledWith('/api/storage/schemas/proj%2Fspecial/snapshots');
    });
  });

  describe('saveSnapshot', () => {
    it('sends POST with snapshot data', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ ok: true }));
      const snap: SchemaSnapshot = { id: 's1', name: 'test', snap: '{}', createdAt: Date.now() };

      await provider.saveSnapshot('proj1', snap);

      expect(mockFetch).toHaveBeenCalledWith(
        '/api/storage/schemas/proj1/snapshots',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(snap),
        },
      );
    });
  });

  describe('loadSnapshot', () => {
    it('returns snapshot on success', async () => {
      const snap: SchemaSnapshot = { id: 's1', name: 'test', snap: '{"v":1}', createdAt: 1000 };
      mockFetch.mockResolvedValue(jsonResponse(snap));

      const result = await provider.loadSnapshot('proj1', 's1');
      expect(result).toEqual(snap);
    });

    it('returns null on 404', async () => {
      mockFetch.mockResolvedValue(jsonResponse(null, 404));
      expect(await provider.loadSnapshot('proj1', 'nonexistent')).toBeNull();
    });

    it('encodes both projectId and snapshotId', async () => {
      mockFetch.mockResolvedValue(jsonResponse(null, 404));
      await provider.loadSnapshot('proj/1', 'snap/2');
      expect(mockFetch).toHaveBeenCalledWith('/api/storage/schemas/proj%2F1/snapshots/snap%2F2');
    });
  });

  describe('deleteSnapshot', () => {
    it('sends DELETE with correct URL', async () => {
      mockFetch.mockResolvedValue(jsonResponse({ ok: true }));

      await provider.deleteSnapshot('proj1', 'snap1');

      expect(mockFetch).toHaveBeenCalledWith(
        '/api/storage/schemas/proj1/snapshots/snap1',
        { method: 'DELETE' },
      );
    });
  });

  // ─── Legacy ───

  describe('loadLegacySchema', () => {
    it('always returns null (server has no legacy)', async () => {
      expect(await provider.loadLegacySchema()).toBeNull();
    });
  });

  describe('deleteLegacyKey', () => {
    it('is a no-op', async () => {
      await expect(provider.deleteLegacyKey()).resolves.toBeUndefined();
    });
  });
});
