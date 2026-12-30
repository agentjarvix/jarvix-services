-- Where the load of a city stopped. The scan of a city's Places is made in batches that can take hours; this row is the
-- only thing kept between them: the input the scan reads (its fingerprint), the cursor of the next batch, what the
-- scan has counted so far for the receipt, and, when a batch failed, how many times and until when it waits. A scan
-- that ends records its receipt and its row is deleted. One row per city.
CREATE TABLE IF NOT EXISTS ${flyway:defaultSchema}.overture_scan_progress (
  region_id uuid NOT NULL,
  input_fingerprint text NOT NULL,
  cursor jsonb NOT NULL,
  counts jsonb NOT NULL,
  started_at timestamp with time zone NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  window_started_at timestamp with time zone,
  next_attempt_at timestamp with time zone,
  given_up boolean NOT NULL DEFAULT false,
  CONSTRAINT overture_scan_progress_pkey PRIMARY KEY (region_id),
  CONSTRAINT overture_scan_progress_cursor_check CHECK (jsonb_typeof(cursor) = 'object'),
  CONSTRAINT overture_scan_progress_counts_check CHECK (jsonb_typeof(counts) = 'object'),
  CONSTRAINT overture_scan_progress_attempts_check CHECK (attempts >= 0)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON ${flyway:defaultSchema}.overture_scan_progress TO providers_loader;
