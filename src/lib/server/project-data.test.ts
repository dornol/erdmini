import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from './migrate';
import { deleteProjectData, transferUserProjects } from './project-data';

let db: InstanceType<typeof Database>;
const count = (table: string, where: string, ...args: string[]) =>
  (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...args) as { n: number }).n;
const permission = (project: string, user: string) =>
  (db.prepare('SELECT permission FROM project_permissions WHERE project_id = ? AND user_id = ?').get(project, user) as { permission: string } | undefined)?.permission;
const grant = (project: string, user: string, level: string) =>
  db.prepare('INSERT INTO project_permissions (id, project_id, user_id, permission) VALUES (?, ?, ?, ?)').run(`${project}-${user}`, project, user, level);
const saveIndex = (user: string, ids: string[]) =>
  db.prepare('INSERT INTO project_index (id, user_id, data) VALUES (?, ?, ?)').run(`user_${user}`, user, JSON.stringify({ version: '1', activeProjectId: ids[0], projects: ids.map((id) => ({ id, name: id })) }));
const indexIds = (user: string) => {
  const row = db.prepare('SELECT data FROM project_index WHERE id = ?').get(`user_${user}`) as { data: string } | undefined;
  return row ? JSON.parse(row.data).projects.map((p: { id: string }) => p.id) : null;
};

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  for (const id of ['admin', 'user']) db.prepare('INSERT INTO users (id, username, display_name) VALUES (?, ?, ?)').run(id, id, id);
  for (const id of ['p1', 'p2']) db.prepare("INSERT INTO schemas (project_id, data) VALUES (?, '{}')").run(id);
});

describe('deleteProjectData', () => {
  it('removes every project record, keeps other projects, and never unscopes an API key', () => {
    db.prepare("INSERT INTO groups (id, name, created_by) VALUES ('g', 'g', 'admin')").run();
    db.prepare("INSERT INTO api_keys (id, user_id, key_hash, name) VALUES ('k', 'user', 'h', 'k')").run();
    db.prepare("INSERT INTO api_key_scopes (id, api_key_id, project_id) VALUES ('s', 'k', 'p1')").run();
    for (const id of ['p1', 'p2']) {
      grant(id, 'user', 'owner');
      db.prepare("INSERT INTO canvas_states (project_id, data) VALUES (?, '{}')").run(id);
      db.prepare("INSERT INTO schema_snapshots (id, project_id, name, data, created_at) VALUES ('s', ?, 's', '{}', 1)").run(id);
      db.prepare("INSERT INTO embed_tokens (id, project_id, token, created_by) VALUES (?, ?, ?, 'user')").run(id, id, id);
      db.prepare("INSERT INTO group_project_permissions (id, group_id, project_id) VALUES (?, 'g', ?)").run(id, id);
    }
    deleteProjectData(db, 'p1');
    for (const table of ['schemas', 'canvas_states', 'schema_snapshots', 'embed_tokens', 'project_permissions', 'group_project_permissions']) {
      expect(count(table, 'project_id = ?', 'p1'), table).toBe(0);
      expect(count(table, 'project_id = ?', 'p2'), table).toBe(1);
    }
    expect(count('api_key_scopes', 'api_key_id = ?', 'k')).toBe(1);
  });
});

describe('transferUserProjects', () => {
  it('promotes an existing share instead of violating the unique permission', () => {
    grant('p1', 'user', 'owner');
    grant('p1', 'admin', 'viewer');
    saveIndex('user', ['p1']);
    transferUserProjects(db, 'user', 'admin');
    expect(permission('p1', 'admin')).toBe('owner');
    expect(permission('p1', 'user')).toBeUndefined();
  });

  it('adds owned projects to the recipient index, creating it when missing', () => {
    grant('p1', 'user', 'owner');
    saveIndex('user', ['p1']);
    transferUserProjects(db, 'user', 'admin');
    expect(indexIds('admin')).toEqual(['p1']);
    expect(indexIds('user')).toBeNull();
  });

  it('keeps the recipient projects and leaves out projects only shared with the user', () => {
    db.prepare("INSERT INTO schemas (project_id, data) VALUES ('mine', '{}')").run();
    grant('mine', 'admin', 'owner');
    grant('p1', 'user', 'owner');
    grant('p2', 'user', 'editor');
    saveIndex('admin', ['mine']);
    saveIndex('user', ['p1', 'p2']);
    transferUserProjects(db, 'user', 'admin');
    expect(indexIds('admin')).toEqual(['mine', 'p1']);
    expect(permission('p2', 'admin')).toBeUndefined();
    expect(count('project_permissions', 'user_id = ?', 'user')).toBe(0);
  });
});
