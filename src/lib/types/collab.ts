import type { Column, DbObject, ERDSchema, ForeignKey, Table, UniqueKey, TableIndex, ColumnDomain, Memo } from './erd';

// ── Peer info ──
export interface PeerInfo {
  peerId: string;
  userId: string;
  displayName: string;
  color: string;
}

// ── Presence ──
export interface PresenceData {
  cursor?: { x: number; y: number };
  selectedTableIds?: string[];
}

// ── Operations (erdStore mutations) ──
export type CollabOperation =
  | { kind: 'add-table'; table: Table }
  | { kind: 'delete-table'; tableId: string }
  | { kind: 'delete-tables'; tableIds: string[] }
  | { kind: 'update-table-name'; tableId: string; name: string }
  | { kind: 'update-table-comment'; tableId: string; comment: string }
  | { kind: 'update-table-color'; tableId: string; color: string | undefined }
  | { kind: 'update-table-group'; tableId: string; group: string | undefined }
  | { kind: 'move-table'; tableId: string; x: number; y: number }
  | { kind: 'move-tables'; moves: { tableId: string; x: number; y: number }[] }
  | { kind: 'add-column'; tableId: string; column: Column }
  | { kind: 'update-column'; tableId: string; columnId: string; patch: Partial<Column>; unsetFields?: (keyof Column)[]; domainSnapshot?: Partial<Column> }
  | { kind: 'delete-column'; tableId: string; columnId: string }
  | { kind: 'move-column'; tableId: string; columnId: string; toIndex: number; columnIds?: string[] }
  | { kind: 'add-fk'; tableId: string; fk: ForeignKey }
  | { kind: 'update-fk'; tableId: string; fk: ForeignKey }
  | { kind: 'delete-fk'; tableId: string; fkId: string }
  | { kind: 'add-uk'; tableId: string; uk: UniqueKey }
  | { kind: 'delete-uk'; tableId: string; ukId: string }
  | { kind: 'add-index'; tableId: string; index: TableIndex }
  | { kind: 'delete-index'; tableId: string; indexId: string }
  | { kind: 'add-domain'; domain: ColumnDomain }
  | { kind: 'update-domain'; domainId: string; patch: Partial<Omit<ColumnDomain, 'id'>> }
  | { kind: 'delete-domain'; domainId: string }
  | { kind: 'duplicate-table'; table: Table }
  | { kind: 'update-group-color'; group: string; color: string | undefined }
  | { kind: 'rename-group'; oldName: string; newName: string }
  | { kind: 'apply-layout'; positions: { tableId: string; x: number; y: number }[] }
  | { kind: 'add-memo'; memo: Memo }
  | { kind: 'delete-memo'; memoId: string }
  | { kind: 'delete-memos'; memoIds: string[] }
  | { kind: 'move-memo'; memoId: string; x: number; y: number }
  | { kind: 'move-memos'; moves: { memoId: string; x: number; y: number }[] }
  | { kind: 'update-memo'; memoId: string; patch: Partial<Omit<Memo, 'id'>> }
  | { kind: 'attach-memo'; memoId: string; tableId: string }
  | { kind: 'detach-memo'; memoId: string; position?: { x: number; y: number } }
  | { kind: 'add-schema'; name: string }
  | { kind: 'delete-schema'; name: string }
  | { kind: 'rename-schema'; oldName: string; newName: string }
  | { kind: 'reorder-schemas'; schemas: string[] }
  | { kind: 'update-table-schema'; tableId: string; schema: string }
  | { kind: 'add-db-object'; object: DbObject }
  | { kind: 'update-db-object'; objectId: string; updates: Partial<Pick<DbObject, 'name' | 'sql' | 'comment' | 'category' | 'schema' | 'includeInDdl'>> }
  | { kind: 'delete-db-object'; objectId: string }
  | { kind: 'add-db-object-category'; category: string }
  | { kind: 'rename-db-object-category'; oldName: string; newName: string }
  | { kind: 'delete-db-object-category'; category: string }
  | { kind: 'reorder-db-object-categories'; categories: string[] }
  | { kind: 'set-dialect'; dialect: import('./erd').Dialect | undefined }
  | { kind: 'load-schema'; schema: ERDSchema };

// ── Client → Server messages ──
export type ClientMessage =
  | { type: 'join'; projectId: string }
  | { type: 'leave' }
  | { type: 'operation'; op: CollabOperation; operationId?: string }
  | { type: 'presence'; data: PresenceData }
  | { type: 'request-sync' };

// ── Server → Client messages ──
export type ServerMessage =
  | { type: 'joined'; peerId: string; peers: PeerInfo[] }
  | { type: 'peer-joined'; peer: PeerInfo }
  | { type: 'peer-left'; peerId: string }
  | { type: 'operation'; op: CollabOperation; fromPeerId: string }
  | { type: 'operation-ack'; operationId: string }
  | { type: 'presence'; data: PresenceData; fromPeerId: string }
  | { type: 'sync'; schema: ERDSchema; revision?: number }
  /** `base` is the schema MCP changed, so its change can be told apart from edits made meanwhile. */
  | { type: 'mcp-sync'; schema: ERDSchema; base?: ERDSchema; revision?: number }
  | { type: 'error'; message: string };
