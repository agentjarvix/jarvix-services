-- V13 and V14: takes away what V14 added (the agents of a source) and gives the tables, their keys, policies and
-- functions the names they had, and removes both versions from Flyway's history, so that Flyway makes them again when
-- the newer version comes back.
-- IT CHANGES THE PRODUCTION DATABASE: it needs approval on the day it is used. The service is stopped first, both
-- `serve` and `check`.
BEGIN;
-- A definition in the earlier names: what V13 wrote, the other way.
CREATE FUNCTION pg_temp.earlier_names(source text) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $rewrite$
BEGIN
  RETURN replace(replace(source, 'app.platform_id', 'app.application_id'), 'platform_id', 'application_id');
END
$rewrite$;

DO $back$
DECLARE
  schema_name constant text := 'services_knowledge';
  item record;
  grantee record;
  new_function text;
  limited bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_stat_activity AS session JOIN pg_roles AS login ON login.oid = session.usesysid
      WHERE session.datname = current_database() AND NOT login.rolsuper
        AND pg_has_role(login.oid, 'knowledge_runtime', 'MEMBER')) THEN
    RAISE EXCEPTION 'The Knowledge Base is still connected: stop it first';
  END IF;
  IF EXISTS (SELECT 1 FROM services_knowledge.flyway_schema_history AS later
      JOIN services_knowledge.flyway_schema_history AS made
        ON made.version = '13' AND later.installed_rank > made.installed_rank
      WHERE later.version IS NOT NULL AND later.version NOT IN ('13', '14')) THEN
    RAISE EXCEPTION 'A migration came after V14: go back from that one first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
      WHERE table_schema = schema_name AND column_name = 'platform_id') THEN
    RETURN;
  END IF;
  -- Without the column every source answers for every agent: a source limited to some agents would show to the others.
  IF EXISTS (SELECT 1 FROM information_schema.columns
      WHERE table_schema = schema_name AND table_name = 'source' AND column_name = 'agent_ids') THEN
    SELECT count(*) INTO limited FROM services_knowledge.source WHERE agent_ids IS NOT NULL;
    IF limited > 0 THEN
      RAISE EXCEPTION '% sources are limited to some agents: lift the limit of each one first', limited;
    END IF;
    ALTER TABLE services_knowledge.source DROP COLUMN agent_ids;
  END IF;

  CREATE TEMP TABLE back_table ON COMMIT DROP AS
    SELECT c.oid AS id, c.relname AS name
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = schema_name AND c.relkind = 'r' AND a.attname = 'platform_id' AND NOT a.attisdropped;
  CREATE TEMP TABLE back_function ON COMMIT DROP AS
    SELECT p.oid AS id, p.proname AS name, pg_get_function_identity_arguments(p.oid) AS arguments,
      pg_get_functiondef(p.oid) AS definition
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = schema_name AND p.prokind = 'f' AND pg_get_functiondef(p.oid) ~ 'platform_id';
  CREATE TEMP TABLE back_grant ON COMMIT DROP AS
    SELECT f.id, a.grantee FROM back_function f JOIN pg_proc p ON p.oid = f.id,
      LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
    WHERE a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner;
  CREATE TEMP TABLE back_key ON COMMIT DROP AS
    SELECT t.name AS table_name, k.conname AS name, k.contype AS kind,
      pg_temp.earlier_names(pg_get_constraintdef(k.oid)) AS definition
    FROM pg_constraint k JOIN back_table t ON t.id = k.conrelid
    WHERE k.contype IN ('p', 'u', 'f') AND pg_get_constraintdef(k.oid) ~ 'platform_id';
  CREATE TEMP TABLE back_index ON COMMIT DROP AS
    SELECT c.relname AS name, pg_temp.earlier_names(pg_get_indexdef(i.indexrelid)) AS definition
    FROM pg_index i JOIN back_table t ON t.id = i.indrelid JOIN pg_class c ON c.oid = i.indexrelid
    WHERE pg_get_indexdef(i.indexrelid) ~ 'platform_id'
      AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid AND k.contype IN ('p', 'u'));
  CREATE TEMP TABLE back_policy ON COMMIT DROP AS
    SELECT p.tablename, p.policyname, p.permissive, p.roles, p.cmd, p.qual, p.with_check
    FROM pg_policies p JOIN back_table t ON t.name = p.tablename
    WHERE p.schemaname = schema_name AND (p.qual ~ 'platform_id' OR p.with_check ~ 'platform_id');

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
    EXECUTE format('ALTER TABLE %I.%I RENAME COLUMN platform_id TO application_id', schema_name, item.name);
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = item.id AND conname = item.name || '_platform_id_check') THEN
      EXECUTE format('ALTER TABLE %I.%I RENAME CONSTRAINT %I TO %I', schema_name, item.name,
        item.name || '_platform_id_check', item.name || '_application_id_check');
    END IF;
    EXECUTE format('ALTER TABLE %I.%I ALTER COLUMN application_id SET DEFAULT nullif(current_setting(%L, true), %L)',
      schema_name, item.name, 'app.application_id', '');
  END LOOP;
  FOR item IN SELECT * FROM back_index LOOP
    EXECUTE item.definition;
  END LOOP;
  FOR item IN SELECT * FROM back_key ORDER BY kind = 'f', name LOOP
    EXECUTE format('ALTER TABLE %I.%I ADD CONSTRAINT %I %s', schema_name, item.table_name,
      pg_temp.earlier_names(item.name), item.definition);
  END LOOP;
  FOR item IN SELECT * FROM back_policy LOOP
    EXECUTE format('CREATE POLICY %I ON %I.%I AS %s FOR %s TO %s%s%s',
      pg_temp.earlier_names(item.policyname), schema_name, item.tablename, item.permissive, item.cmd,
      (SELECT string_agg(CASE WHEN r = 'public' THEN 'PUBLIC' ELSE quote_ident(r) END, ', ') FROM unnest(item.roles) r),
      CASE WHEN item.qual IS NULL THEN '' ELSE ' USING (' || pg_temp.earlier_names(item.qual) || ')' END,
      CASE WHEN item.with_check IS NULL THEN '' ELSE ' WITH CHECK (' || pg_temp.earlier_names(item.with_check) || ')' END);
  END LOOP;
  FOR item IN SELECT * FROM back_function LOOP
    EXECUTE pg_temp.earlier_names(item.definition);
    new_function := format('%I.%I(%s)', schema_name, item.name, item.arguments);
    IF NOT EXISTS (SELECT 1 FROM back_grant g WHERE g.id = item.id AND g.grantee = 0) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', new_function);
    END IF;
    FOR grantee IN SELECT g.grantee AS id FROM back_grant g WHERE g.id = item.id AND g.grantee <> 0 LOOP
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', new_function, pg_get_userbyid(grantee.id));
    END LOOP;
  END LOOP;
END
$back$;

DROP FUNCTION pg_temp.earlier_names(text);
DELETE FROM services_knowledge.flyway_schema_history WHERE version IN ('13', '14');
COMMIT;
