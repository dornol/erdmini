select concat('col ', table_name, '.', column_name, ' ', column_type, ' ', is_nullable, ' ', ifnull(column_default, '-'), ' ', extra)
from information_schema.columns where table_schema not in ('mysql', 'sys', 'information_schema', 'performance_schema')
union all
select concat('idx ', table_name, ' ', if(index_name = 'PRIMARY', 'PRIMARY ', ''), non_unique, ' ', group_concat(column_name order by seq_in_index))
from information_schema.statistics where table_schema not in ('mysql', 'sys', 'information_schema', 'performance_schema')
group by table_schema, table_name, index_name, non_unique
union all
select concat('fk ', k.table_name, ' ', group_concat(k.column_name order by k.ordinal_position), ' -> ', k.referenced_table_name,
  '(', group_concat(k.referenced_column_name order by k.ordinal_position), ') ', r.delete_rule, ' ', r.update_rule)
from information_schema.key_column_usage k join information_schema.referential_constraints r on r.constraint_schema = k.constraint_schema and r.constraint_name = k.constraint_name
where k.referenced_table_name is not null group by k.table_schema, k.table_name, k.constraint_name, k.referenced_table_name, r.delete_rule, r.update_rule
union all
select concat('ck ', tc.table_name, ' ', cc.check_clause)
from information_schema.check_constraints cc join information_schema.table_constraints tc on tc.constraint_schema = cc.constraint_schema and tc.constraint_name = cc.constraint_name
where cc.constraint_schema not in ('mysql', 'sys');
