-- An offer rewritten while it waits to be delivered must still remember every input it took in, so that the same input
-- arriving again offers nothing more, as V2 says. The payload keeps its first input; the others are kept beside it.
ALTER TABLE ${flyway:defaultSchema}.reminder_notice ADD COLUMN IF NOT EXISTS offered_message_ids text[] NOT NULL DEFAULT '{}';

CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.reminder_offer(sender_id text, offered_group_id text, source_message_id text,
  offered_title text, offered_status text, offered_list_name text)
RETURNS boolean
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  event_id uuid := uuidv7();
  offered jsonb := jsonb_build_object('title', btrim(offered_title), 'status', NULLIF(btrim(offered_status), ''),
    'listName', btrim(offered_list_name));
BEGIN
  -- One offer at a time per sender and group, so two inputs of a burst never both find none and offer twice.
  PERFORM pg_advisory_xact_lock(hashtextextended('reminder-offer:' || current_setting('app.application_id', true)
    || ':' || current_setting('app.tenant_id', true) || ':' || sender_id || ':' || offered_group_id, 0));
  IF EXISTS (SELECT 1 FROM ${flyway:defaultSchema}.reminder_notice WHERE body::jsonb ->> 'event' = 'reminder.offered'
    AND (body::jsonb -> 'payload' ->> 'sourceMessageId' = source_message_id
      OR source_message_id = ANY(offered_message_ids)))
  THEN
    RETURN true;
  END IF;
  UPDATE ${flyway:defaultSchema}.reminder_notice
  SET body = jsonb_set(body::jsonb, '{payload}', (body::jsonb -> 'payload') || offered)::text,
    offered_message_ids = array_append(offered_message_ids, source_message_id)
  WHERE delivered_at IS NULL AND body::jsonb ->> 'event' = 'reminder.offered'
    AND body::jsonb -> 'payload' ->> 'senderId' = sender_id
    AND body::jsonb -> 'payload' ->> 'groupId' = offered_group_id;
  IF FOUND THEN
    RETURN true;
  END IF;
  INSERT INTO ${flyway:defaultSchema}.reminder_notice (id, body, next_attempt_at, offered_message_ids)
  VALUES (event_id, jsonb_build_object(
    'id', event_id, 'event', 'reminder.offered',
    'externalTenantId', current_setting('app.tenant_id', true), 'sequence', NULL,
    'createdAt', to_char(pg_catalog.now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'payload', offered || jsonb_build_object('senderId', sender_id, 'groupId', offered_group_id,
      'sourceMessageId', source_message_id))::text, pg_catalog.now(), ARRAY[source_message_id]);
  RETURN true;
END
$$;

REVOKE ALL ON FUNCTION ${flyway:defaultSchema}.reminder_offer(text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.reminder_offer(text, text, text, text, text, text) TO reminders_runtime;
