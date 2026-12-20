-- EFLOW PERFORMANCE | SQL Editor | PostgreSQL 17 | read-only diagnostics
-- Run one numbered statement at a time as a project operator. Export 01 as CSV
-- at both boundaries of a matched window. Include all rows. Keep query IDs as text.
-- Do not reset counters. 02 reads statement text, so run it once per investigation,
-- not in a polling loop. It may show SQL fragments. Keep those results private.
-- See plans.sql for EXPLAIN and README.md for non-SQL infrastructure signals.

-- 01 | Statement counters without fetching query bodies. Includes app roles and two current Realtime IDs
select statement_timestamp() as captured_at, i.stats_reset, i.dealloc, s.stats_since,
       s.dbid, s.userid::regrole::text as db_role, s.queryid::text as id,
       s.calls,s.total_exec_time,s.mean_exec_time,s.stddev_exec_time,s.max_exec_time,
       s.shared_blks_hit,s.shared_blks_read,s.temp_blks_written,s.rows
from extensions.pg_stat_statements(false) s cross join extensions.pg_stat_statements_info i
where s.toplevel and s.dbid=(select oid from pg_database where datname=current_database())
  and (s.userid::regrole::text in ('authenticated','anon','service_role')
       or s.queryid in (-533960171843504854,-2921181472703741630))
order by s.total_exec_time desc;

-- 02 | All roles by cumulative time, mean and standard deviation (10+ calls), maxima and spills
with base as (
  select userid::regrole::text as db_role, queryid::text as id, stats_since, calls,
         total_exec_time, mean_exec_time, stddev_exec_time, max_exec_time,
         shared_blks_hit, shared_blks_read, temp_blks_written, rows,
         coalesce(substring(query from '"public"\."([^"]+)"'),
                  substring(query from 'FROM (realtime\.[a-z_]+)'),
                  left(regexp_replace(query,'\s+',' ','g'),100)) as label
  from extensions.pg_stat_statements
  where dbid = (select oid from pg_database where datname=current_database()) and toplevel
), ranked as (
  select *,
         row_number() over (order by total_exec_time desc) as total_rank,
         row_number() over (order by case when calls>=10 then mean_exec_time end desc nulls last) as mean_rank,
         row_number() over (order by case when calls>=10 then stddev_exec_time end desc nulls last) as sd_rank,
         row_number() over (order by max_exec_time desc) as max_rank,
         row_number() over (order by temp_blks_written desc) as temp_rank,
         round((100*total_exec_time/nullif(sum(total_exec_time) over (),0))::numeric,3) as pct
  from base
)
select * from ranked where total_rank<=30 or mean_rank<=15 or sd_rank<=15
  or max_rank<=10 or (temp_rank<=10 and temp_blks_written>0)
order by total_rank;

-- 03 | Execution time and temp writes by role
select userid::regrole::text as role, count(*) as shapes, sum(calls) calls, round(sum(total_exec_time)::numeric,2) total_ms, sum(shared_blks_hit) hits, sum(shared_blks_read) reads, sum(temp_blks_written) as temp
from extensions.pg_stat_statements
where toplevel and dbid=(select oid
from pg_database
where datname=current_database())
group by 1
order by 4 desc;

-- 04 | Database counters and reset boundaries
select now() as observed_at, datname, stats_reset, numbackends, deadlocks,
       blks_read,blks_hit, temp_files,temp_bytes, xact_commit,xact_rollback,
       sessions,sessions_abandoned,sessions_fatal,sessions_killed,blk_read_time,blk_write_time
from pg_stat_database where datname=current_database();

-- 05 | Active settings including connection reserves, memory, vacuum and timeout defaults
select name,setting,unit,source
from pg_settings
where name in ('max_connections','superuser_reserved_connections','reserved_connections','statement_timeout','lock_timeout','idle_in_transaction_session_timeout','work_mem','shared_buffers','track_io_timing','autovacuum','autovacuum_vacuum_threshold','autovacuum_vacuum_scale_factor','autovacuum_analyze_threshold','autovacuum_analyze_scale_factor','pg_stat_statements.track','pg_stat_statements.max','block_size','temp_file_limit','log_min_duration_statement')
order by 1;

-- 06 | Role/database overrides. The SQL Editor session alone is not representative
select coalesce(r.rolname,'all') as role, d.datname, c
from pg_db_role_setting s
left join pg_roles r on r.oid=s.setrole
left join pg_database d on d.oid=s.setdatabase, unnest(setconfig) c
where c ~ '(timeout|pool|work_mem|max_rows)';

