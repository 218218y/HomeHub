-- Reads the schema of HomeHub and changes nothing. The result is one JSON object: the name of
-- every function, column, constraint, index and trigger, with a digest of its definition.
-- A line that is only a comment does not count.
-- CI runs it on supabase/migrations. scripts/compare-schema.mts compares that with production.
with schemas as (
    select oid, nspname from pg_catalog.pg_namespace where nspname in ('public','homehub_private')
), functions as (
    select 'function ' || p.oid::regprocedure::text as name,
        pg_catalog.md5(regexp_replace(
            replace(pg_catalog.pg_get_functiondef(p.oid), chr(13), ''), '\n[ \t]*--[^\n]*', '', 'g') || array_to_string(array(
            select r.rolname::text from pg_catalog.pg_roles r
            where r.rolname in ('anon','authenticated','service_role')
              and pg_catalog.has_function_privilege(r.oid, p.oid, 'execute') order by 1), ',')) as digest
    from pg_catalog.pg_proc p join schemas s on s.oid = p.pronamespace
    where p.prokind = 'f' and (s.nspname = 'homehub_private' or p.proname like 'homehub\_%')
), tables as (
    select c.oid, c.relname, c.relrowsecurity, c.relacl
    from pg_catalog.pg_class c join schemas s on s.oid = c.relnamespace
    where s.nspname = 'homehub_private' and c.relkind in ('r','p')
), columns as (
    select 'column ' || t.relname || '.' || a.attname as name,
        pg_catalog.md5(concat_ws('|', pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull, a.attidentity,
            a.attgenerated, pg_catalog.pg_get_expr(d.adbin, d.adrelid))) as digest
    from tables t join pg_catalog.pg_attribute a on a.attrelid = t.oid and a.attnum > 0 and not a.attisdropped
    left join pg_catalog.pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
), protection as (
    select 'table ' || t.relname as name,
        pg_catalog.md5(concat_ws('|', t.relrowsecurity, array_to_string(array(
            select r.rolname || ':' || x.privilege from pg_catalog.pg_roles r
            cross join (values ('select'),('insert'),('update'),('delete')) x(privilege)
            where r.rolname in ('anon','authenticated','service_role')
              and pg_catalog.has_table_privilege(r.oid, t.oid, x.privilege) order by 1), ','))) as digest
    from tables t
), constraints as (
    select 'constraint ' || t.relname || '.' || c.conname as name,
        pg_catalog.md5(pg_catalog.pg_get_constraintdef(c.oid)) as digest
    from tables t join pg_catalog.pg_constraint c on c.conrelid = t.oid where c.contype <> 'n'
), indexes as (
    select 'index ' || i.indexrelid::regclass::text as name,
        pg_catalog.md5(pg_catalog.pg_get_indexdef(i.indexrelid)) as digest
    from tables t join pg_catalog.pg_index i on i.indrelid = t.oid
), triggers as (
    select 'trigger ' || t.relname || '.' || g.tgname as name,
        pg_catalog.md5(concat_ws('|', pg_catalog.pg_get_triggerdef(g.oid), g.tgenabled)) as digest
    from tables t join pg_catalog.pg_trigger g on g.tgrelid = t.oid where not g.tgisinternal
), policies as (
    select 'policy ' || t.relname || '.' || p.polname as name,
        pg_catalog.md5(concat_ws('|', p.polcmd, pg_catalog.pg_get_expr(p.polqual, p.polrelid),
            pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid))) as digest
    from tables t join pg_catalog.pg_policy p on p.polrelid = t.oid
), everything as (
    select * from functions union all select * from columns union all select * from protection
    union all select * from constraints union all select * from indexes union all select * from triggers
    union all select * from policies
)
select jsonb_object_agg(name, digest order by name) as fingerprint from everything;
