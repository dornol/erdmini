import type Database from 'better-sqlite3';
import type { ERDSchema, ProjectMeta } from '#lib/types/erd.ts';
import type { ProjectPermissionLevel, ApiKeyScope } from '#lib/types/auth.ts';

interface ProjectIndexData {
  projects: ProjectMeta[];
}

const SCOPE_LEVEL: Record<string, number> = { viewer: 0, editor: 1, owner: 2 };

export function listUserProjects(
  db: Database.Database,
  userId: string,
  userRole: string,
  keyScopes?: ApiKeyScope[] | null,
): ProjectMeta[] {
  // If scopes are set, only return scoped projects
  if (keyScopes) {
    const scopedIds = new Set(keyScopes.map(s => s.projectId));
    const allRows = db.prepare(
      `SELECT pi.data FROM project_index pi WHERE pi.user_id != 'singleton'`
    ).all() as { data: string }[];

    const result: ProjectMeta[] = [];
    const included = new Set<string>();
    for (const row of allRows) {
      try {
        const index: ProjectIndexData = JSON.parse(row.data);
        if (index.projects) {
          for (const p of index.projects) {
            if (scopedIds.has(p.id) && !included.has(p.id)
              && checkAccess(db, p.id, userId, userRole, 'viewer', keyScopes)) {
              result.push(p);
              included.add(p.id);
            }
          }
        }
      } catch { /* skip */ }
    }
    return result;
  }

  // Admin can see all projects
  if (userRole === 'admin') {
    const rows = db.prepare(
      `SELECT pi.data FROM project_index pi WHERE pi.user_id != 'singleton'`
    ).all() as { data: string }[];

    const all: ProjectMeta[] = [];
    for (const row of rows) {
      try {
        const index: ProjectIndexData = JSON.parse(row.data);
        if (index.projects) all.push(...index.projects);
      } catch { /* skip */ }
    }
    return all;
  }

  // Regular user: own projects + shared projects
  const ownRow = db.prepare(
    'SELECT data FROM project_index WHERE user_id = ?'
  ).get(userId) as { data: string } | undefined;

  const ownProjects: ProjectMeta[] = [];
  if (ownRow) {
    try {
      const index: ProjectIndexData = JSON.parse(ownRow.data);
      if (index.projects) ownProjects.push(...index.projects);
    } catch { /* skip */ }
  }

  // Shared projects via direct permissions + group permissions
  const permRows = db.prepare(
    `SELECT pp.project_id FROM project_permissions pp WHERE pp.user_id = ?`
  ).all(userId) as { project_id: string }[];

  const groupPermRows = (db.prepare(
    `SELECT DISTINCT gpp.project_id FROM group_project_permissions gpp
     JOIN group_members gm ON gm.group_id = gpp.group_id
     WHERE gm.user_id = ?`
  ).all(userId) ?? []) as { project_id: string }[];

  const ownIds = new Set(ownProjects.map(p => p.id));
  const sharedIdSet = new Set([
    ...permRows.map(r => r.project_id),
    ...groupPermRows.map(r => r.project_id),
  ]);
  const sharedIds = [...sharedIdSet].filter(id => !ownIds.has(id));

  // Look up shared project metadata from all project_index rows
  if (sharedIds.length > 0) {
    const allRows = db.prepare(
      `SELECT pi.data FROM project_index pi WHERE pi.user_id != 'singleton'`
    ).all() as { data: string }[];

    for (const row of allRows) {
      try {
        const index: ProjectIndexData = JSON.parse(row.data);
        if (index.projects) {
          for (const p of index.projects) {
            if (sharedIds.includes(p.id)) {
              ownProjects.push(p);
            }
          }
        }
      } catch { /* skip */ }
    }
  }

  return ownProjects;
}

export function checkAccess(
  db: Database.Database,
  projectId: string,
  userId: string,
  userRole: string,
  requiredLevel: ProjectPermissionLevel,
  keyScopes?: ApiKeyScope[] | null,
): boolean {
  // If scopes are set, check scope-level access first
  if (keyScopes) {
    const scope = keyScopes.find(s => s.projectId === projectId);
    if (!scope) return false; // project not in scopes → deny
    const requiredLevelNum = SCOPE_LEVEL[requiredLevel] ?? 999;
    const scopeLevelNum = SCOPE_LEVEL[scope.permission] ?? -1;
    if (scopeLevelNum < requiredLevelNum) return false;
    // Scope allows it — still verify user actually has access to this project
  }

  if (userRole === 'admin') return true;

  // Check direct permissions
  const perm = db.prepare(
    'SELECT permission FROM project_permissions WHERE project_id = ? AND user_id = ?'
  ).get(projectId, userId) as { permission: ProjectPermissionLevel } | undefined;

  const levelOrder: Record<ProjectPermissionLevel, number> = { viewer: 0, editor: 1, owner: 2 };
  let best = perm ? (levelOrder[perm.permission] ?? -1) : -1;

  // Check group permissions
  const groupPerms = (db.prepare(
    `SELECT gpp.permission FROM group_project_permissions gpp
     JOIN group_members gm ON gm.group_id = gpp.group_id
     WHERE gpp.project_id = ? AND gm.user_id = ?`
  ).all(projectId, userId) ?? []) as { permission: ProjectPermissionLevel }[];

  for (const gp of groupPerms) {
    const level = levelOrder[gp.permission] ?? -1;
    if (level > best) best = level;
  }

  return best >= levelOrder[requiredLevel];
}

export function getSchema(db: Database.Database, projectId: string): ERDSchema | null {
  const row = db.prepare('SELECT data FROM schemas WHERE project_id = ?').get(projectId) as { data: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.data) as ERDSchema;
  } catch {
    return null;
  }
}

/** Counts the changes made outside the editor; an editor that has not seen the latest cannot overwrite it. */
export function getSchemaRevision(db: Database.Database, projectId: string): number {
  const row = db.prepare('SELECT revision FROM schemas WHERE project_id = ?').get(projectId) as { revision: number } | undefined;
  return row?.revision ?? 0;
}

export function saveSchema(db: Database.Database, projectId: string, schema: ERDSchema): void {
  schema.updatedAt = new Date().toISOString();
  let json: string;
  try {
    json = JSON.stringify(schema);
  } catch (e) {
    throw new Error(`Failed to serialize schema for project ${projectId}: ${e instanceof Error ? e.message : String(e)}`);
  }
  db.prepare(
    `INSERT INTO schemas (project_id, data, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(project_id) DO UPDATE SET data = excluded.data, revision = schemas.revision + 1, updated_at = datetime('now')`
  ).run(projectId, json);
}
