select 'col ' || m.name || '.' || p.name || ' ' || p.type || ' nn' || p."notnull" || ' ' || ifnull(p.dflt_value, '-') || ' pk' || p.pk
from sqlite_master m, pragma_table_info(m.name) p where m.type = 'table' and m.name not like 'sqlite_%'
union all
select 'fk ' || m.name || ' ' || p."from" || ' -> ' || p."table" || '(' || p."to" || ') ' || p.on_delete || ' ' || p.on_update
from sqlite_master m, pragma_foreign_key_list(m.name) p where m.type = 'table'
union all
select 'idx ' || m.name || ' ' || il.origin || ' ' || il."unique" || ' '
  || (select group_concat(ii.name) from pragma_index_info(il.name) ii)
from sqlite_master m, pragma_index_list(m.name) il where m.type = 'table'
union all
select 'ck ' || m.name || ' ' || count(*) from sqlite_master m where m.type = 'table' and m.sql like '%CHECK (%' group by m.name;
