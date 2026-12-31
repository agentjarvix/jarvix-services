-- #211: the model separates platform, tenant and agent. What this service keyed by `tenant_id` is the agent, and what it keyed by `application_id` is the platform.
-- Only names change. The values stay: a platform keeps the id it had as an application, and an agent the id it had as a
-- tenant. Flyway runs this file in one transaction, so a failure leaves the names of the earlier version as they were.
--
-- Everything that names the old words is found in the catalog and rewritten the same way: the columns and their
-- defaults, the constraints, the row-level-security policies, and the functions (dropped and created again with the same
-- grants). Nothing of the earlier versions is edited. The way back is the same rewrite the other way, with the image
-- that reads the old names.

CREATE FUNCTION pg_temp.s2_rewrite(source text) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $rewrite$
DECLARE
  rewritten text := source;
  pairs constant text[][] := ARRAY[
    ['app.application_id', 'app.platform_id'],
    ['app.tenant_id', 'app.agent_id'],
    ['application_id', 'platform_id'],
    ['tenant_id', 'agent_id'],
    ['tenant_isolation', 'agent_isolation'],
    ['erase_tenant', 'erase_agent'],
    ['_tenant', '_agent']
  ];
BEGIN
  FOR index IN 1 .. array_length(pairs, 1) LOOP
    rewritten := replace(rewritten, pairs[index][1], pairs[index][2]);
  END LOOP;
  RETURN rewritten;
END
$rewrite$;

DO $s2$
DECLARE
  schema_name constant text := '${flyway:defaultSchema}';
  item record;
  grantee record;
  new_name text;
  new_arguments text;
  new_definition text;
  platform_column record;
  uuid_rows bigint;
  uuid_report text := '';
BEGIN
  -- Stop first if any platform value is shaped like a uuid: a platform keeps the id it had as an application, and a
  -- uuid there means a value that was never an application's own id. Nothing has changed yet, so the stop leaves
  -- every name as it was. The message tells how many rows each table holds.
  FOR platform_column IN
    SELECT c.relname AS table_name FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = schema_name AND c.relkind = 'r' AND a.attname = 'application_id' AND NOT a.attisdropped
  LOOP
    EXECUTE format('SELECT count(*) FROM %I.%I WHERE application_id ~ %L', schema_name, platform_column.table_name,
      '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') INTO uuid_rows;
    IF uuid_rows > 0 THEN
      uuid_report := uuid_report || platform_column.table_name || '=' || uuid_rows || ' ';
    END IF;
  END LOOP;
  IF uuid_report <> '' THEN
    RAISE EXCEPTION 'platform values shaped like a uuid, rows per table: %', trim(uuid_report);
  END IF;

  -- The policies name the columns and the settings: drop them all, and create them again below.
  CREATE TEMP TABLE s2_policy ON COMMIT DROP AS
    SELECT tablename, policyname, permissive, roles, cmd, qual, with_check
    FROM pg_policies WHERE schemaname = schema_name;
  FOR item IN SELECT * FROM s2_policy LOOP
    EXECUTE format('DROP POLICY %I ON %I.%I', item.policyname, schema_name, item.tablename);
  END LOOP;

  -- The functions that name the old words: keep each definition and each grant, drop it, create it again below.
  CREATE TEMP TABLE s2_function ON COMMIT DROP AS
    SELECT p.oid AS id, p.proname AS name, pg_get_function_identity_arguments(p.oid) AS arguments,
      pg_get_functiondef(p.oid) AS definition, p.proacl IS NOT NULL AS has_acl
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = schema_name AND p.prokind = 'f'
      AND (pg_get_functiondef(p.oid) ~ 'application_id|tenant_id|tenant' OR p.proname ~ 'tenant');
  CREATE TEMP TABLE s2_grant ON COMMIT DROP AS
    SELECT f.id, CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE (SELECT rolname FROM pg_roles WHERE oid = a.grantee) END AS role
    FROM s2_function f JOIN pg_proc p ON p.oid = f.id, LATERAL aclexplode(p.proacl) a
    WHERE a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner;
  FOR item IN SELECT * FROM s2_function LOOP
    EXECUTE format('DROP FUNCTION %I.%I(%s)', schema_name, item.name, item.arguments);
  END LOOP;

  -- The columns, their defaults and the names of their constraints.
  FOR item IN
    SELECT c.relname AS table_name, a.attname AS column_name, pg_get_expr(d.adbin, d.adrelid) AS default_expression
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE n.nspname = schema_name AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
      AND a.attname IN ('application_id', 'tenant_id')
  LOOP
    new_name := pg_temp.s2_rewrite(item.column_name);
    EXECUTE format('ALTER TABLE %I.%I RENAME COLUMN %I TO %I', schema_name, item.table_name, item.column_name, new_name);
    IF item.default_expression IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %I.%I ALTER COLUMN %I SET DEFAULT %s', schema_name, item.table_name, new_name,
        pg_temp.s2_rewrite(item.default_expression));
    END IF;
  END LOOP;
  FOR item IN
    SELECT c.relname AS table_name, k.conname AS constraint_name
    FROM pg_constraint k
    JOIN pg_class c ON c.oid = k.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = schema_name AND pg_temp.s2_rewrite(k.conname) <> k.conname
  LOOP
    EXECUTE format('ALTER TABLE %I.%I RENAME CONSTRAINT %I TO %I', schema_name, item.table_name, item.constraint_name,
      pg_temp.s2_rewrite(item.constraint_name));
  END LOOP;

  FOR item IN
    SELECT indexname FROM pg_indexes WHERE schemaname = schema_name AND pg_temp.s2_rewrite(indexname) <> indexname
  LOOP
    EXECUTE format('ALTER INDEX %I.%I RENAME TO %I', schema_name, item.indexname, pg_temp.s2_rewrite(item.indexname));
  END LOOP;


  -- The policies, as they were, with the new names.
  FOR item IN SELECT * FROM s2_policy LOOP
    EXECUTE format('CREATE POLICY %I ON %I.%I AS %s FOR %s TO %s%s%s',
      pg_temp.s2_rewrite(item.policyname), schema_name, item.tablename, item.permissive, item.cmd,
      (SELECT string_agg(CASE WHEN r = 'public' THEN 'PUBLIC' ELSE quote_ident(r) END, ', ') FROM unnest(item.roles) r),
      CASE WHEN item.qual IS NULL THEN '' ELSE ' USING (' || pg_temp.s2_rewrite(item.qual) || ')' END,
      CASE WHEN item.with_check IS NULL THEN '' ELSE ' WITH CHECK (' || pg_temp.s2_rewrite(item.with_check) || ')' END);
  END LOOP;

  -- The functions, as they were, with the new names and the grants they had.
  FOR item IN SELECT * FROM s2_function LOOP
    new_definition := item.definition;

    new_definition := pg_temp.s2_rewrite(new_definition);

    EXECUTE new_definition;
    new_name := pg_temp.s2_rewrite(item.name);
    new_arguments := pg_temp.s2_rewrite(item.arguments);
    IF item.has_acl AND NOT EXISTS (SELECT 1 FROM s2_grant WHERE id = item.id AND role = 'PUBLIC') THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %I.%I(%s) FROM PUBLIC', schema_name, new_name, new_arguments);
    END IF;
    FOR grantee IN SELECT role FROM s2_grant WHERE id = item.id AND role <> 'PUBLIC' LOOP
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.%I(%s) TO %I', schema_name, new_name, new_arguments, grantee.role);
    END LOOP;
  END LOOP;
