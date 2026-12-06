set nocount on;
select 'col ' + t.name + '.' + c.name + ' ' + ty.name + '(' + cast(c.max_length as varchar) + ',' + cast(c.precision as varchar) + ',' + cast(c.scale as varchar) + ') '
  + case c.is_nullable when 1 then 'NULL' else 'NOT NULL' end + ' ' + isnull(dc.definition, '-') + case c.is_identity when 1 then ' IDENTITY' else '' end
from sys.columns c join sys.tables t on t.object_id = c.object_id join sys.types ty on ty.user_type_id = c.user_type_id
left join sys.default_constraints dc on dc.object_id = c.default_object_id
union all
select 'idx ' + object_name(i.object_id) + ' u' + cast(i.is_unique as varchar) + ' pk' + cast(i.is_primary_key as varchar) + ' '
  + string_agg(c.name, ',') within group (order by ic.key_ordinal)
from sys.indexes i join sys.index_columns ic on ic.object_id = i.object_id and ic.index_id = i.index_id
join sys.columns c on c.object_id = ic.object_id and c.column_id = ic.column_id
where i.type > 0 and objectproperty(i.object_id, 'IsUserTable') = 1
group by i.object_id, i.name, i.is_unique, i.is_primary_key
union all
select 'fk ' + object_name(f.parent_object_id) + ' ' + string_agg(col_name(fc.parent_object_id, fc.parent_column_id), ',') + ' -> '
  + object_name(f.referenced_object_id) + '(' + string_agg(col_name(fc.referenced_object_id, fc.referenced_column_id), ',') + ') '
  + f.delete_referential_action_desc + ' ' + f.update_referential_action_desc
from sys.foreign_keys f join sys.foreign_key_columns fc on fc.constraint_object_id = f.object_id
group by f.parent_object_id, f.name, f.referenced_object_id, f.delete_referential_action_desc, f.update_referential_action_desc
union all
select 'ck ' + object_name(parent_object_id) + ' ' + definition from sys.check_constraints;
