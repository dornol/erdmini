import { DomainOperationState } from './domain-operation-state';
import { orderByIds } from './order-by-ids';
import { hasConstraintColumns, hasForeignKeyReferences } from './constraint-references';
import { OperationAcknowledgements } from './operation-acknowledgements';
import { generateId } from '#lib/utils/common.ts';
import { erdStore } from '#lib/store/erd.svelte.ts';
import { collabStore } from '#lib/store/collab.svelte.ts';
import { collabClient } from './collab-client';
import { applyMemoPatch } from './memo-patch';
import { applyMemoState } from './memo-state';
import type { CollabOperation, ServerMessage } from '#lib/types/collab.ts';
import type { ERDSchema, Table } from '#lib/types/erd.ts';

const acknowledgements = new OperationAcknowledgements();
const domainOperations = new DomainOperationState();
let operationSequence = 0;
function sendTrackedOperation(op: CollabOperation) {
  const operationId = `${generateId()}-${++operationSequence}`;
  const tracked = acknowledgements.register(operationId, op);
  domainOperations.register(operationId, op, erdStore.schema);
  if (op.kind === 'update-column') {
    const patch = op.patch;
    const unsetFields = Object.keys(patch).filter(field => patch[field as keyof typeof patch] === undefined) as (keyof typeof patch)[];
    if (unsetFields.length) op = { ...op, unsetFields };
  }
  collabClient.send({ type: 'operation', op, ...(tracked ? { operationId } : {}) });
}

// ── Outbound: send a local operation to peers ──
let moveThrottleTimer: ReturnType<typeof setTimeout> | null = null;
let pendingMoveOp: CollabOperation | null = null;

export function sendOperation(op: CollabOperation) {
  if (erdStore._isRemoteOp || !collabClient.connected) return;

  // Throttle move operations (50ms)
  if (op.kind === 'move-table' || op.kind === 'move-tables' || op.kind === 'move-memo' || op.kind === 'move-memos') {
    pendingMoveOp = op;
    if (!moveThrottleTimer) {
      moveThrottleTimer = setTimeout(() => {
        moveThrottleTimer = null;
        if (pendingMoveOp) {
          sendTrackedOperation(pendingMoveOp);
          pendingMoveOp = null;
        }
      }, 50);
    }
    return;
  }

  sendTrackedOperation(op);
}

// ── Inbound: apply a remote operation to erdStore ──

/** A table a peer added or duplicated: it comes whole, ids included. */
function addRemoteTable(table: Table) {
  erdStore.schema.tables = [...erdStore.schema.tables, table];
  erdStore.schema.updatedAt = new Date().toISOString();
}

/** A table moved by a peer: its attached memos move with it. */
function moveTableTo(tableId: string, x: number, y: number) {
  const table = erdStore.schema.tables.find((t) => t.id === tableId);
  if (!table) return;
  const dx = x - table.position.x;
  const dy = y - table.position.y;
  table.position = { x, y };
  erdStore.schema.updatedAt = new Date().toISOString();
  for (const memo of erdStore.schema.memos) {
    if (memo.attachedTableId === tableId) {
      memo.position = { x: memo.position.x + dx, y: memo.position.y + dy };
    }
  }
}

type RemoteHandler<K extends CollabOperation['kind']> = (op: Extract<CollabOperation, { kind: K }>) => void;

