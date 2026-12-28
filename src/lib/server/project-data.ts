import type Database from 'better-sqlite3';

interface StoredIndex {
  version?: string;
  activeProjectId?: string;
  projects?: { id: string }[];
}

/**
 * Delete everything stored for a project except entries in users' project indexes.
 * API key scopes stay on purpose: a key without scopes is unrestricted, so
 * removing its last scope would widen the key's access.
 */
export function deleteProjectData(db: Database.Database, projectId: string): void {
  db.transaction(() => {
    for (const table of [
      'schemas',
      'canvas_states',
      'schema_snapshots',
      'embed_tokens',
      'project_permissions',
      'group_project_permissions',
    ]) {
      db.prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(projectId);
    }
  })();
}

function readIndex(db: Database.Database, userId: string): StoredIndex | null {
  const row = db.prepare('SELECT data FROM project_index WHERE id = ?').get(`user_${userId}`) as { data: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.data) as StoredIndex;
  } catch {
    return null;
  }
}

/** Hand every project a user owns to another user, and drop the user's other project records. */
export function transferUserProjects(db: Database.Database, fromUserId: string, toUserId: string): void {
  db.transaction(() => {
    const owned = (db.prepare(
      "SELECT project_id FROM project_permissions WHERE user_id = ? AND permission = 'owner'"
    ).all(fromUserId) as { project_id: string }[]).map((r) => r.project_id);

    // The recipient may already have a share on the project (UNIQUE project_id + user_id).
    const promote = db.prepare(
      `INSERT INTO project_permissions (id, project_id, user_id, permission) VALUES (?, ?, ?, 'owner')
       ON CONFLICT(project_id, user_id) DO UPDATE SET permission = 'owner'`
    );
    db.prepare('DELETE FROM project_permissions WHERE user_id = ?').run(fromUserId);
    for (const projectId of owned) promote.run(`perm_${toUserId}_${projectId}`, projectId, toUserId);

    const target = readIndex(db, toUserId) ?? { version: '1', activeProjectId: '', projects: [] };
    const projects = target.projects ?? [];
    const known = new Set(projects.map((p) => p.id));
    const hasSchema = db.prepare('SELECT 1 FROM schemas WHERE project_id = ?');
    const moved = (readIndex(db, fromUserId)?.projects ?? []).filter(
      (p) => owned.includes(p.id) && !known.has(p.id) && hasSchema.get(p.id)
    );
    if (moved.length > 0) {
      const data = JSON.stringify({
        ...target,
        activeProjectId: target.activeProjectId || moved[0].id,
        projects: [...projects, ...moved],
      });
      db.prepare(
        'INSERT INTO project_index (id, user_id, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data'
      ).run(`user_${toUserId}`, toUserId, data);
    }
    db.prepare('DELETE FROM project_index WHERE id = ?').run(`user_${fromUserId}`);
  })();
}
