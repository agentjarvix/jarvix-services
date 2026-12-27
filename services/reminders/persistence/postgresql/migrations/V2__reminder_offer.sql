-- Offers: a pending item offered to the sender of an input of a group, told to the application as a notice, and the
-- sweep's scopes now include the tenants with an undelivered notice that is due, so an offer, or a notice to retry after
-- a failed delivery, is found without any alert being due. Idempotent: the functions are replaced, the grants repeated.

-- Offer a pending item to the sender of an input of a group: a notice to the application, which asks the sender in their
-- own conversation whether to keep it. A burst's inputs arrive one at a time: while the sender's offer for that group is
-- still to be delivered, a later input rewrites it instead of offering again; once delivered it never changes and a
-- later input offers anew; an input already offered offers nothing more. Always true: the application decides whether
-- the sender can be asked.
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
    AND body::jsonb -> 'payload' ->> 'sourceMessageId' = source_message_id)
  THEN
    RETURN true;
  END IF;
  UPDATE ${flyway:defaultSchema}.reminder_notice
  SET body = jsonb_set(body::jsonb, '{payload}', (body::jsonb -> 'payload') || offered)::text
  WHERE delivered_at IS NULL AND body::jsonb ->> 'event' = 'reminder.offered'
    AND body::jsonb -> 'payload' ->> 'senderId' = sender_id
    AND body::jsonb -> 'payload' ->> 'groupId' = offered_group_id;
  IF FOUND THEN
    RETURN true;
  END IF;
  INSERT INTO ${flyway:defaultSchema}.reminder_notice (id, body, next_attempt_at)
  VALUES (event_id, jsonb_build_object(
    'id', event_id, 'event', 'reminder.offered',
    'externalTenantId', current_setting('app.tenant_id', true), 'sequence', NULL,
    'createdAt', to_char(pg_catalog.now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'payload', offered || jsonb_build_object('senderId', sender_id, 'groupId', offered_group_id,
      'sourceMessageId', source_message_id))::text, pg_catalog.now());
  RETURN true;
END
$$;

-- The application and the tenant of every unsent alert and every undelivered notice that is due, for a sweep that starts
-- from nobody. It reads past the isolation of tenants and gives back nothing but their ids.
CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.reminder_scopes_due(sweep_at timestamp with time zone)
RETURNS TABLE (application_id text, tenant_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT reminder_alert.application_id, reminder_alert.tenant_id FROM ${flyway:defaultSchema}.reminder_alert
  WHERE reminder_alert.notified_at IS NULL AND reminder_alert.due_at <= sweep_at
  UNION
  SELECT reminder_notice.application_id, reminder_notice.tenant_id FROM ${flyway:defaultSchema}.reminder_notice
  WHERE reminder_notice.delivered_at IS NULL AND reminder_notice.next_attempt_at <= sweep_at
$$;
REVOKE ALL ON FUNCTION ${flyway:defaultSchema}.reminder_scopes_due(timestamp with time zone) FROM PUBLIC;

REVOKE ALL ON FUNCTION ${flyway:defaultSchema}.reminder_offer(text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.reminder_scopes_due(timestamp with time zone),
  ${flyway:defaultSchema}.reminder_offer(text, text, text, text, text, text)
  TO reminders_runtime;
