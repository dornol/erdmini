// node orm-dbml.mjs <file.dbml>…: parses each with @dbml/core and writes the SQL its
// exporter makes next to it (<file>.dbml.<postgres|mysql|mssql>.sql); prints `ok <file>` or `FAIL <file>: …`.
import { Parser, exporter } from '@dbml/core';
import { readFileSync, writeFileSync } from 'node:fs';
for (const f of process.argv.slice(2)) {
  const src = readFileSync(f, 'utf8');
  try {
    new Parser().parse(src, 'dbmlv2');
    for (const d of ['postgres', 'mysql', 'mssql']) writeFileSync(`${f}.${d}.sql`, exporter.export(src, d));
    console.log(`ok ${f}`);
  } catch (e) {
    const diags = e.diags ?? [e];
    console.log(`FAIL ${f}: ${diags.slice(0, 3).map((d) => `${d.message} (line ${d.location?.start?.line ?? '?'})`).join('; ')}`);
  }
}
