-- Emulate the database-facing Supabase Auth contract in a disposable PostgreSQL instance.
-- Authentication/signature verification itself is exercised only against the hosted sandbox.
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create schema auth;
create table auth.users (id uuid primary key);
create function auth.jwt() returns jsonb language sql stable as $$
    select nullif(current_setting('request.jwt.claims', true), '')::jsonb;
$$;
create function auth.uid() returns uuid language sql stable as $$ select (auth.jwt()->>'sub')::uuid; $$;
grant usage on schema auth to anon, authenticated, service_role;

-- Match the legacy public defaults on hosted projects. Migrations must revoke these explicitly.
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;

create schema test;
grant usage on schema test to anon, authenticated;
create function test.check(ok boolean, description text) returns void language plpgsql as $$
begin
    if ok is distinct from true then raise exception 'Assertion failed: %', description; end if;
end;
$$;
create function test.denied(statement text, expected_state text default '42501') returns void language plpgsql as $$
begin
    begin
        execute statement;
    exception when others then
        if sqlstate = expected_state then return; end if;
        raise;
    end;
    raise exception 'Unexpectedly allowed: %', statement;
end;
$$;
create function test.actor(user_id text, aal text default 'aal1') returns text language sql as $$
    select set_config('request.jwt.claims', jsonb_build_object('sub',user_id,'aal',aal,'role','authenticated')::text, true);
$$;