/** What each operation a peer sends does to this peer's schema: one handler per kind. */
const REMOTE_HANDLERS: { [K in CollabOperation['kind']]: RemoteHandler<K> } = {
  'add-table': (op) => addRemoteTable(op.table),
  'duplicate-table': (op) => addRemoteTable(op.table),
  'delete-table': (op) => {
    erdStore.deleteTable(op.tableId);
  },
  'delete-tables': (op) => {
    erdStore.deleteTables(op.tableIds);
  },
  'update-table-name': (op) => {
    erdStore.updateTableName(op.tableId, op.name);
  },
  'update-table-comment': (op) => {
    erdStore.updateTableComment(op.tableId, op.comment);
  },
  'update-table-color': (op) => {
    erdStore.updateTableColor(op.tableId, op.color);
  },
  'update-table-group': (op) => {
    erdStore.updateTableGroup(op.tableId, op.group);
  },
  'move-table': (op) => moveTableTo(op.tableId, op.x, op.y),
  'move-tables': (op) => {
    for (const move of op.moves) moveTableTo(move.tableId, move.x, move.y);
  },
  'add-column': (op) => {
    const table = erdStore.schema.tables.find((t) => t.id === op.tableId);
    if (table) {
      table.columns = [...table.columns, op.column];
      erdStore.schema.updatedAt = new Date().toISOString();
    }
  },
  'update-column': (op) => {
    erdStore.updateColumn(op.tableId, op.columnId, domainOperations.columnPatch(op));
  },
  'delete-column': (op) => {
    erdStore.deleteColumn(op.tableId, op.columnId);
  },
  'move-column': (op) => {
    if (op.columnIds) {
      const table = erdStore.schema.tables.find(table => table.id === op.tableId);
      if (table) {
        table.columns = orderByIds(table.columns, op.columnIds);
        erdStore.schema.updatedAt = new Date().toISOString();
      }
    } else erdStore.moveColumnToIndex(op.tableId, op.columnId, op.toIndex);
  },
  'add-fk': (op) => {
    const table = erdStore.schema.tables.find((t) => t.id === op.tableId);
    if (table && hasForeignKeyReferences(erdStore.schema.tables, op.tableId, op.fk)) {
      table.foreignKeys = [...table.foreignKeys, op.fk];
      erdStore.schema.updatedAt = new Date().toISOString();
    }
  },
  'update-fk': (op) => {
    const table = erdStore.schema.tables.find((t) => t.id === op.tableId);
    if (table && op.fk) {
      // Remove the edited FK when one of its endpoints was deleted.
      table.foreignKeys = hasForeignKeyReferences(erdStore.schema.tables, op.tableId, op.fk)
        ? table.foreignKeys.map(fk => fk.id === op.fk.id ? op.fk : fk)
        : table.foreignKeys.filter(fk => fk.id !== op.fk.id);
      erdStore.schema.updatedAt = new Date().toISOString();
    }
  },
  'delete-fk': (op) => {
    erdStore.deleteForeignKey(op.tableId, op.fkId);
  },
  'add-uk': (op) => {
    const table = erdStore.schema.tables.find((t) => t.id === op.tableId);
    if (table && hasConstraintColumns(table, op.uk?.columnIds)) {
      table.uniqueKeys = [...table.uniqueKeys, op.uk];
      erdStore.schema.updatedAt = new Date().toISOString();
    }
  },
  'delete-uk': (op) => {
    erdStore.deleteUniqueKey(op.tableId, op.ukId);
  },
  'add-index': (op) => {
    const table = erdStore.schema.tables.find((t) => t.id === op.tableId);
    if (table && hasConstraintColumns(table, op.index?.columnIds)) {
      table.indexes = [...(table.indexes ?? []), op.index];
      erdStore.schema.updatedAt = new Date().toISOString();
    }
  },
  'delete-index': (op) => {
    erdStore.deleteIndex(op.tableId, op.indexId);
  },
  'add-domain': (op) => {
    erdStore.schema.domains = [...erdStore.schema.domains, op.domain];
    erdStore.schema.updatedAt = new Date().toISOString();
  },
  'update-domain': (op) => {
    domainOperations.applyDomainUpdate(erdStore.schema, () => erdStore.updateDomain(op.domainId, op.patch));
  },
  'delete-domain': (op) => {
    erdStore.deleteDomain(op.domainId);
  },
  'update-group-color': (op) => {
    erdStore.updateGroupColor(op.group, op.color);
  },
  'rename-group': (op) => {
    erdStore.renameGroup(op.oldName, op.newName);
  },
  'apply-layout': (op) => {
    const positions = new Map(op.positions.map((p) => [p.tableId, { x: p.x, y: p.y }]));
    erdStore.applyLayout(positions);
  },
  'add-memo': (op) => {
    erdStore.schema.memos = [...erdStore.schema.memos, op.memo];
    erdStore.schema.updatedAt = new Date().toISOString();
  },
  'delete-memo': (op) => {
    erdStore.deleteMemo(op.memoId);
  },
  'delete-memos': (op) => {
    erdStore.deleteMemos(op.memoIds);
  },
  'move-memo': (op) => {
    const memo = erdStore.schema.memos.find((m) => m.id === op.memoId);
    if (memo) {
      memo.position = { x: op.x, y: op.y };
      erdStore.schema.updatedAt = new Date().toISOString();
    }
  },
  'move-memos': (op) => {
    for (const move of op.moves) {
      const memo = erdStore.schema.memos.find((m) => m.id === move.memoId);
      if (memo) {
        memo.position = { x: move.x, y: move.y };
        erdStore.schema.updatedAt = new Date().toISOString();
      }
    }
  },
  'update-memo': (op) => {
    const memo = erdStore.schema.memos.find((m) => m.id === op.memoId);
    if (memo) {
      applyMemoPatch(memo, op.patch);
      erdStore.schema.updatedAt = new Date().toISOString();
    }
  },
  'attach-memo': (op) => {
    const memo = erdStore.schema.memos.find(item => item.id === op.memoId);
    if (memo) applyMemoState(memo, { attachedTableId: op.tableId }, erdStore.schema.tables);
  },
  'detach-memo': (op) => {
    erdStore.detachMemo(op.memoId);
    const memo = erdStore.schema.memos.find(item => item.id === op.memoId);
    if (memo && op.position && Number.isFinite(op.position.x) && Number.isFinite(op.position.y)) {
      // The table may already be gone on this peer, so use the sender's final position.
      memo.position = { x: op.position.x, y: op.position.y };
    }
  },
  'add-schema': (op) => {
    erdStore.addSchema(op.name);
  },
  'delete-schema': (op) => {
    erdStore.deleteSchema(op.name);
  },
  'rename-schema': (op) => {
    erdStore.renameSchema(op.oldName, op.newName);
  },
  'reorder-schemas': (op) => {
    const current = (erdStore.schema.schemas ?? []).map(id => ({ id }));
    erdStore.reorderSchemas(orderByIds(current, op.schemas).map(item => item.id));
  },
  'update-table-schema': (op) => {
    erdStore.updateTableSchema(op.tableId, op.schema || undefined);
  },
  'set-dialect': (op) => {
    erdStore.setDialect(op.dialect);
  },
  'add-db-object': (op) => {
    if (!erdStore.schema.dbObjects) erdStore.schema.dbObjects = [];
    if (!erdStore.schema.dbObjectCategories) erdStore.schema.dbObjectCategories = [];
    erdStore.schema.dbObjects.push({ ...op.object });
    if (!erdStore.schema.dbObjectCategories.includes(op.object.category)) {
      erdStore.schema.dbObjectCategories.push(op.object.category);
    }
  },
  'update-db-object': (op) => {
    const obj = erdStore.schema.dbObjects?.find((o) => o.id === op.objectId);
    if (obj) Object.assign(obj, op.updates);
  },
  'delete-db-object': (op) => {
    if (erdStore.schema.dbObjects) {
      erdStore.schema.dbObjects = erdStore.schema.dbObjects.filter((o) => o.id !== op.objectId);
    }
  },
  'add-db-object-category': (op) => {
    if (!erdStore.schema.dbObjectCategories) erdStore.schema.dbObjectCategories = [];
    if (!erdStore.schema.dbObjectCategories.includes(op.category)) {
      erdStore.schema.dbObjectCategories.push(op.category);
    }
  },
  'rename-db-object-category': (op) => {
    if (erdStore.schema.dbObjectCategories) {
      const idx = erdStore.schema.dbObjectCategories.indexOf(op.oldName);
      if (idx >= 0) erdStore.schema.dbObjectCategories[idx] = op.newName;
    }
    if (erdStore.schema.dbObjects) {
      for (const o of erdStore.schema.dbObjects) {
        if (o.category === op.oldName) o.category = op.newName;
      }
    }
  },
  'delete-db-object-category': (op) => {
    if (erdStore.schema.dbObjectCategories) {
      erdStore.schema.dbObjectCategories = erdStore.schema.dbObjectCategories.filter((c) => c !== op.category);
    }
    if (erdStore.schema.dbObjects) {
      erdStore.schema.dbObjects = erdStore.schema.dbObjects.filter((o) => o.category !== op.category);
    }
  },
  'reorder-db-object-categories': (op) => {
    if (erdStore.schema.dbObjectCategories) {
      const current = erdStore.schema.dbObjectCategories.map(id => ({ id }));
      erdStore.schema.dbObjectCategories = orderByIds(current, op.categories).map(item => item.id);
      erdStore.schema.updatedAt = new Date().toISOString();
    }
  },
  'load-schema': (op) => {
    erdStore.loadSchema(op.schema);
  },
};

