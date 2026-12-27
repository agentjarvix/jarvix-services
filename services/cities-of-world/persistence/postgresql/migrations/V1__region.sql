-- The world's regions: countries, states and cities, and the Overture Divisions release they were loaded from.
CREATE TYPE ${flyway:defaultSchema}.region_kind AS ENUM ('COUNTRY', 'STATE', 'CITY', 'NEIGHBORHOOD');

CREATE TABLE ${flyway:defaultSchema}.region (
  id uuid DEFAULT uuidv7() PRIMARY KEY,
  parent_id uuid REFERENCES ${flyway:defaultSchema}.region (id),
  kind ${flyway:defaultSchema}.region_kind NOT NULL,
  name text NOT NULL,
  municipality_code text,
  country_code text CHECK (country_code IS NULL OR (kind = 'COUNTRY' AND country_code ~ '^[A-Z]{2}$')),
  overture jsonb,
  overture_boundary_wkb bytea,
  created_at timestamp with time zone DEFAULT now() NOT NULL,
  deleted_at timestamp with time zone,
  CONSTRAINT region_municipality_code_on_cities CHECK (municipality_code IS NULL OR kind = 'CITY'),
  CONSTRAINT region_parent_matches_kind CHECK ((kind = 'COUNTRY') = (parent_id IS NULL)),
  CONSTRAINT region_overture_division_on_cities
    CHECK (overture IS NULL OR (kind = 'CITY' AND jsonb_typeof(overture) = 'object'
      AND COALESCE(length(btrim(overture->>'divisionId')), 0) > 0)),
  CONSTRAINT region_overture_boundary_digest
    CHECK ((overture_boundary_wkb IS NULL AND overture->>'boundaryDigest' IS NULL)
      OR (overture_boundary_wkb IS NOT NULL AND overture->>'boundaryDigest' IS NOT NULL
        AND overture->>'boundaryDigest' = encode(sha256(overture_boundary_wkb), 'hex')))
);

CREATE INDEX region_parent_id_index ON ${flyway:defaultSchema}.region USING btree (parent_id);
CREATE UNIQUE INDEX region_overture_division_unique ON ${flyway:defaultSchema}.region ((overture->>'divisionId'))
  WHERE overture IS NOT NULL;

-- One index serves a city's exact normalized name, with or without its parent, and a typed name's prefix:
-- text_pattern_ops answers both = and LIKE 'prefix%'.
CREATE INDEX region_city_normalized_name_parent_index ON ${flyway:defaultSchema}.region
  ((lower(btrim(regexp_replace(normalize(name, NFD), U&'[\0300-\036F]', '', 'g')))) text_pattern_ops, parent_id)
  WHERE kind = 'CITY' AND deleted_at IS NULL;

CREATE FUNCTION ${flyway:defaultSchema}.normalized_region_aliases(jsonb) RETURNS text[]
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  AS $$ SELECT ARRAY(SELECT lower(btrim(regexp_replace(normalize(alias, NFD), U&'[\0300-\036F]', '', 'g')))
    FROM jsonb_array_elements_text($1->'aliases') AS item(alias)) $$;

CREATE INDEX region_city_normalized_aliases_index ON ${flyway:defaultSchema}.region
  USING gin (${flyway:defaultSchema}.normalized_region_aliases(overture)) WHERE kind = 'CITY' AND deleted_at IS NULL;

CREATE INDEX region_city_boundary_gist_index ON ${flyway:defaultSchema}.region
  USING gist (public.ST_GeomFromWKB(overture_boundary_wkb, 4326))
  WHERE kind = 'CITY' AND deleted_at IS NULL AND overture_boundary_wkb IS NOT NULL;

CREATE FUNCTION ${flyway:defaultSchema}.is_valid_region_boundary(boundary_wkb bytea) RETURNS boolean
  LANGUAGE plpgsql IMMUTABLE STRICT
  SET search_path = pg_catalog, pg_temp
  AS $$
DECLARE
  boundary public.geometry;
BEGIN
  BEGIN
    boundary := public.ST_GeomFromWKB(boundary_wkb, 4326);
  EXCEPTION WHEN internal_error THEN
    -- PostGIS reports malformed WKB as XX000. Limit the handler to the parser.
    RETURN false;
  END;

  RETURN public.ST_GeometryType(boundary) IN ('ST_Polygon', 'ST_MultiPolygon')
    AND NOT public.ST_IsEmpty(boundary) AND public.ST_IsValid(boundary, 0);
END;
$$;

-- The Overture Divisions releases that were loaded, one row each.
CREATE TABLE ${flyway:defaultSchema}.overture_divisions_publication (
  release text PRIMARY KEY CHECK (release ~ '^\d{4}-\d{2}-\d{2}\.\d+$'),
  producer_version integer NOT NULL CHECK (producer_version > 0),
  completed_at timestamp with time zone DEFAULT now() NOT NULL CHECK (isfinite(completed_at)),
  record_count bigint NOT NULL CHECK (record_count >= 0),
  result_digest text NOT NULL CHECK (result_digest ~ '[^[:space:]]'),
  source_refusals jsonb DEFAULT '[]'::jsonb NOT NULL CHECK (jsonb_typeof(source_refusals) = 'array')
);

-- The readers look cities up; the loader publishes a release.
DO $$
DECLARE
  group_role text;
BEGIN
  FOREACH group_role IN ARRAY ARRAY['cities_reader', 'cities_loader'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = group_role) THEN
      EXECUTE format('CREATE ROLE %I', group_role);
    END IF;
  END LOOP;
END;
$$;
GRANT SELECT ON ${flyway:defaultSchema}.region, ${flyway:defaultSchema}.overture_divisions_publication TO cities_reader, cities_loader;
GRANT INSERT, UPDATE, DELETE ON ${flyway:defaultSchema}.region TO cities_loader;
GRANT INSERT ON ${flyway:defaultSchema}.overture_divisions_publication TO cities_loader;
GRANT EXECUTE ON FUNCTION ${flyway:defaultSchema}.normalized_region_aliases(jsonb), ${flyway:defaultSchema}.is_valid_region_boundary(bytea)
  TO cities_reader, cities_loader;
