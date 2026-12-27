-- A personal Case weighs the history of every Group the requester belongs to, as Jarvix does, so the anonymous balance
-- must leave out the Cases of all those Groups, not of one. The function takes the list of Groups of the audience.
DROP FUNCTION IF EXISTS ${flyway:defaultSchema}.provider_anonymous_history(text, text);

CREATE OR REPLACE FUNCTION ${flyway:defaultSchema}.provider_anonymous_history(requested_person_id text, requested_group_ids text[])
RETURNS TABLE (provider_id uuid, resolved bigint, failed bigint, closed boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT history.provider_id,
      count(*) FILTER (WHERE history.result = 'RESOLVED' AND NOT history.own),
      count(*) FILTER (WHERE history.result = 'FAILED' AND NOT history.own),
      COALESCE(bool_or(history.contact_outcome IN ('CLOSED', 'WRONG_NUMBER')), false)
    FROM (SELECT item.provider_id, item.result, item.contact_outcome,
        COALESCE(item.application_id = nullif(current_setting('app.application_id', true), '')
          AND item.tenant_id = nullif(current_setting('app.tenant_id', true), '')
          AND (item.person_id = requested_person_id OR item.group_id = ANY(requested_group_ids)), false) AS own
      FROM ${flyway:defaultSchema}.provider_history item) history
    WHERE current_setting('app.application_id', true) <> '' AND current_setting('app.tenant_id', true) <> ''
    GROUP BY history.provider_id
    HAVING count(*) FILTER (WHERE history.result IN ('RESOLVED', 'FAILED') AND NOT history.own) > 0
      OR bool_or(history.contact_outcome IN ('CLOSED', 'WRONG_NUMBER'));
$$;

REVOKE ALL ON FUNCTION ${flyway:defaultSchema}.provider_anonymous_history(text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.provider_anonymous_history(text, text[]) TO providers_runtime;
