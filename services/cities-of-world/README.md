# Cities of the world

The catalog of the world's countries, states and cities: Overture's Divisions release, the IBGE bridge for Brazil,
and the lookups by name, border and point. Its own data, tests, version and deploy.

Commands of the one program: `load` (the daily Overture load), `copy-regions` (from a previous catalog) and `serve`
(the lookups over MCP, behind the check of each call's access: `find_city` for the model at `/mcp`, the batch reads
for the applications at `/mcp/application`).
