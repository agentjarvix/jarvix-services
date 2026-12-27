-- Erase a group that was deleted: the lists it owns go with their Reminders, their alerts and the notices not yet
-- delivered of those Reminders, and the members the application told of it. It returns how many lists went. Calling it
-- again changes nothing.
CREATE OR REPLACE FUNCTION public.reminder_erase_group(erased_group_id text)
RETURNS integer
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  lists integer;
BEGIN
  DELETE FROM public.reminder_notice
  WHERE delivered_at IS NULL AND body::jsonb -> 'payload' ->> 'reminderId' IN (
    SELECT reminder.id::text FROM public.reminder
    JOIN public.reminder_list list ON list.id = reminder.list_id
    WHERE list.owner_kind = 'GROUP' AND list.owner_id = erased_group_id);
  DELETE FROM public.reminder_group_member WHERE group_id = erased_group_id;
  DELETE FROM public.reminder_list WHERE owner_kind = 'GROUP' AND owner_id = erased_group_id;
  GET DIAGNOSTICS lists = ROW_COUNT;
  RETURN lists;
END
$$;
GRANT EXECUTE ON FUNCTION public.reminder_erase_group(text) TO reminders_runtime;
