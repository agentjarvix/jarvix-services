-- #271: a person, or a group, keeps a document or a link of its own, in the same Knowledge Base.
-- owner_id is the Runtime's own id of that person or group, which are never the same id. NULL says that the source is the
-- customer's, as every source was until now, and nothing that exists changes.
--
-- A source with an owner shows only to a transaction that names that owner in app.owner_ids, which the service fills in
-- from who calls. A query that forgets the owner finds nothing of it, and so does the version before this one. What the
-- service does for everybody, as reading what is due and erasing a tenant or an agent, says so in app.every_owner, which
-- nothing that a call brings can turn on.
ALTER TABLE ${flyway:defaultSchema}.source ADD COLUMN owner_id uuid;

-- What one owner keeps, and the address once for each. The customer's sources count as one owner. source_address_idx
-- stays beside it, because the version before this one adds a source by it, and both run at the same time for a while:
-- until V20 drops it, two owners can't keep the same address.
CREATE UNIQUE INDEX source_owner_address_idx ON ${flyway:defaultSchema}.source
  (platform_id, tenant_id, owner_id, kind, address) NULLS NOT DISTINCT;

ALTER POLICY tenant_isolation ON ${flyway:defaultSchema}.source
  USING (platform_id = nullif(current_setting('app.platform_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '')
    AND (owner_id IS NULL
      OR owner_id = ANY (string_to_array(nullif(current_setting('app.owner_ids', true), ''), ',')::uuid[])
      OR current_setting('app.every_owner', true) = 'on'))
  WITH CHECK (platform_id = nullif(current_setting('app.platform_id', true), '')
    AND tenant_id = nullif(current_setting('app.tenant_id', true), '')
    AND (owner_id IS NULL
      OR owner_id = ANY (string_to_array(nullif(current_setting('app.owner_ids', true), ''), ',')::uuid[])
      OR current_setting('app.every_owner', true) = 'on'));
