-- The table of workflow definitions that @mastra/pg 1.41.1 creates and that Mastra reads when its workers start
-- (`startWorkers` lists the stored definitions). V4 did not have it; the service cannot create tables, so it is here as
-- the pinned Mastra creates it, and the test of Mastra's tables compares it.
CREATE TABLE IF NOT EXISTS ${flyway:defaultSchema}.mastra_workflow_definitions (
    id text NOT NULL,
    description text,
    metadata jsonb,
    "inputSchema" jsonb NOT NULL,
    "outputSchema" jsonb NOT NULL,
    "stateSchema" jsonb,
    "requestContextSchema" jsonb,
    graph jsonb NOT NULL,
    schedule jsonb,
    status text NOT NULL,
    source text NOT NULL,
    "authorId" text,
    "createdAt" timestamp without time zone NOT NULL,
    "updatedAt" timestamp without time zone NOT NULL,
    "createdAtZ" timestamp with time zone DEFAULT now(),
    "updatedAtZ" timestamp with time zone DEFAULT now(),
    CONSTRAINT mastra_workflow_definitions_pkey PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS ${flyway:defaultSchema}_idx_workflow_definitions_status ON ${flyway:defaultSchema}.mastra_workflow_definitions USING btree (status);

GRANT SELECT, INSERT, UPDATE, DELETE ON ${flyway:defaultSchema}.mastra_workflow_definitions TO providers_loader;
