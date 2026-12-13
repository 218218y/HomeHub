begin;

create or replace function public.homehub_dreame_history_run_v2(
    p_home uuid,p_protocol integer,p_device uuid,p_run uuid,p_op text,p_epoch bigint,p_version bigint,
    p_total integer,p_checkpoint jsonb,p_executor uuid,p_permit uuid,p_event text,
    p_generation text,p_recovery jsonb
) returns jsonb language plpgsql set search_path = '' as $$
begin
    return homehub_private.dreame_history_run_v2(p_home,p_protocol,p_device,p_run,p_op,p_epoch,p_version,
        p_total,p_checkpoint,p_executor,p_permit,p_event,p_generation,p_recovery);
exception when serialization_failure then
    -- Waiting for a previous cleanup permit to expire is normal polling.
    -- Returning no permit avoids a PostgREST transaction retry for this case.
    if p_op='cleanup' and sqlerrm in ('Dreame cleanup already has a live permit','Dreame cleanup is not yet authorized') then
        return null;
    end if;
    raise;
end;
$$;

commit;
