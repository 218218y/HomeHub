-- Removes the functions that 20261224000100_dreame_single_definitions.sql replaced.
-- Apply it only after that migration has served real runs: from here its rollback no longer works.
begin;

do $$
begin
    if exists(select from pg_catalog.pg_proc where pronamespace='homehub_private'::regnamespace
        and proname in ('dreame_history_run','dreame_history_run_v2','dreame_stop_dispatch','dreame_running_control',
            'dreame_control_intent','dreame_admit_manual')
        and prosrc ~ 'dreame_(history_transition|stop_dispatch|running_control|control_intent|admit_manual)_0')
    then raise exception 'Apply 20261224000100_dreame_single_definitions.sql first'; end if;
end;
$$;

drop function
    homehub_private.dreame_admit_manual_040_base(uuid,integer,uuid,uuid,text),
    homehub_private.dreame_control_intent_030(uuid,integer,uuid,uuid,uuid,text,text),
    homehub_private.dreame_control_intent_036_base(uuid,integer,uuid,uuid,uuid,text,text),
    homehub_private.dreame_control_intent_037_base(uuid,integer,uuid,uuid,uuid,text,text),
    homehub_private.dreame_history_transition_018(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text),
    homehub_private.dreame_history_transition_023(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb),
    homehub_private.dreame_history_transition_024(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb),
    homehub_private.dreame_history_transition_025(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb),
    homehub_private.dreame_history_transition_029_base(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb),
    homehub_private.dreame_history_transition_030_base(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb),
    homehub_private.dreame_history_transition_031_base(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb),
    homehub_private.dreame_history_transition_032_base(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb),
    homehub_private.dreame_history_transition_033_base(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb),
    homehub_private.dreame_history_transition_034_base(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb),
    homehub_private.dreame_history_transition_036_base(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb),
    homehub_private.dreame_history_transition_037_base(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb),
    homehub_private.dreame_history_transition_040_base(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb),
    homehub_private.dreame_history_transition_041_base(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb),
    homehub_private.dreame_history_transition_042_base(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb),
    homehub_private.dreame_history_transition_043_base(uuid,integer,uuid,uuid,text,bigint,bigint,integer,jsonb,uuid,uuid,text,text,jsonb),
    homehub_private.dreame_running_control_024(uuid,integer,uuid,uuid,text,text),
    homehub_private.dreame_running_control_030(uuid,integer,uuid,uuid,text,text),
    homehub_private.dreame_stop_dispatch_029(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text),
    homehub_private.dreame_stop_dispatch_030(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text),
    homehub_private.dreame_stop_dispatch_035_base(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text),
    homehub_private.dreame_stop_dispatch_036_base(uuid,integer,uuid,uuid,bigint,bigint,uuid,uuid,text);

commit;