-- 07 | RPC settings. A function setting alone does not prove the effective request deadline
select n.nspname ns, p.proname fn, unnest(p.proconfig) cfg
from pg_proc p
join pg_namespace n on n.oid=p.pronamespace
where array_to_string(p.proconfig,',') like '%timeout%' and (n.nspname='public' or n.nspname like 'eflow%')
order by 1,2;

-- 08 | Backend types and applications. Excludes this diagnostic connection
select now() as observed_at,usename,application_name,backend_type,state,wait_event_type,wait_event, count(*), max(now()-xact_start)::text max_tx, count(*) filter(where cardinality(pg_blocking_pids(pid))>0) blocked
from pg_stat_activity
where pid<>pg_backend_pid()
group by 2,3,4,5,6,7;

-- 09 | Blockers, open transactions and active queries without query text
select now() as observed_at, pid, usename, application_name, state,wait_event_type,wait_event,
       now()-xact_start as tx_age, now()-query_start as query_age,
       pg_blocking_pids(pid) as blockers,query_id::text as query_id
from pg_stat_activity where pid<>pg_backend_pid()
and (cardinality(pg_blocking_pids(pid))>0 or state like 'idle in transaction%' or state='active')
order by xact_start nulls last;

-- 10 | Waiting locks and access-exclusive locks
select a.pid, l.locktype,l.mode, l.granted, l.relation::regclass as relation, now()-a.xact_start as tx_age,pg_blocking_pids(l.pid) as blockers from pg_locks l join pg_stat_activity a on a.pid=l.pid where not l.granted or l.mode='AccessExclusiveLock' order by a.xact_start;

-- 11 | Scheduler failures in the last day
select jobid,status,count(*) n,count(*) filter (where return_message='job startup timeout') startup_timeout,
       count(*) filter (where return_message ilike '%statement timeout%') statement_timeout,
       min(start_time) earliest, max(start_time) latest
from cron.job_run_details where start_time>now()-interval '24 hours' group by 1,2 order by 1,2;

-- 12 | Daily scheduler history from the original observation window, including job 19
select date_trunc('day',start_time)::date as run_date,count(*) runs,count(*) filter(where status='failed') failed, count(*) filter(where jobid=19) activation_runs,round((percentile_cont(0.95) within group(order by extract(epoch from end_time-start_time)) filter(where status='succeeded' and jobid=19))::numeric,3) activation_p95_secs, round(max(extract(epoch from end_time-start_time)) filter(where status='succeeded' and jobid=19),3) activation_max_secs from cron.job_run_details where start_time>=date '2026-11-18' group by 1 order by 1;

-- 13 | Public heap and index shared-buffer hit percentages, cumulative
select now(), sum(n_live_tup) as estimated_rows, sum(n_dead_tup) as estimated_dead, count(*) as tables,
 round(100.0*sum(heap_blks_hit)/nullif(sum(heap_blks_hit+heap_blks_read),0),5) heap_hit_pct,
 round(100.0*sum(idx_blks_hit)/nullif(sum(idx_blks_hit+idx_blks_read),0),5) index_hit_pct
from pg_stat_user_tables s join pg_statio_user_tables io using(relid,schemaname,relname) where schemaname='public';

-- 14 | Relation sizes, cache, scans and estimated churn. Compare deltas across samples
select s.schemaname as ns, s.relname as tbl,n_live_tup live,n_dead_tup dead, n_mod_since_analyze mods,seq_scan seq,seq_tup_read scanned,idx_scan idx,n_tup_ins ins,n_tup_upd upd,n_tup_hot_upd hot,n_tup_del del, greatest(last_vacuum,last_autovacuum) vac, greatest(last_analyze,last_autoanalyze) analyzed,autovacuum_count av, pg_total_relation_size(s.relid) bytes, pg_indexes_size(s.relid) ib,heap_blks_read hr,heap_blks_hit hh,idx_blks_read ir,idx_blks_hit ih, c.reloptions opts, c.relrowsecurity rls
from pg_stat_user_tables s
join pg_statio_user_tables i using(relid,schemaname,relname)
join pg_class c on c.oid=s.relid
order by bytes desc;

-- 15 | I/O by backend, object and context. Inspect stats_reset
select backend_type,object,context,reads,writes,writebacks,extends,hits,evictions,fsyncs,stats_reset
from pg_stat_io
where coalesce(reads,0)+coalesce(writes,0)+coalesce(hits,0)>0
order by 1,2,3;

