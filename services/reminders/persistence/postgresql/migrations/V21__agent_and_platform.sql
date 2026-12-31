-- #211: the model separates platform, tenant and agent. What this service kept as `application_id` is the platform, and
-- what it kept as `tenant_id` is the agent. The values stay: a platform keeps the id it had as an application, and an
-- agent the id it had as a tenant. Each row also takes that id as its customer's, which is what it was until now.
--
-- An agent's id is its own only within its customer, so every table names the three, and every key, foreign key, index,
-- policy and function that told agents apart tells customers apart too. They are found in the catalog and rewritten the
-- same way. Flyway runs this file in one transaction. The way back is in way-back/V21.

-- A function's text in the new names. @C@ and @A@ are the customer's and the agent's columns, @CS@ and @AS@ their
-- settings, so that what a line made is not rewritten again by a later one.
CREATE FUNCTION pg_temp.with_customer(source text) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $rewrite$
DECLARE
  made text := source;
BEGIN
  -- A notice names the customer and the agent apart.
  made := regexp_replace(made, '''externalTenantId'', (\w+\.)tenant_id',
    '''externalTenantId'', \1@C@, ''externalAgentId'', \1@A@', 'g');
  made := replace(made, '''externalTenantId'', current_setting(''app.tenant_id'', true)',
    '''externalTenantId'', current_setting(''@CS@'', true), ''externalAgentId'', current_setting(''@AS@'', true)');
  made := regexp_replace(made, '(\w+\.)tenant_id = (\w+\.)tenant_id', '\1@C@ = \2@C@ AND \1@A@ = \2@A@', 'g');
  made := replace(made, 'tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')',
    '@C@ = nullif(current_setting(''@CS@'', true), '''') AND @A@ = nullif(current_setting(''@AS@'', true), '''')');
  made := replace(made, 'current_setting(''app.tenant_id'', true)',
    'current_setting(''@CS@'', true) || '':'' || current_setting(''@AS@'', true)');
  made := replace(made, 'tenant_id text', '@C@ text, @A@ text');
  made := regexp_replace(made, '(\w+\.)tenant_id', '\1@C@, \1@A@', 'g');
  IF made ~ 'tenant_id' THEN
    RAISE EXCEPTION 'a function names the earlier tenant in a way this migration does not know: %', left(source, 200);
  END IF;
  made := replace(replace(made, 'application_id', 'platform_id'), 'erase_tenant', 'erase_agent');
  made := replace(replace(made, '@CS@', 'app.tenant_id'), '@AS@', 'app.agent_id');
  RETURN replace(replace(made, '@C@', 'tenant_id'), '@A@', 'agent_id');
END
$rewrite$;

DO $s2$
DECLARE
  schema_name constant text := '${flyway:defaultSchema}';
  item record;
  grantee record;
  new_function text;
  uuid_rows bigint;
  uuid_report text := '';
BEGIN
  CREATE TEMP TABLE s2_table ON COMMIT DROP AS
    SELECT DISTINCT c.oid AS id, c.relname AS name
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = schema_name AND c.relkind = 'r' AND a.attname = 'application_id' AND NOT a.attisdropped;

  -- Stop first if any platform value is shaped like a uuid: a platform keeps the id it had as an application, and a
  -- uuid there means a value that was never an application's own id. The message tells how many rows each table holds.
  FOR item IN SELECT * FROM s2_table ORDER BY name LOOP
    EXECUTE format('SELECT count(*) FROM %I.%I WHERE application_id ~ %L', schema_name, item.name,
      '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') INTO uuid_rows;
    IF uuid_rows > 0 THEN
      uuid_report := uuid_report || item.name || '=' || uuid_rows || ' ';
    END IF;
  END LOOP;
  IF uuid_report <> '' THEN
    RAISE EXCEPTION 'platform values shaped like a uuid, rows per table: %', trim(uuid_report);
  END IF;

  -- The functions that name the earlier words: keep each definition and its grants, drop it, create it again below.
  CREATE TEMP TABLE s2_function ON COMMIT DROP AS
    SELECT p.oid AS id, p.proname AS name, pg_get_function_identity_arguments(p.oid) AS arguments,
      pg_get_functiondef(p.oid) AS definition
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = schema_name AND p.prokind = 'f' AND pg_get_functiondef(p.oid) ~ 'application_id|tenant';
  CREATE TEMP TABLE s2_grant ON COMMIT DROP AS
    SELECT f.id, a.grantee FROM s2_function f JOIN pg_proc p ON p.oid = f.id,
      LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
    WHERE a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner;
  FOR item IN SELECT * FROM s2_function LOOP
    EXECUTE format('DROP FUNCTION %I.%I(%s)', schema_name, item.name, item.arguments);
  END LOOP;

  -- The columns. owner_access stays while they change: without a policy that lets the owner see the rows, forced
  -- row-level security would hide them from the update and from the check of the foreign keys.
  FOR item IN SELECT * FROM s2_table ORDER BY name LOOP
    EXECUTE format('DROP POLICY tenant_isolation ON %I.%I', schema_name, item.name);
    EXECUTE format('ALTER TABLE %I.%I RENAME COLUMN application_id TO platform_id', schema_name, item.name);
    EXECUTE format('ALTER TABLE %I.%I RENAME COLUMN tenant_id TO agent_id', schema_name, item.name);
    EXECUTE format('ALTER TABLE %I.%I RENAME CONSTRAINT %I TO %I', schema_name, item.name,
      item.name || '_application_id_check', item.name || '_platform_id_check');
    EXECUTE format('ALTER TABLE %I.%I RENAME CONSTRAINT %I TO %I', schema_name, item.name,
      item.name || '_tenant_id_check', item.name || '_agent_id_check');
    EXECUTE format('ALTER TABLE %I.%I ADD COLUMN tenant_id text', schema_name, item.name);
    EXECUTE format('UPDATE %I.%I SET tenant_id = agent_id', schema_name, item.name);
    EXECUTE format('ALTER TABLE %I.%I ALTER COLUMN tenant_id SET NOT NULL,
        ALTER COLUMN platform_id SET DEFAULT nullif(current_setting(%L, true), %L),
        ALTER COLUMN tenant_id SET DEFAULT nullif(current_setting(%L, true), %L),
        ALTER COLUMN agent_id SET DEFAULT nullif(current_setting(%L, true), %L),
        ADD CONSTRAINT %I CHECK (length(tenant_id) BETWEEN 1 AND 200)',
      schema_name, item.name, 'app.platform_id', '', 'app.tenant_id', '', 'app.agent_id', '',
      item.name || '_tenant_id_check');
  END LOOP;

  -- The keys and the indexes that told agents apart by their id alone, foreign keys first out and last in.
  CREATE TEMP TABLE s2_key ON COMMIT DROP AS
    SELECT t.name AS table_name, k.conname AS name, k.contype AS kind,
      replace(pg_get_constraintdef(k.oid), 'agent_id', 'tenant_id, agent_id') AS definition
    FROM pg_constraint k JOIN s2_table t ON t.id = k.conrelid
    WHERE k.contype IN ('p', 'u', 'f') AND pg_get_constraintdef(k.oid) ~ 'agent_id';
  CREATE TEMP TABLE s2_index ON COMMIT DROP AS
    SELECT c.relname AS name, replace(pg_get_indexdef(i.indexrelid), 'agent_id', 'tenant_id, agent_id') AS definition
    FROM pg_index i JOIN s2_table t ON t.id = i.indrelid JOIN pg_class c ON c.oid = i.indexrelid
    WHERE pg_get_indexdef(i.indexrelid) ~ 'agent_id'
      AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = i.indexrelid AND k.contype IN ('p', 'u'));
  FOR item IN SELECT * FROM s2_key ORDER BY kind = 'f' DESC, name LOOP
    EXECUTE format('ALTER TABLE %I.%I DROP CONSTRAINT %I', schema_name, item.table_name, item.name);
  END LOOP;
  FOR item IN SELECT * FROM s2_index LOOP
    EXECUTE format('DROP INDEX %I.%I', schema_name, item.name);
    EXECUTE item.definition;
  END LOOP;
  FOR item IN SELECT * FROM s2_key ORDER BY kind = 'f', name LOOP
    EXECUTE format('ALTER TABLE %I.%I ADD CONSTRAINT %I %s', schema_name, item.table_name, item.name, item.definition);
  END LOOP;

  FOR item IN SELECT * FROM s2_table ORDER BY name LOOP
    EXECUTE format('CREATE POLICY agent_isolation ON %I.%I
        USING (platform_id = nullif(current_setting(%L, true), %L) AND tenant_id = nullif(current_setting(%L, true), %L)
          AND agent_id = nullif(current_setting(%L, true), %L))',
      schema_name, item.name, 'app.platform_id', '', 'app.tenant_id', '', 'app.agent_id', '');
  END LOOP;

  -- The functions, with the grants they had.
  FOR item IN SELECT * FROM s2_function LOOP
    EXECUTE pg_temp.with_customer(item.definition);
    new_function := format('%I.%I(%s)', schema_name, replace(item.name, 'erase_tenant', 'erase_agent'), item.arguments);
    IF NOT EXISTS (SELECT 1 FROM s2_grant g WHERE g.id = item.id AND g.grantee = 0) THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', new_function);
    END IF;
    FOR grantee IN SELECT g.grantee AS id FROM s2_grant g WHERE g.id = item.id AND g.grantee <> 0 LOOP
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', new_function, pg_get_userbyid(grantee.id));
    END LOOP;
  END LOOP;
END
$s2$;

DROP FUNCTION pg_temp.with_customer(text);
