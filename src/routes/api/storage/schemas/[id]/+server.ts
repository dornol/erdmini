import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import db from '#lib/server/db.ts';
import { checkProjectAccess } from '#lib/server/auth/guards.ts';
import { deleteProjectData } from '#lib/server/project-data.ts';
import { SCHEMA_REVISION_HEADER } from '#lib/constants/schema-revision.ts';
import { auditSchemaChanges, type SchemaBlob } from '#lib/server/audit.ts';

interface SchemaRow { data: string; revision: number }

const readSchema = (projectId: string) =>
  db.prepare('SELECT data, revision FROM schemas WHERE project_id = ?').get(projectId) as SchemaRow | undefined;
const withRevision = (revision: number) => ({ [SCHEMA_REVISION_HEADER]: String(revision) });

export const GET: RequestHandler = ({ params, locals }) => {
  const err = checkProjectAccess(db, locals, params.id, 'viewer');
  if (err) return err;

  const row = readSchema(params.id);
  if (!row) {
    return new Response(null, { status: 404 });
  }
  return json(JSON.parse(row.data), { headers: withRevision(row.revision) });
};

export const PUT: RequestHandler = async ({ params, request, locals }) => {
  const err = checkProjectAccess(db, locals, params.id, 'editor');
  if (err) return err;

  const body = await request.json();
  if (!body || typeof body !== 'object' || !Array.isArray(body.tables)) {
    return json({ error: 'Invalid schema: must be an object with tables array' }, { status: 400 });
  }
  const data = JSON.stringify(body);

  // Nothing below awaits, so no other write can come between this read and the save.
  const oldRow = readSchema(params.id);
  let oldSchema: SchemaBlob | null = null;
  if (oldRow) {
    try { oldSchema = JSON.parse(oldRow.data); } catch { /* ignore */ }
  }

  // An editor names the revision it has seen. If MCP changed the schema since, it must merge first.
  const seen = request.headers.get(SCHEMA_REVISION_HEADER);
  if (seen !== null && oldRow && oldSchema && seen !== String(oldRow.revision)) {
    return json(oldSchema, { status: 409, headers: withRevision(oldRow.revision) });
  }

  // Without a revision the schema is replaced from outside the editor, so open editors must notice.
  const revision = oldRow ? oldRow.revision + (seen === null ? 1 : 0) : 0;
  db.prepare(
    `INSERT INTO schemas (project_id, data, revision) VALUES (?, ?, ?)
     ON CONFLICT(project_id) DO UPDATE SET data = excluded.data, revision = excluded.revision, updated_at = datetime('now')`
  ).run(params.id, data, revision);

  // Audit significant schema changes
  if (locals.user && oldSchema) {
    auditSchemaChanges(locals.user, params.id, oldSchema, body);
  }

  return json({ ok: true }, { headers: withRevision(revision) });
};

export const DELETE: RequestHandler = ({ params, locals }) => {
  const err = checkProjectAccess(db, locals, params.id, 'owner');
  if (err) return err;

  deleteProjectData(db, params.id);
  return json({ ok: true });
};
