-- V15: gives the tables, their keys, policies and functions the names they had, without the customer apart from the
-- agent, and removes the version from Flyway's history, so that Flyway makes it again when the newer version comes back.
-- IT CHANGES THE PRODUCTION DATABASE: it needs approval on the day it is used. The service is stopped first.
BEGIN;
-- A definition in the earlier names: what the migration wrote, the other way. The customer goes first; if its trace is
-- left in a form this script does not know, it stops.
CREATE FUNCTION pg_temp.without_customer(source text) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $rewrite$
DECLARE
  made text := source;
BEGIN
  made := replace(made, 'platform_id, tenant_id, agent_id', 'platform_id, agent_id');
  made := replace(made, ' AND (tenant_id = NULLIF(current_setting(''app.tenant_id''::text, true), ''''::text))', '');
  made := replace(made, 'tenant_id = nullif(current_setting(''app.tenant_id'', true), '''') AND ', '');
  IF made ~ 'tenant_id' THEN
    RAISE EXCEPTION 'a definition names the customer in a way this script does not know: %', left(source, 200);
  END IF;
  made := replace(made, 'app.platform_id', 'app.application_id');
  made := replace(made, 'app.agent_id', 'app.tenant_id');
  made := replace(made, 'platform_id', 'application_id');
  made := replace(made, 'agent_id', 'tenant_id');
  made := replace(made, 'agent_isolation', 'tenant_isolation');
  made := replace(made, 'erase_agent', 'erase_tenant');
  RETURN replace(made, '_agent', '_tenant');
END
$rewrite$;