-- 16 | Public, Eflow and storage index usage, dependencies and definitions
select s.schemaname ns, s.relname tbl, s.indexrelname idx,idx_scan scans,idx_tup_read tup, pg_relation_size(s.indexrelid) bytes, i.indisunique unq, i.indisprimary pk, i.indisreplident ri, i.indisvalid valid, exists(select
from pg_constraint
where conindid=s.indexrelid) as dep, pg_get_indexdef(s.indexrelid) def
from pg_stat_user_indexes s
join pg_index i on i.indexrelid=s.indexrelid
where s.schemaname='public' or s.schemaname like 'eflow%' or s.schemaname='storage'
order by 1,2,3;

-- 17 | Public duplicate key candidates. Inspect full definitions and dependencies first
select ns.nspname ns, t.relname tbl, array_agg(ic.relname
order by ic.relname) identical_keys
from pg_index i
join pg_class ic on ic.oid=i.indexrelid
join pg_class t on t.oid=i.indrelid
join pg_namespace ns on ns.oid=t.relnamespace
where ns.nspname='public' and i.indisvalid and i.indisready
group by ns.nspname, t.relname, ic.relam, i.indkey, i.indclass, i.indcollation, i.indoption, i.indnkeyatts,
         i.indisunique, i.indnullsnotdistinct, pg_get_expr(i.indpred, i.indrelid), pg_get_expr(i.indexprs, i.indrelid)
having count(*)>1
order by 1,2;

-- 18 | Exact duplicate groups found during this review. Recheck before cleanup
select i.indexrelid::regclass::text as index_name, pg_get_indexdef(i.indexrelid) def, i.indisprimary, i.indisunique, i.indisvalid, i.indisreplident, i.indisclustered, exists(select
from pg_constraint
where conindid=i.indexrelid) is_constraint, s.idx_scan, pg_relation_size(i.indexrelid) bytes
from pg_index i
join pg_stat_user_indexes s on i.indexrelid=s.indexrelid
where s.schemaname='public' and s.indexrelname in ('idx_project_office_members_user_office','project_office_members_user','idx_tasks_org_id','tasks_org_id_idx','tasks_org_idx','tasks_assigned_to_idx','tasks_assignee_idx')
order by 1;

-- 19 | Conservative FK screen. Excludes partial indexes. Physical key order within the equality prefix may vary
select n.nspname as ns, c.relname as tbl, co.conname, pg_get_constraintdef(co.oid) as def, s.n_live_tup live
from pg_constraint co
join pg_class c on c.oid=co.conrelid
join pg_namespace n on n.oid=c.relnamespace
left join pg_stat_user_tables s on s.relid=c.oid
where contype='f' and (n.nspname in ('public','storage') or n.nspname like 'eflow%')
and not exists (select 1
from pg_index i
join pg_class ci on ci.oid=i.indexrelid
join pg_am a on a.oid=ci.relam
where i.indrelid=co.conrelid and i.indisvalid and i.indisready and i.indpred is null and a.amname='btree' and i.indnkeyatts>=cardinality(co.conkey) and (i.indkey::smallint[])[0:cardinality(co.conkey)-1] @> co.conkey)
order by 1,2,3;

-- 20 | JSONB columns. Check the index inventory for matching expression and GIN keys
select table_schema ns,table_name tbl, string_agg(column_name,', '
order by ordinal_position) cols
from information_schema.columns
where data_type='jsonb' and (table_schema='public' or table_schema like 'eflow%')
group by 1,2
order by 1,2;

-- 21 | Top-level containment/path operator screen. Does not see nested RPC internals
select userid::regrole::text role, count(*) shapes, sum(calls) calls, round(sum(total_exec_time)::numeric,1) ms
from extensions.pg_stat_statements
where toplevel and query ~ '(@>|<@|@@|@\?)' and userid::regrole::text in ('authenticated','anon','service_role')
group by 1;

-- 22 | Every RLS expression and role
select schemaname ns,tablename tbl,policyname pol,cmd,permissive,roles::text,qual,with_check ck
from pg_policies
order by 1,2,3;

-- 23 | Direct auth expressions after stripping common scalar subselects. Text screen only
select schemaname, tablename, policyname, roles,cmd,permissive,qual,with_check
from pg_policies
where concat_ws(' ',qual,with_check) ~ 'auth\.(uid|jwt|role)\('
  and regexp_replace(concat_ws(' ',qual,with_check),'SELECT auth\.(uid|jwt|role)\(\)','','gi') ~ 'auth\.(uid|jwt|role)\('
order by 1,2,3;

