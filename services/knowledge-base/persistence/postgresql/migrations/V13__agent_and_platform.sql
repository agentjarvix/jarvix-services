-- #211: the model separates platform, tenant and agent. What this service keyed by `application_id` is the platform. The knowledge belongs to the customer, so
-- `tenant_id` keeps its name.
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
    ['application_id', 'platform_id']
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
      AND (pg_get_functiondef(p.oid) ~ 'application_id' OR p.proname ~ 'tenant');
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
      AND a.attname IN ('application_id')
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

-- The helper exists only in this session. It is dropped so that this file can run again in the same session, as it does
-- after its way back.
DROP FUNCTION pg_temp.s2_rewrite(text);
