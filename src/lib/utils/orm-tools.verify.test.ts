/**
 * Writes what scripts/verify-ddl.sh `orm` checks with each format's own tool:
 * every source of ddl-verify-sources.ts as Prisma schema, Drizzle schema
 * (per dialect) and DBML. Skipped unless ORM_VERIFY_OUT names a directory.
 */
import { describe, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { exportPrisma } from './prisma-export';
import { exportDrizzle } from './drizzle-export';
import { exportDBML } from './dbml-export';
import { verifySources } from './ddl-verify-sources';

const OUT = process.env.ORM_VERIFY_OUT;

describe.skipIf(!OUT)('ORM schemas for tool verification', () => it('writes every source in every format', async () => {
  mkdirSync(OUT!, { recursive: true });
  for (const [name, schema] of await verifySources()) {
    for (const p of ['postgresql', 'mysql', 'sqlserver', 'sqlite'] as const) writeFileSync(`${OUT}/${name}.${p}.prisma`, exportPrisma(schema, { provider: p }));
    writeFileSync(`${OUT}/${name}.dbml`, exportDBML(schema));
    for (const d of ['postgresql', 'mysql', 'sqlite'] as const) writeFileSync(`${OUT}/${name}.${d}.drizzle.ts`, exportDrizzle(schema, { dialect: d }));
  }
}));
