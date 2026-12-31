/**
 * Schema responses report the stored revision in this header; a save sends the
 * revision it is based on. A header of our own, because proxies rewrite ETags.
 */
export const SCHEMA_REVISION_HEADER = 'X-Schema-Revision';
