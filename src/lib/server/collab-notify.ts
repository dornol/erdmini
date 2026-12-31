import type { ERDSchema } from '#lib/types/erd.ts';

export type SchemaChangeSource = 'collab' | 'mcp';

/** What an editor needs to merge the change into its own edits instead of being replaced by it. */
export interface SchemaChange {
  /** The schema the change was made on. */
  base?: ERDSchema;
  revision: number;
}

declare global {
  var __erdmini_collabDatabase: { suspendDatabase: () => void; resumeDatabase: () => void } | undefined;
	// eslint-disable-next-line no-var
	var __erdmini_notifySchemaChange: ((projectId: string, schema: object, source?: SchemaChangeSource, change?: SchemaChange) => void) | undefined;
}

export function notifyCollabSchemaChange(projectId: string, schema: ERDSchema, source: SchemaChangeSource = 'collab', change?: SchemaChange): void {
	globalThis.__erdmini_notifySchemaChange?.(projectId, schema, source, ...(change ? [change] : []));
}
