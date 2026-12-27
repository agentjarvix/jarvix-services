# Applies the migrations of Providers of the world. Runs as the init container of the module's pods and as the
# Compose `migrate` service. FLYWAY_URL, FLYWAY_USER and FLYWAY_PASSWORD name the target: the general role (jarvix_admin),
# with `options=-c role=providers_owner` in the URL so the migrations run as owner.
FROM flyway/flyway:13.15.0-alpine@sha256:56ecd1448d433845255ef64c7f467bc549c6ede036dcdd25761e8b1f6598662d
COPY migrations /flyway/migrations
ENTRYPOINT ["flyway", "-schemas=services_providers", "-defaultSchema=services_providers", "-createSchemas=false", "-locations=filesystem:/flyway/migrations", "-failOnMissingLocations=true", "-validateMigrationNaming=true", "-connectRetries=10"]
CMD ["migrate"]
