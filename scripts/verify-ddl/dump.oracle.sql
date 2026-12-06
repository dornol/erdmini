set long 1000000 longchunksize 1000000 pagesize 0 linesize 32767 trimspool on heading off feedback off verify off
begin
  dbms_metadata.set_transform_param(dbms_metadata.session_transform, 'SQLTERMINATOR', true);
  dbms_metadata.set_transform_param(dbms_metadata.session_transform, 'PRETTY', true);
  dbms_metadata.set_transform_param(dbms_metadata.session_transform, 'SEGMENT_ATTRIBUTES', false);
end;
/
select dbms_metadata.get_ddl('TABLE', table_name, owner) from dba_tables where owner in (&USERS) order by owner, table_name;
select dbms_metadata.get_ddl('INDEX', i.index_name, i.owner) from dba_indexes i
where i.owner in (&USERS) and i.index_type <> 'LOB' and i.generated = 'N'
  and not exists (select 1 from dba_constraints c where c.owner = i.owner and c.index_name = i.index_name);
select dbms_metadata.get_dependent_ddl('COMMENT', t.table_name, t.owner) from dba_tables t
where t.owner in (&USERS) and (exists (select 1 from dba_tab_comments c where c.owner = t.owner and c.table_name = t.table_name and c.comments is not null)
  or exists (select 1 from dba_col_comments c where c.owner = t.owner and c.table_name = t.table_name and c.comments is not null));
exit
