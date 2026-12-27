-- A web page is now written to the catalog by the search itself, so nothing keeps pages to be promoted later.
DROP TABLE IF EXISTS ${flyway:defaultSchema}.web_candidate;
