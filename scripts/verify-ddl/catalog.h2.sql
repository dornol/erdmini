select 'col ' || table_name || '.' || column_name || ' ' || data_type || coalesce('(' || character_maximum_length || ')', '')
  || coalesce('(' || numeric_precision || ',' || numeric_scale || ')', '') || ' ' || is_nullable || ' ' || coalesce(column_default, '-') || ' ' || is_identity
from information_schema.columns where table_schema <> 'INFORMATION_SCHEMA'
union all
select 'con ' || tc.table_name || ' ' || tc.constraint_type || ' '
  || coalesce((select listagg(column_name, ',') within group (order by ordinal_position) from information_schema.key_column_usage k
     where k.constraint_schema = tc.constraint_schema and k.constraint_name = tc.constraint_name), '')
  || coalesce(' ' || (select rc.delete_rule || ' ' || rc.update_rule from information_schema.referential_constraints rc
     where rc.constraint_schema = tc.constraint_schema and rc.constraint_name = tc.constraint_name), '')
  || coalesce(' ' || (select cc.check_clause from information_schema.check_constraints cc
     where cc.constraint_schema = tc.constraint_schema and cc.constraint_name = tc.constraint_name), '')
from information_schema.table_constraints tc where tc.table_schema <> 'INFORMATION_SCHEMA'
union all
select 'idx ' || i.table_name || ' ' || i.index_type_name || ' '
  || (select listagg(ic.column_name, ',') within group (order by ic.ordinal_position) from information_schema.index_columns ic
      where ic.index_schema = i.index_schema and ic.index_name = i.index_name)
from information_schema.indexes i where i.table_schema <> 'INFORMATION_SCHEMA';