END
$s2$;

-- #211: a row of an agent's data belongs to the platform, the customer (tenant) and the agent: an agent's id is unique
-- only within its customer. Until now the rows named the platform and the agent; the customer is added here, and each
-- row takes the one its agent had: after the model's migration in the Runtime an existing customer's id is its agent's.
-- Every key, index and policy that named the platform and the agent names the customer between them, so two customers
-- of one platform whose agents share an id never see each other's rows, and erasing one agent leaves the other's.
DO $s2_customer$
DECLARE
  schema_name constant text := '${flyway:defaultSchema}';
  item record;
  tenant_default constant text := 'nullif(current_setting(''app.tenant_id'', true), '''')';
BEGIN
  -- The tables that carry the agent. The backfill below writes to rows that row-level security would hide from their
  -- owner when it is forced, so the force is lifted first and given back at the end, on the same tables.
  CREATE TEMP TABLE s2_agent_table ON COMMIT DROP AS
    SELECT c.oid AS id, c.relname AS name, c.relforcerowsecurity AS forced
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = schema_name AND c.relkind = 'r' AND EXISTS (
      SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'agent_id' AND NOT a.attisdropped);
  FOR item IN SELECT * FROM s2_agent_table WHERE forced LOOP
    EXECUTE format('ALTER TABLE %I.%I NO FORCE ROW LEVEL SECURITY', schema_name, item.name);
  END LOOP;

  -- The keys and indexes that name the platform and the agent, and the policies: kept, dropped, created again below.
  CREATE TEMP TABLE s2_key ON COMMIT DROP AS
    SELECT k.conname AS name, c.relname AS table_name, k.contype AS kind, pg_get_constraintdef(k.oid) AS definition
    FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN s2_agent_table t ON t.id = c.oid
    WHERE k.contype IN ('p', 'u', 'f') AND pg_get_constraintdef(k.oid) ~ 'platform_id, agent_id';
  CREATE TEMP TABLE s2_index ON COMMIT DROP AS
    SELECT i.indexname AS name, i.indexdef AS definition
    FROM pg_indexes i JOIN s2_agent_table t ON t.name = i.tablename
    WHERE i.schemaname = schema_name AND i.indexdef ~ 'platform_id, agent_id'
      AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conname = i.indexname);
  CREATE TEMP TABLE s2_policy_customer ON COMMIT DROP AS
    SELECT p.tablename, p.policyname, p.permissive, p.roles, p.cmd, p.qual, p.with_check
    FROM pg_policies p JOIN s2_agent_table t ON t.name = p.tablename
    WHERE p.schemaname = schema_name AND (p.qual ~ 'app.agent_id' OR p.with_check ~ 'app.agent_id');

  FOR item IN SELECT * FROM s2_policy_customer LOOP
    EXECUTE format('DROP POLICY %I ON %I.%I', item.policyname, schema_name, item.tablename);
  END LOOP;
  FOR item IN SELECT * FROM s2_key WHERE kind = 'f' LOOP
    EXECUTE format('ALTER TABLE %I.%I DROP CONSTRAINT %I', schema_name, item.table_name, item.name);
  END LOOP;
  FOR item IN SELECT * FROM s2_key WHERE kind IN ('p', 'u') LOOP
    EXECUTE format('ALTER TABLE %I.%I DROP CONSTRAINT %I', schema_name, item.table_name, item.name);
  END LOOP;
  FOR item IN SELECT * FROM s2_index LOOP
    EXECUTE format('DROP INDEX %I.%I', schema_name, item.name);
  END LOOP;

  -- The customer: each row takes its agent's id.
  FOR item IN SELECT * FROM s2_agent_table LOOP
    EXECUTE format('ALTER TABLE %I.%I ADD COLUMN tenant_id text', schema_name, item.name);
    EXECUTE format('UPDATE %I.%I SET tenant_id = agent_id', schema_name, item.name);
    EXECUTE format('ALTER TABLE %I.%I ALTER COLUMN tenant_id SET NOT NULL', schema_name, item.name);
    EXECUTE format('ALTER TABLE %I.%I ALTER COLUMN tenant_id SET DEFAULT %s', schema_name, item.name, tenant_default);
    EXECUTE format('ALTER TABLE %I.%I ADD CONSTRAINT %I CHECK (length(tenant_id) BETWEEN 1 AND 200)', schema_name,
      item.name, item.name || '_tenant_id_check');
  END LOOP;

  -- The keys, the indexes and the policies, with the customer between the platform and the agent.
  FOR item IN SELECT * FROM s2_key WHERE kind IN ('p', 'u') LOOP
    EXECUTE format('ALTER TABLE %I.%I ADD CONSTRAINT %I %s', schema_name, item.table_name, item.name,
      replace(item.definition, 'platform_id, agent_id', 'platform_id, tenant_id, agent_id'));
  END LOOP;
  FOR item IN SELECT * FROM s2_index LOOP
    EXECUTE replace(item.definition, 'platform_id, agent_id', 'platform_id, tenant_id, agent_id');
  END LOOP;
  FOR item IN SELECT * FROM s2_key WHERE kind = 'f' LOOP
    EXECUTE format('ALTER TABLE %I.%I ADD CONSTRAINT %I %s', schema_name, item.table_name, item.name,
      replace(item.definition, 'platform_id, agent_id', 'platform_id, tenant_id, agent_id'));
  END LOOP;
  FOR item IN SELECT * FROM s2_policy_customer LOOP
    EXECUTE format('CREATE POLICY %I ON %I.%I AS %s FOR %s TO %s%s%s',
      item.policyname, schema_name, item.tablename, item.permissive, item.cmd,
      (SELECT string_agg(CASE WHEN r = 'public' THEN 'PUBLIC' ELSE quote_ident(r) END, ', ') FROM unnest(item.roles) r),
      CASE WHEN item.qual IS NULL THEN '' ELSE ' USING (' || replace(item.qual,
        '(agent_id = NULLIF(current_setting(''app.agent_id''::text, true), ''''::text))',
        '(tenant_id = NULLIF(current_setting(''app.tenant_id''::text, true), ''''::text)) AND (agent_id = NULLIF(current_setting(''app.agent_id''::text, true), ''''::text))') || ')' END,
      CASE WHEN item.with_check IS NULL THEN '' ELSE ' WITH CHECK (' || replace(item.with_check,
        '(agent_id = NULLIF(current_setting(''app.agent_id''::text, true), ''''::text))',
        '(tenant_id = NULLIF(current_setting(''app.tenant_id''::text, true), ''''::text)) AND (agent_id = NULLIF(current_setting(''app.agent_id''::text, true), ''''::text))') || ')' END);
  END LOOP;

  FOR item IN SELECT * FROM s2_agent_table WHERE forced LOOP
    EXECUTE format('ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY', schema_name, item.name);
  END LOOP;

  -- A policy that still reads the agent alone would let one customer's agent see another's: stop if any is left.
  IF EXISTS (SELECT 1 FROM pg_policies p JOIN s2_agent_table t ON t.name = p.tablename
             WHERE p.schemaname = schema_name AND p.policyname <> 'owner_access'
               AND (p.qual !~ 'app.tenant_id' OR p.with_check !~ 'app.tenant_id')) THEN
    RAISE EXCEPTION 'a policy on a table of the agent does not name the customer';
  END IF;
END
$s2_customer$;

-- The helper exists only in this session. It is dropped so that this file can run again in the same session, as it does
-- after its way back.
DROP FUNCTION pg_temp.s2_rewrite(text);
