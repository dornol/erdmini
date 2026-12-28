import type { RequestHandler } from './$types';
import { json } from '@sveltejs/kit';
import db from '#lib/server/db.ts';
import { requireAdmin } from '#lib/server/auth/guards.ts';
import { importWords } from '#lib/server/dictionary.ts';
import type { WordStatus } from '#lib/server/dictionary.ts';
import { logAudit } from '#lib/server/audit.ts';
import { err } from '#lib/server/api-helpers.ts';

export const POST: RequestHandler = async ({ locals, request, url }) => {
  const adminErr = requireAdmin(locals);
  if (adminErr) return adminErr;

  const body = await request.json();
  if (!Array.isArray(body)) {
    return err('Expected JSON array of { word, meaning, description?, category? }');
  }
  if (body.length > 5000) {
    return err('Maximum 5000 words per import');
  }

  const dictionaryId = url.searchParams.get('dictionaryId') || undefined;
  const status = (url.searchParams.get('status') || 'approved') as WordStatus;
  if (!['approved', 'pending', 'rejected'].includes(status)) {
    return err('Invalid status');
  }
  const result = importWords(db, body, locals.user!.id, dictionaryId, status);
  logAudit({
    action: 'import_dictionary_words',
    category: 'system',
    userId: locals.user!.id,
    username: locals.user!.username,
    detail: { dictionaryId, status, created: result.created, updated: result.updated, errorCount: result.errors.length },
    source: 'web',
  });
  return json(result);
};
