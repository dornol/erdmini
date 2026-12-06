set heading off feedback off pagesize 0 linesize 4000 long 4000 trimspool on
select 'col ' || table_name || '.' || column_name || ' ' || data_type || '(' || data_length || ',' || data_precision || ',' || data_scale || ') '
  || nullable || ' ' || identity_column || ' ' || nvl(trim(data_default_vc), '-')
from dba_tab_cols where owner in (&USERS) and hidden_column = 'NO'
union all
select 'con ' || c.table_name || ' ' || c.constraint_type || ' '
  || (select listagg(column_name, ',') within group (order by position) from dba_cons_columns cc where cc.owner = c.owner and cc.constraint_name = c.constraint_name)
  || ' ' || c.delete_rule || ' ' || (select table_name from dba_constraints r where r.owner = c.r_owner and r.constraint_name = c.r_constraint_name)
  || ' ' || case when c.constraint_type = 'C' then c.search_condition_vc end
from dba_constraints c where owner in (&USERS) and constraint_type in ('P', 'U', 'R', 'C')
  and not (constraint_type = 'C' and search_condition_vc like '% IS NOT NULL')
union all
select 'idx ' || i.table_name || ' ' || i.uniqueness || ' '
  || (select listagg(column_name, ',') within group (order by column_position) from dba_ind_columns ic where ic.index_owner = i.owner and ic.index_name = i.index_name)
from dba_indexes i where owner in (&USERS) and index_type <> 'LOB' and generated = 'N';
exit
