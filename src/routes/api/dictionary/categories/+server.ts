import type { RequestHandler } from './$types';
import { json } from '@sveltejs/kit';
import db from '#lib/server/db.ts';
import { listCategories } from '#lib/server/dictionary.ts';

export const GET: RequestHandler = ({ locals, url }) => {
  if (!locals.user) return json({ error: 'Unauthorized' }, { status: 401 });
  return json(listCategories(db, url.searchParams.get('dictionaryId') || undefined));
};
