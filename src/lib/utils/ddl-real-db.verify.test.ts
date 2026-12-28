/**
 * Writes the DDL that scripts/verify-ddl.sh runs against real databases:
 * every source of ddl-verify-sources.ts exported to every dialect.
 * Skipped unless DDL_VERIFY_OUT names a directory.
 */
import { describe, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { Dialect } from '#lib/types/erd.ts';
import { exportDDL } from './ddl-export';
import { verifySources } from './ddl-verify-sources';

const OUT = process.env.DDL_VERIFY_OUT;
const DIALECTS: Dialect[] = ['postgresql', 'mysql', 'mariadb', 'mssql', 'oracle', 'sqlite', 'h2'];

describe.skipIf(!OUT)('DDL for real-database verification', () => it('writes every source to every dialect', async () => {
  mkdirSync(OUT!, { recursive: true });
  for (const [name, schema] of await verifySources()) {
    for (const d of DIALECTS) writeFileSync(`${OUT}/${name}.${d}.sql`, exportDDL(schema, d));
  }
}));
