with ns as (select oid from pg_namespace where nspname not in ('pg_catalog', 'information_schema') and nspname not like 'pg_toast%')
select 'col ' || c.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
  || case when a.attnotnull then ' NOT NULL' else '' end || coalesce(' DEFAULT ' || pg_get_expr(d.adbin, d.adrelid), '')
from pg_attribute a join pg_class c on c.oid = a.attrelid left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
where c.relkind = 'r' and c.relnamespace in (select oid from ns) and a.attnum > 0 and not a.attisdropped
union all
select 'con ' || conrelid::regclass::text || ' ' || pg_get_constraintdef(oid)
from pg_constraint where conrelid <> 0 and connamespace in (select oid from ns)
union all
select 'idx ' || regexp_replace(pg_get_indexdef(indexrelid), 'INDEX \S+ ON', 'INDEX ON') from pg_index i
where not exists (select 1 from pg_constraint where conindid = i.indexrelid and contype in ('p', 'u'))
  and indrelid in (select oid from pg_class where relnamespace in (select oid from ns));
