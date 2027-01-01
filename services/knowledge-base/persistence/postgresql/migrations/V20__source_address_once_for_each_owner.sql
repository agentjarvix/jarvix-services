-- #271: the address of a source is once for each owner, which source_owner_address_idx of V19 keeps. The index before it
-- took one source for an address in the whole tenant, so that two people could not keep the same link. It goes in a
-- later release than V19, when no version that adds a source by it runs any more.
DROP INDEX ${flyway:defaultSchema}.source_address_idx;