DO $back$
DECLARE
  schema_name constant text := 'services_providers';
  item record;
  grantee record;
  new_function text;
  shared bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_stat_activity AS session JOIN pg_roles AS login ON login.oid = session.usesysid
      WHERE session.datname = current_database() AND NOT login.rolsuper
        AND pg_has_role(login.oid, 'providers_runtime', 'MEMBER')) THEN
    RAISE EXCEPTION 'Providers is still connected: stop it first';
  END IF;
  -- Flyway does not run the version again below a migration that came after it.
  IF EXISTS (SELECT 1 FROM services_providers.flyway_schema_history AS later
      JOIN services_providers.flyway_schema_history AS made
        ON made.version = '15' AND later.installed_rank > made.installed_rank WHERE later.version IS NOT NULL) THEN
    RAISE EXCEPTION 'A migration came after V15: go back from that one first';
  END IF;

  CREATE TEMP TABLE back_table ON COMMIT DROP AS
    SELECT c.oid AS id, c.relname AS name
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = schema_name AND c.relkind = 'r' AND a.attname = 'agent_id' AND NOT a.attisdropped;
  IF NOT EXISTS (SELECT 1 FROM back_table) THEN
    RETURN;
  END IF;

  -- The earlier version tells agents apart by their id alone, so two customers with the same one would become one.
  CREATE TEMP TABLE back_agent (platform_id text, agent_id text, tenant_id text) ON COMMIT DROP;
  FOR item IN SELECT * FROM back_table LOOP
    EXECUTE format('INSERT INTO back_agent SELECT DISTINCT platform_id, agent_id, tenant_id FROM %I.%I',
      schema_name, item.name);
  END LOOP;
  SELECT count(*) INTO shared FROM (
    SELECT 1 FROM back_agent GROUP BY platform_id, agent_id HAVING count(DISTINCT tenant_id) > 1) AS agent;
  IF shared > 0 THEN
    RAISE EXCEPTION '% agent ids are of two customers: the earlier version would mix what they keep', shared;
  END IF;

  CREATE TEMP TABLE back_function ON COMMIT DROP AS
    SELECT p.oid AS id, p.proname AS name, pg_get_function_identity_arguments(p.oid) AS arguments,
      pg_get_functiondef(p.oid) AS definition
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = schema_name AND p.prokind = 'f' AND pg_get_functiondef(p.oid) ~ 'platform_id|agent_id';
  CREATE TEMP TABLE back_grant ON COMMIT DROP AS
    SELECT f.id, a.grantee FROM back_function f JOIN pg_proc p ON p.oid = f.id,
      LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
    WHERE a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner;
  CREATE TEMP TABLE back_key ON COMMIT DROP AS
    SELECT t.name AS table_name, k.conname AS name, k.contype AS kind,
      pg_temp.without_customer(pg_get_constraintdef(k.oid)) AS definition
    FROM pg_constraint k JOIN back_table t ON t.id = k.conrelid
    WHERE k.contype IN ('p', 'u', 'f') AND pg_get_constraintdef(k.oid) ~ 'agent_id';
  CREATE TEMP TABLE back_index ON COMMIT DROP AS
    SELECT c.relname AS name, pg_temp.without_customer(pg_get_indexdef(i.indexrelid)) AS definition
    FROM pg_index i JOIN back_table t ON t.id = i.indrelid JOIN pg_class c ON c.oid = i.indexrelid
    WHERE pg_get_indexdef(i.indexrelid) ~ 'agent_id'
      AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid AND k.contype IN ('p', 'u'));
  CREATE TEMP TABLE back_policy ON COMMIT DROP AS
    SELECT p.tablename, p.policyname, p.permissive, p.roles, p.cmd, p.qual, p.with_check
    FROM pg_policies p JOIN back_table t ON t.name = p.tablename
    WHERE p.schemaname = schema_name AND (p.qual ~ 'agent_id' OR p.with_check ~ 'agent_id');

  FOR item IN SELECT * FROM back_function LOOP
    EXECUTE format('DROP FUNCTION %I.%I(%s)', schema_name, item.name, item.arguments);
  END LOOP;
  FOR item IN SELECT * FROM back_policy LOOP
    EXECUTE format('DROP POLICY %I ON %I.%I', item.policyname, schema_name, item.tablename);
  END LOOP;
  FOR item IN SELECT * FROM back_key ORDER BY kind = 'f' DESC, name LOOP
    EXECUTE format('ALTER TABLE %I.%I DROP CONSTRAINT %I', schema_name, item.table_name, item.name);
  END LOOP;
  FOR item IN SELECT * FROM back_index LOOP
    EXECUTE format('DROP INDEX %I.%I', schema_name, item.name);
  END LOOP;
  FOR item IN SELECT * FROM back_table LOOP
    -- The customer goes, with its own check; then the agent takes the name the tenant had.
    EXECUTE format('ALTER TABLE %I.%I DROP COLUMN tenant_id', schema_name, item.name);
    EXECUTE format('ALTER TABLE %I.%I RENAME COLUMN platform_id TO application_id', schema_name, item.name);
    EXECUTE format('ALTER TABLE %I.%I RENAME COLUMN agent_id TO tenant_id', schema_name, item.name);
    EXECUTE format('ALTER TABLE %I.%I RENAME CONSTRAINT %I TO %I', schema_name, item.name,
      item.name || '_platform_id_check', item.name || '_application_id_check');
    EXECUTE format('ALTER TABLE %I.%I RENAME CONSTRAINT %I TO %I', schema_name, item.name,
      item.name || '_agent_id_check', item.name || '_tenant_id_check');
    EXECUTE format('ALTER TABLE %I.%I ALTER COLUMN application_id SET DEFAULT nullif(current_setting(%L, true), %L),
        ALTER COLUMN tenant_id SET DEFAULT nullif(current_setting(%L, true), %L)',
      schema_name, item.name, 'app.application_id', '', 'app.tenant_id', '');
  END LOOP;
  FOR item IN SELECT * FROM back_index LOOP
    EXECUTE item.definition;
  END LOOP;
  FOR item IN SELECT * FROM back_key ORDER BY kind = 'f', name LOOP
    EXECUTE format('ALTER TABLE %I.%I ADD CONSTRAINT %I %s', schema_name, item.table_name,
      pg_temp.without_customer(item.name), item.definition);
  END LOOP;
  FOR item IN SELECT * FROM back_policy LOOP
    EXECUTE format('CREATE POLICY %I ON %I.%I AS %s FOR %s TO %s%s%s',
      pg_temp.without_customer(item.policyname), schema_name, item.tablename, item.permissive, item.cmd,
      (SELECT string_agg(CASE WHEN r = 'public' THEN 'PUBLIC' ELSE quote_ident(r) END, ', ') FROM unnest(item.roles) r),
      CASE WHEN item.qual IS NULL THEN '' ELSE ' USING (' || pg_temp.without_customer(item.qual) || ')' END,
      CASE WHEN item.with_check IS NULL THEN '' ELSE ' WITH CHECK (' || pg_temp.without_customer(item.with_check) || ')' END);
  END LOOP;
  FOR item IN SELECT * FROM back_function LOOP
    EXECUTE pg_temp.without_customer(item.definition);
    new_function := format('%I.%I(%s)', schema_name, replace(item.name, 'erase_agent', 'erase_tenant'), item.arguments);
    IF NOT EXISTS (SELECT 1 FROM back_grant g WHERE g.id = item.id AND g.grantee = 0) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', new_function);
    END IF;
    FOR grantee IN SELECT g.grantee AS id FROM back_grant g WHERE g.id = item.id AND g.grantee <> 0 LOOP
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', new_function, pg_get_userbyid(grantee.id));
    END LOOP;
  END LOOP;
END
$back$;

DROP FUNCTION pg_temp.without_customer(text);
DELETE FROM services_providers.flyway_schema_history WHERE version = '15';
COMMIT;
