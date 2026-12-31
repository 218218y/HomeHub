begin;

-- One schedule may tell every camera of the home what it needs, each in its own way, so a rule holds more devices.
create or replace function homehub_private.valid_home_rule(p_rule jsonb)
returns boolean language sql immutable set search_path = '' as $$
    select coalesce(case
        when jsonb_typeof(p_rule) <> 'object' or octet_length(p_rule::text) > 20000 then false
        when p_rule - array['name','enabled','when','only','do'] <> '{}' then false
        when jsonb_typeof(p_rule->'name') <> 'string' or jsonb_typeof(p_rule->'enabled') <> 'boolean'
            or jsonb_typeof(p_rule->'when') <> 'object' or jsonb_typeof(p_rule->'only') <> 'array'
            or jsonb_typeof(p_rule->'do') <> 'array' then false
        else char_length(p_rule->>'name') between 1 and 80
            and jsonb_array_length(p_rule->'only') <= 4
            and jsonb_array_length(p_rule->'do') between 1 and 24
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

create or replace function public.homehub_rules_finish(p_home uuid, p_protocol integer, p_permit uuid, p_outcomes jsonb)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
    v_user uuid := homehub_private.dreame_default_device_actor(p_home, p_protocol);
begin
    if jsonb_typeof(p_outcomes) is distinct from 'array' or jsonb_array_length(p_outcomes) > 24 or exists (
        select from jsonb_array_elements(p_outcomes) outcome where outcome #>> '{}' is null
            or outcome #>> '{}' not in ('verified','sent','unconfirmed','rejected','unreachable','unsupported')) then
        raise sqlstate '22023' using message = 'Invalid home rule outcome';
    end if;
    update homehub_private.home_rule_runs set state = 'done', outcomes = p_outcomes
        where home_id = p_home and permit = p_permit and actor = v_user and state = 'running'
            and jsonb_array_length(steps) = jsonb_array_length(p_outcomes);
    return found or exists (select from homehub_private.home_rule_runs
        where home_id = p_home and permit = p_permit and actor = v_user and state = 'done' and outcomes = p_outcomes);
end;
$$;

commit;
