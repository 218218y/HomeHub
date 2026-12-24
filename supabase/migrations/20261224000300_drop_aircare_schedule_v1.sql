-- Removes the AirCare schedule functions of computers from before 21.12.2026, which knew power only.
-- Every current computer calls the _v2 functions. Apply it after all computers are updated and the
-- project's request log shows no call to the old names. It changes no data, and it has a rollback.
begin;

drop function
    public.homehub_aircare_schedule_read(uuid,integer),
    public.homehub_aircare_schedule_mutate(uuid,integer,uuid,jsonb,integer,uuid,uuid),
    public.homehub_aircare_schedule_claim(uuid,integer,uuid,integer,text,text),
    homehub_private.aircare_claim_at(uuid,uuid,uuid,integer,text,text,timestamptz);

commit;