export function applyRemoteOperation(op: CollabOperation) {
  // useAutoSave's effect clears this flag — see use-auto-save.svelte.ts.
  erdStore._isRemoteOp = true;
  (REMOTE_HANDLERS[op.kind] as RemoteHandler<typeof op.kind>)(op);
  touchRemoteSchema();
}

// Trigger autosave and clear remote-op suppression even for same-millisecond acknowledgements.
function touchRemoteSchema() {
  const previous = Date.parse(erdStore.schema.updatedAt);
  erdStore.schema.updatedAt = new Date(Math.max(Date.now(), Number.isFinite(previous) ? previous + 1 : 0)).toISOString();
}

// ── Handle incoming server messages ──
export function handleServerMessage(msg: ServerMessage) {
  switch (msg.type) {
    case 'joined':
      acknowledgements.reset();
      domainOperations.reset();
      collabStore.setJoined(msg.peerId, msg.peers);
      break;
    case 'peer-joined':
      collabStore.addPeer(msg.peer);
      break;
    case 'peer-left':
      collabStore.removePeer(msg.peerId);
      break;
    case 'operation':
      applyRemoteOperation(msg.op);
      break;
    case 'operation-ack': {
      domainOperations.acknowledge(msg.operationId);
      const op = acknowledgements.acknowledge(msg.operationId);
      if (op?.kind === 'memo-state') {
        erdStore._isRemoteOp = true;
        const memo = erdStore.schema.memos.find(item => item.id === op.memoId);
        if (memo) applyMemoState(memo, op.patch, erdStore.schema.tables);
        touchRemoteSchema();
      } else if (op) applyRemoteOperation(op);
      break;
    }
    case 'presence':
      collabStore.updatePresence(msg.fromPeerId, msg.data);
      break;
    case 'sync':
      applyFullSync(msg.schema);
      break;
    case 'mcp-sync':
      applyMcpSync(msg.schema);
      break;
    case 'error':
      if (msg.message === '__disconnected__') {
        acknowledgements.reset();
      domainOperations.reset();
        collabStore.setConnected(false);
      } else {
        console.warn('[collab] Server error:', msg.message);
      }
      break;
  }
}

function applyFullSync(schema: ERDSchema) {
  erdStore._isRemoteOp = true;
  erdStore.loadSchema(schema);
}

function applyMcpSync(schema: ERDSchema) {
  erdStore.loadSchemaFromMcp(schema);
}

// ── Presence throttle ──
let presenceTimer: ReturnType<typeof setTimeout> | null = null;
let pendingPresence: { cursor?: { x: number; y: number }; selectedTableIds?: string[] } | null = null;

export function sendPresence(data: { cursor?: { x: number; y: number }; selectedTableIds?: string[] }) {
  if (!collabClient.connected) return;

  pendingPresence = { ...pendingPresence, ...data };
  if (!presenceTimer) {
    presenceTimer = setTimeout(() => {
      presenceTimer = null;
      if (pendingPresence) {
        collabClient.send({ type: 'presence', data: pendingPresence });
        pendingPresence = null;
      }
    }, 100);
  }
}