-- 24 | Exact-role permissive overlaps, a lower bound because ALL and PUBLIC also overlap
select schemaname,tablename,cmd,roles::text, count(*) n
from pg_policies
where permissive='PERMISSIVE'
group by 1,2,3,4
having count(*)>1
order by 5 desc;

-- 25 | Functions referenced directly by each policy. Dependencies may repeat
select s.nspname ns, c.relname tbl, pol.polname pol, pn.nspname fns, p.proname fn, p.pronargs nargs, p.prosecdef sd, p.provolatile vol, p.proconfig::text cfg, pg_get_function_identity_arguments(p.oid) args
from pg_policy pol
join pg_class c on c.oid=pol.polrelid
join pg_namespace s on s.oid=c.relnamespace
join pg_depend d on d.classid='pg_policy'::regclass and d.objid=pol.oid and d.refclassid='pg_proc'::regclass
join pg_proc p on p.oid=d.refobjid
join pg_namespace pn on pn.oid=p.pronamespace
order by 1,2,3,4,5;

-- 26 | External policy column references without/with a full leading index. Not every column is a lookup
select n.nspname ns, c.relname tbl, p.polname pol, sn.nspname sns, sc.relname stbl, sa.attname col,exists (select
from pg_index idx
where idx.indrelid=sc.oid and idx.indisvalid and idx.indkey[0]=sa.attnum and idx.indpred is null) leading_index
from pg_policy p
join pg_class c on c.oid=p.polrelid
join pg_namespace n on n.oid=c.relnamespace
join pg_depend d on d.classid='pg_policy'::regclass and d.objid=p.oid and d.refclassid='pg_class'::regclass and d.refobjid<>p.polrelid
join pg_class sc on sc.oid=d.refobjid
join pg_namespace sn on sn.oid=sc.relnamespace
join pg_attribute sa on sa.attrelid=sc.oid and sa.attnum=d.refobjsubid
order by 1,2,3,4,5,6;

-- 27 | Public definer owner, configuration, grants and body flags. These are triage signals
select n.nspname ns, p.proname fn, pg_get_function_identity_arguments(p.oid) args, p.proowner::regrole::text as owner, p.prosecdef sd, p.provolatile vol, p.proconfig::text as cfg, has_function_privilege('anon', p.oid,'execute') anon, has_function_privilege('authenticated', p.oid,'execute') authed, p.prorettype::regtype::text ret, p.prosrc ~* 'auth\.(uid|jwt)\(' as direct_auth, p.prosrc ~* '\m(insert|update|delete|truncate)\M' as possible_write
from pg_proc p
join pg_namespace n on n.oid=p.pronamespace
where n.nspname='public' and p.prosecdef
order by 1,2,3;

-- 28 | Public RLS, policy counts and SELECT grants
select relname, relrowsecurity, relforcerowsecurity, (select count(*)
from pg_policy p
where p.polrelid=c.oid) policies, has_table_privilege('anon', c.oid,'SELECT') anon_select, has_table_privilege('authenticated', c.oid,'SELECT') authed_select
from pg_class c
where relnamespace='public'::regnamespace and relkind in ('r','p')
order by 1;

-- 29 | Publication sizes and replica identity FULL
select pubname, count(*), count(*) filter(where c.relreplident='f') full_identity
from pg_publication_tables t
join pg_class c on c.oid=format('%I.%I', t.schemaname, t.tablename)::regclass
group by 1;

-- 30 | Publication membership and table change counts
select p.pubname, t.schemaname, t.tablename, c.relreplident, s.n_tup_ins, s.n_tup_upd, s.n_tup_del
from pg_publication p
join pg_publication_tables t using(pubname)
join pg_class c on c.oid=format('%I.%I', t.schemaname, t.tablename)::regclass
left join pg_stat_user_tables s on s.relid=c.oid
order by 1,2,3;

-- 31 | Current logical/physical slots and retained WAL
select slot_type,active,wal_status, pg_wal_lsn_diff(pg_current_wal_lsn(),restart_lsn) retained_bytes
from pg_replication_slots;

-- 32 | Rows whose entity kind can matter to the current restrictive audit helper
select count(*) as n, count(*) filter(where entity_type in ('task','project')) as project_or_task, count(*) filter(where action='project.draft_discarded') as discarded from public.audit_events;

-- 33 | Performance and visibility migration identifiers. Version strings alone are not execution times
select version,name from supabase_migrations.schema_migrations
where version>='20261118210000' and (name ilike '%optim%' or name ilike '%performance%' or name ilike '%visibility%' or name ilike '%cron%')
order by 1;
