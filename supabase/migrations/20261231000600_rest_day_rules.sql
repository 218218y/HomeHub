begin;

-- A rule may act before Shabbat and holidays begin and after they are over. The calendar and the sunset are counted at
-- home, by every computer alike (shared/contracts/rest-days.mts), so the cloud only makes sure that the moment is now
-- and that one computer acts. A home cannot be put right during Shabbat, so such a rule may act twenty minutes late.
create or replace function homehub_private.valid_home_rule(p_rule jsonb)
returns boolean language sql immutable set search_path = '' as $$
    select coalesce(case
        when jsonb_typeof(p_rule) <> 'object' or octet_length(p_rule::text) > 12000 then false
        when p_rule - array['name','enabled','when','only','do'] <> '{}' then false
        when jsonb_typeof(p_rule->'name') <> 'string' or jsonb_typeof(p_rule->'enabled') <> 'boolean'
            or jsonb_typeof(p_rule->'when') <> 'object' or jsonb_typeof(p_rule->'only') <> 'array'
            or jsonb_typeof(p_rule->'do') <> 'array' then false
        else char_length(p_rule->>'name') between 1 and 80
            and jsonb_array_length(p_rule->'only') <= 4
            and jsonb_array_length(p_rule->'do') between 1 and 8
            and case p_rule#>>'{when,kind}'
                when 'time' then p_rule#>>'{when,time}' ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
                    and case when p_rule->'when' ? 'date' then p_rule#>>'{when,date}' ~ '^20[0-9]{2}-[01][0-9]-[0-3][0-9]$'
                        else p_rule#>>'{when,days}' ~ '^([1-9]|[1-9][0-9]|1[01][0-9]|12[0-7])$' end
                when 'state' then p_rule#>>'{when,minutes}' ~ '^([0-9]|[1-9][0-9]|1[01][0-9]|120)$'
                    and char_length(p_rule#>>'{when,device}') between 1 and 96
                when 'rest' then p_rule#>>'{when,edge}' in ('before','after') and p_rule#>>'{when,of}' in ('all','shabbat','holidays')
                    and p_rule#>>'{when,minutes}' ~ '^([3-9][0-9]|[1-6][0-9]{2}|7[01][0-9]|720)$'
                else false end
        end, false);
$$;

create or replace function public.homehub_rules_claim(p_home uuid, p_protocol integer, p_id uuid, p_revision integer,
    p_occurrence timestamp, p_permit uuid, p_state text)
returns text language plpgsql security definer set search_path = '' as $$
declare
    v_user uuid;
    v_rule homehub_private.home_rules%rowtype;
    v_run homehub_private.home_rule_runs%rowtype;
    v_when jsonb;
    v_wall timestamp;
begin
    perform homehub_private.dreame_default_device_actor(p_home, p_protocol);
    perform from homehub_private.homes where id = p_home for update;
    v_user := homehub_private.dreame_default_device_actor(p_home, p_protocol);
    if p_id is null or p_permit is null or p_occurrence is null or p_state is null
        or p_state not in ('running','skipped','unreachable') then
        raise sqlstate '22023' using message = 'Invalid home rule claim';
    end if;
    select * into v_run from homehub_private.home_rule_runs where permit = p_permit;
    if found then
        return case when v_run.home_id = p_home and v_run.actor = v_user and v_run.rule = p_id
            and v_run.claimed_at > clock_timestamp() - interval '30 seconds' then 'granted' else 'late' end;
    end if;
    select * into v_rule from homehub_private.home_rules where home_id = p_home and id = p_id;
    if v_rule.id is null or v_rule.revision <> p_revision or v_rule.value->'enabled' <> 'true' then return 'changed'; end if;
    v_when := v_rule.value->'when';
    v_wall := clock_timestamp() at time zone 'Asia/Jerusalem';
    if v_when->>'kind' = 'time' then
        if to_char(p_occurrence, 'HH24:MI:SS.US') <> (v_when->>'time') || ':00.000000'
            or (case when v_when ? 'date' then to_char(p_occurrence, 'YYYY-MM-DD') <> v_when->>'date'
                else ((v_when->>'days')::integer & (1 << extract(dow from p_occurrence)::integer)) = 0 end)
            -- A rule that was saved in the middle of its minute begins with the next occurrence.
            or v_rule.updated_at at time zone 'Asia/Jerusalem' >= p_occurrence then return 'changed'; end if;
        if v_wall < p_occurrence then return 'early'; end if;
        if v_wall > p_occurrence + interval '150 seconds' then return 'late'; end if;
    elsif v_when->>'kind' = 'rest' then
        if p_occurrence <> date_trunc('minute', p_occurrence)
            or v_rule.updated_at at time zone 'Asia/Jerusalem' >= p_occurrence then return 'changed'; end if;
        if v_wall < p_occurrence then return 'early'; end if;
        if v_wall > p_occurrence + interval '20 minutes' then return 'late'; end if;
        -- Two versions of the count at home may differ by a minute, and it is still one evening.
        if exists (select from homehub_private.home_rule_runs where home_id = p_home and rule = p_id
            and occurrence > p_occurrence - interval '10 minutes') then return 'taken'; end if;
    else
        -- Computers that watch the same device notice the same change some seconds apart, and a reading that moves
        -- around its limit is not a new event every time.
        p_occurrence := v_wall;
        if exists (select from homehub_private.home_rule_runs where home_id = p_home and rule = p_id
            and claimed_at > clock_timestamp() - interval '10 minutes') then return 'taken'; end if;
    end if;
    insert into homehub_private.home_rule_runs(home_id, rule, occurrence, permit, actor, name, steps, state)
        values (p_home, p_id, p_occurrence, p_permit, v_user, v_rule.value->>'name', v_rule.value->'do', p_state)
        on conflict (home_id, rule, occurrence) do nothing;
    if not found then return 'taken'; end if;
    delete from homehub_private.home_rule_runs where home_id = p_home and permit in (
        select permit from homehub_private.home_rule_runs where home_id = p_home order by claimed_at desc offset 500);
    return 'granted';
end;
$$;

commit;
