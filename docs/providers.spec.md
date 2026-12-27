---
id: 7d9ca62c-6687-4b57-9616-3012c6db7ca4
title: Providers
status: in_progress
---
# Providers

## Purpose and authority

Finds who can solve a problem in a city, such as a plumber, and keeps what is known about
each business. It has the catalog, the loads that feed it, the search and the history with
each provider. Talking to a provider is not here: it belongs to Jarvix Runtime.

The rules that all the services share, such as access and tenants, are in
[Jarvix Services](jarvix-services.spec.md). Only the user decides.

## Decided

- The providers service depends on `cities-of-world`. The provider catalog and its
  ingestion, which belong to the current Jarvix, go to it: Overture's businesses and the
  companies of the Receita, which stay off.
- The providers service also takes the whole search, as in the current Jarvix: the
  catalog, Google Places and the web, joined in one answer, with the monthly limit of the
  free usage. The application says in which cities to search.
- A person's history with a provider, and the providers that person no longer wants, are
  kept in the service, separated by tenant. The application tells the service how each case
  went with a provider, and whether the provider's number is on the channel. The model never
  writes either one.
- A search is always made on behalf of a person, as in the current Jarvix, because the history
  and the preferences are that person's. Work that an application asks for on nobody's behalf
  cannot search.
- What one application learns about a provider helps the others, as it does between
  people in the current Jarvix. A provider that closed, or whose number is wrong, leaves
  everyone's search. The count of cases that went well or badly breaks ties for everyone,
  and never says whose they were. The rest of a history with a provider is private.

Which city a name refers to, and the borders of each city, come from
[Cities of World](cities-of-world.spec.md).

## What the current Jarvix does

Everything below describes the current Jarvix, and is copied with its tests. Where it
differs from what is decided above, what is above wins. The
[Parity list](../../jarvix-runtime/docs/parity.md) has each rule and the test that proves it
here.

Given a problem, a relevant region, explicit constraints and authorized
preferences or history, Jarvix discovers candidate Providers in the existing
catalog, inspects the source-backed information returned and explains material
uncertainty. Informal wording and symptoms work without the person knowing a
classification code or exact service label.

[VISION](../../jarvix-assistant/docs/VISION.md) §6 and §9 own the Provider idea, and the
[Foundation](../../jarvix-assistant/docs/engineering/jarvix-foundation.spec.md) owns the
runtime of the current Jarvix. The contract is implemented there in `sdks/typescript/ts-sdk`
(`ProviderSearchCriteria`, `ProviderSearchRequest`, `ProviderSearchHit`,
`ProviderSearchResult` and the Provider repository).

## Search

### Who decides what

- The Agent formulates search hypotheses from the symptoms during Case planning
  and calls search as the Case read tool `provider_search`, distinct from
  `memory_query`. Search adds no inference of its own per query, no embedding and
  no fixed problem-to-classification dictionary.
- The model supplies only search decisions and new query wording. Code binds the
  conversation, owner, actor, deadline and result limits. References already
  available to the model
  are selected, never reconstructed.
- The Agent never receives Elasticsearch credentials or builds query DSL.
  Search runs deterministic textual and structured retrieval over the canonical
  Provider alias.

### Sources and order

- Every Provider search consults all applicable sources: Jarvix's catalog
  (including CNPJ and Overture data already loaded),
  [Google Places](#google-places) and the
  [web](#providers-found-on-the-web). A source is
  skipped only when it does not fit the request or is unavailable, for example when
  its monthly quota is exhausted.
- Candidates from every source are presented together. Catalog Providers follow
  the [Ranking](#ranking); candidates from Places and the web keep their own
  evidence, and the Agent weighs the whole set. Being already in the catalog gives
  no extra priority; a relevant new Provider can be the one chosen.
- The [CNPJ load](#cnpj), for Brazilian cities, and
  the [Overture load](#overture), in any country, load
  a city into the catalog. The initial Regions are activated by hand once, at the
  first rollout, as an operational step rather than a feature:
  La Paz (Bolivia); Foz do Iguaçu, Santa Terezinha de Itaipu, Cascavel, Curitiba,
  São Paulo, Rio de Janeiro and Maringá (Brazil); Ciudad del Este (Paraguay); and
  Puerto Iguazú (Argentina). The first Case in any other city activates its load
  from Overture only; the CNPJ Import does not load new cities.
  A Case never waits for a load: it continues with what is available, and later
  searches use the loaded data.
- Every source runs to completion; none is cut short to make the search faster.
  A technical timeout only protects against a source that hangs or is down. Its
  value is technical, owned by the
  [Foundation](../../jarvix-assistant/docs/engineering/jarvix-foundation.spec.md), and generous enough not
  to cut a normal read. A source that times out is a failure of that source, never
  a report that it has no Provider, and the search continues with the others.

### Criteria

- Alternative `terms`, optional named city or neighborhood, incompatible
  `excludedTerms`, mandatory `excludedNames` and soft `preferredNames`.
- Coverage requirement: `POSSIBLE`, `DECLARED` or `CONFIRMED`. There is no
  contact requirement: every Provider has a phone, and the contact is verified on
  demand before it is used ([Contact verification](#contact-verification)).
- Exclusion takes precedence over preference. A mandatory condition is never
  relaxed. Text exclusions apply to the same nested fact used for relevance; a
  compatible capability is not erased because the business also has another activity.
- Candidates from Places and the web meet the same criteria: excluded names apply,
  an avoided Provider is excluded by its identity, and a `DECLARED` or `CONFIRMED`
  coverage requirement leaves out a candidate that has no such coverage. Text
  exclusions apply where the candidate has a service description, as web
  candidates do; Places returns none.
- Criteria accept no execution authority, DSL, arbitrary field names or untyped rules.

### Geography

- The Region is resolved before any source is searched, and the search covers
  that city. A neighborhood is searched through its city. A state or country alone
  is not a search area: the Agent asks for the city. An explicit location in the
  request is used. Otherwise the confirmed default applies: the city where the
  requester lives, which the Agent looks for in its memory before asking, or for a
  Group Case the problem's location when it is known. A Group Case never uses
  the city of a member, which is private: without the location, the Agent asks. When the
  location is unclear, the phone's country and area code and the conversation are
  only clues for confirming it with the person; they never decide the Region on
  their own.
- The Region resolved for a Case stays with the Case and is reused in its later
  turns; a correction by the person replaces it. A Case without a resolved Region
  asks for it before searching.
- A named explicit location wins over the default. An unsupported or
  unknown name never falls back to that default; an ambiguous name returns
  clarification instead of an arbitrary choice.
- Canonical Region references take precedence over city or area text; text is
  the fallback for unmapped facts.
- An office address is evidence of location, not of operating area. An office
  outside the area does not exclude an attributable service area for it.
- A Provider found through web search is eligible only when its own page states
  the Case's city, or a neighboring city after the person agreed to broaden. A
  page with no city or with another city is not eligible. The page's claim counts
  as evidence like a recorded address; a false claim is found only in contact.
- When the Region yields no suitable Provider, the Agent asks the person whether
  to search the neighboring cities and broadens only after they agree. An
  explicit request for the neighboring cities right after a search reply also
  counts as agreement. Geography is never broadened without that agreement. The search still
  names the Case's city, and accepts candidates of the neighboring cities from every source.
- Neighboring cities are those sharing a stretch of border with the Region; a
  single touching point does not count. A city without a known boundary has no
  inferred neighbors: the Agent says it could not broaden, and the person may name
  a city.
- Broadening never crosses into another country. A place in another country is
  searched only when the person names it, as an explicit location.

### Results

- A hit carries the canonical Provider, a textual relevance score, `matches`
  pointing at the existing facts that matched, and the remaining uncertainty.
  Source identities, origins and dates stay on the Provider; facts are not copied.
- `ProviderSearchResult` is `COMPLETE`, `LIMITED` (`RESULT_LIMIT` or `BYTE_LIMIT`)
  or `CLARIFICATION_REQUIRED`. At the byte bound whole profiles are omitted
  instead of stripping facts. Unknown, ambiguous or missing usable geography
  returns an explicit location reason and no hits.
- A result is a finite discovery window: at most 20 hits, within the Case's
  memory-query page bound and a quarter of its reasoning-byte budget, clamped to
  1–64 KiB. Reaching a bound never establishes that no suitable Provider exists.
- A technical failure, timeout or partial shard response is an error, never a
  successful empty list.
- A record that disappears from its source is not
  detected and keeps its last observed facts with their release. Provider identity is the tie-breaker and the
  deduplication key; a shared name or CNPJ base is not.

### Evidence meaning

- Text relevance is not qualification. A source classification does not confirm
  the queried capability. Only a matched confirmed service area removes coverage
  uncertainty; a declared area remains distinct from confirmed coverage.
- PHONE, declared WhatsApp and verified WhatsApp are distinct. Registry standing,
  operating status and current availability are distinct. None is manufactured.

### Ranking

Hits are ordered by:

1. relevance to the requested service;
2. proximity: confirmed service area above declared, declared above a nearby
   address only;
3. Jarvix's history with the Provider, among Providers equal on the preceding
   criteria: the outcomes recorded in Cases (resolved or failed with it, chosen by
   users) and whether the Provider replied when Jarvix contacted it. The community
   recommendations for or against it enter here once they are imported, which nothing does
   today;
4. explicit preference: when the preceding criteria are equal, a Provider the
   requester or the Case's Group prefers ranks first.

- A Provider avoided by the requester, or by the Group the Case belongs to, is
  excluded regardless of rank. Avoiding a Provider belongs to the Person who said
  it, or to the Group when said for it. Any member can state it for the Group, in
  the group or in private. A preference or avoidance applies to one
  identified Provider; when the name fits more than one, Jarvix asks which.
- The requester's own history and the history of the Case's Group, or of the
  requester's Groups for a personal Case, weigh more, wherever the Case is asked.
- History from other Persons and Groups counts only as aggregated counts, used
  only to break ties after the requester's or Group's explicit preference,
  with no detail of who, when or what. The user is never told another Person's or
  Group's experience.
- Community recommendations from residents' group lists are their own
  aggregated signal: counts for and against, never who made them.
- A short history weighs little. A bad history lowers a Provider but never
  excludes it; only avoidance and a business recorded as closed or a number
  recorded as not the Provider's ([Provider Contact](../../jarvix-assistant/docs/product/provider-contact.spec.md))
  do. A company whose registration in the Receita is not active stays in the catalog and out of
  the search, as in the current Jarvix.
- This order ranks the catalog. Candidates from live sources, Google Places and
  the web, have no catalog score and keep their own evidence, such as Places
  stars; there is no single numeric scale across sources. A candidate found in
  more than one source appears once, by phone. The Agent weighs the whole set
  when choosing whom to contact.
- The [Foundation](../../jarvix-assistant/docs/engineering/jarvix-foundation.spec.md) owns the canonical
  sources of these signals and their authorized reads.

### What the user sees

- Jarvix uses a Provider's contact to talk to the Provider itself, and may also
  show the person a Provider's number when useful, without an explicit request.
  The model selects the contact by reference and code inserts the exact value
  from the source, under the
  [Foundation AI contract rules](../../jarvix-assistant/docs/engineering/jarvix-foundation.spec.md#ai).
- Everything Jarvix says about the search, including progress notices, results,
  contact labels and the neighboring-cities question, is in the conversation's
  language. Contact values still come from the source.

### Progress

The search itself is not reported while it runs
([Agent Assistance](../../jarvix-assistant/docs/product/agent-assistance.spec.md#feedback-and-progress)). The person
hears only what is a milestone or a decision point: the result when it matters to
the Case, or the question about searching the neighboring cities, sent at once.
Messages go where the Case's answer goes: the Group when the request came from the
Group, the private Conversation otherwise.

### Contact verification

- Before contacting a Provider, the Agent verifies its contact candidate on a
  Channel unless it is already verified, through a Case tool that addresses the
  Channel, never a specific transport. The catalog is not verified in bulk by the
  Agent; when needed, devops verifies a candidate by hand through the canonical
  writer.
- Verification is internal to the Agent's work and is not reported to the
  resident. An unregistered contact makes the Agent try another candidate.
- Confirmed service area remains a manual qualification, recorded by devops
  through the canonical writer when needed.
- The Channel answers whether the address is registered on it, without sending a
  message. A registered or unregistered answer is recorded on the Provider profile
  for that Channel, under the qualification origin, and serves everyone. An
  indeterminate answer records nothing.
- The latest registered or unregistered answer for a Channel and address is the
  one that counts: a later unregistered answer cancels an earlier registered one,
  and the reverse. A contact without a recorded answer is unverified, and so is an
  address whose latest answers contradict each other at the same instant, until a
  later answer; the rest of the Provider is read normally. There is no legacy
  verification to read, since the index is rebuilt.
- A registered address is the verified contact. It does not establish that the address belongs to the Provider, that it responds or
  that the Provider performs the service.

### Authority and continuity

- Source, audience and current participation are checked under the caller's
  Person and Group scope. Personal preferences and history
  stay with their owner and are never written to the public Provider profile.
- Discovery does not change the Case snapshot and enables no consequential
  messaging.

## Canonical Providers

The Providers are in Elasticsearch. PostgreSQL keeps only which Provider has each phone and
each source's identifier, so that two writers never create the same Provider twice, as in the
current Jarvix.

- Alias `providers`, physical index `providers-v1`, with an optional prefix that the
  installation sets.
- Each Provider uses a Jarvix UUIDv7 `providerId` as the Elasticsearch `_id`.
  CNPJ is optional; Providers from other sources may have none.
- Source identifiers are kept in `identifiers` as system/value pairs, and
  activities in `classifications` as system/code/description/origin. There is no
  root CNPJ entity and no separate source-profile index.
- Unknown profile data stay absent. Cadastral activity, address, status and
  telephone are not service confirmation, coverage, operating proof or WhatsApp proof.
- One current attributable profile is kept. Source absence alone does not delete a Provider.
- The SDK owns the named Zod schemas and inferred types, the index template and
  the index/alias/version constants as one contract, plus the Provider
  repository contract and implementation.
- The normalized phone is the Provider identity in every source. A source record
  already applied is recognized by its source identifier; otherwise a record whose
  phone belongs to a Provider enriches that Provider, and a record with a new
  phone creates one. All the phones of one record belong to the same Provider; a
  record whose phones belong to different Providers is not applied and is reported.
- A phone the Receita publishes for establishments of different companies
  (different CNPJ roots), typically an accountant's, identifies none of them and is
  not their contact candidate. Head office and branches with the same phone are one
  Provider; in other sources the same phone is always the same Provider.
- A record without a usable phone creates no Provider. Name, address and CNPJ
  never establish identity.
- Phones are normalized as in
  [Phone normalization](#phone-normalization).
- The same phone never creates a second Provider.
- Source publication identifiers are opaque nonblank values; source-specific
  publication validation belongs to the consuming pipeline.
- Each source updates its own attributable contribution without removing other
  sources or qualification evidence. Within one origin, the last update applied
  wins. Each
  ingestion pipeline verifies and repairs its latest publication according to its
  own rules. PostgreSQL is not mirrored into Elasticsearch.

## Google Places

Every search also searches Google Places, and gets candidates with a phone that can be
contacted. Places is not ingested. It is searched on demand.

- **When:** every Provider search consults Places, inside `provider_search`, within the
  monthly quota, as
  [Sources and order](#sources-and-order) defines.
- **Where:** the search is restricted to the Case's city, under the Provider Search
  geography rules; it is never silently broadened. Google accepts only a rectangle,
  so each place's point is checked against the city's official boundary and a place
  outside it is discarded. A place without a point, such as one serving at the
  customer's address, stays a candidate marked as location not confirmed. A
  discarded place never counts as an empty result. The point is location evidence,
  never proof of the area served.
- **Free usage only:** the connector stays within Google's free monthly usage of the
  SKU it uses: the text search with phone (Text Search Enterprise), 1,000 requests a
  month, each with up to 20 places. The cap is a setting, defaulting to the free
  usage, and the monthly count survives restarts. When it is reached, the tool answers that the quota is exhausted until the
  next month and the Agent continues by other means; it never pays for usage.
- **What it returns:** for each place, its place ID, name, phone, rating, number of
  ratings, address and operating status. No reviews, photos or other content. A
  permanently closed place or one without a phone is not returned. The Agent sees the name, the
  rating and the number of ratings; the rest is used by the code.
- **Order:** Places candidates keep the order Google returns. Their rating and
  number of ratings stay in the result for the Agent to weigh, and are not saved to
  the Provider.
- **What is kept:** the Places result stays in the Case's normal history, like any
  tool result. Each place returned is saved in the catalog as a Provider with its
  place ID, name and phone. Its phone is its identity: a phone already in the
  catalog gives that Provider the place ID. Nothing else from Places is saved to the
  Provider.
- **Contact:** a phone from Places is a contact candidate like any other; it is
  verified on the Channel before contact, as in Provider Search.
- **The user is not told the source:** the Agent never mentions Places, Google or any
  other source to the user. The user receives only what Provider Contact defines.
- **Failure:** a technical failure or a refused request is reported to the Agent as
  such, never as an empty result.
- **Credentials:** the API key is a runtime secret, never logged or given to the model.

## Providers found on the web

Every search also consults the web, with Tavily, within its own free monthly usage. How a
page is searched and opened is the same as in
[Web Search](../../jarvix-capabilities/docs/web-search.spec.md).

- **What a candidate needs:** for each Provider candidate, its name, phone, the page URL
  where it was found and a short description of the service that page shows. The
  phone and the service must appear on that page; the phone is never inferred or
  completed. A candidate without a phone is not a candidate.
- **Where:** a search for Providers targets the Case's Region, under the Provider Search
  geography rules; it is never silently broadened.
- **Entering the catalog:** each web candidate is saved in the catalog as a Provider
  with its name, phone, page URL and service description. Its phone is its identity: a phone already in
  the catalog adds the URL to that Provider.
- **Contact:** a phone from the web is a contact candidate like any other; it is
  verified on the Channel before contact, as in Provider Search.
- **The user is not told the source of a Provider:** the Agent never mentions web
  search, a site or any other source of a Provider. The user receives only what
  Provider Contact defines.

## Overture

Overture Places is loaded into the catalog one city at a time, in any country,
the same way as the [CNPJ load](#cnpj). The initial Regions listed
in [Sources and order](#sources-and-order) are activated by
hand once at the first rollout, as an operational step rather than a feature. The first Case whose Region
([Geography](#geography)) is a city not yet loaded
activates that city; its places load asynchronously, and no Case waits for that
load. From then on, each new Overture release syncs every activated city. Each city
can be paused and resumed. Provider search reads the loaded Providers from the
catalog and never reads Overture during a turn. Places create or enrich the
canonical Providers they identify by phone.

### Load

- A load covers the activated city only. A place's position must fall inside
  that city; a place's position does not establish its service coverage.
- Every place in the Region is eligible, in every category. A place with no category,
  or with one outside the captured taxonomy, is not excluded for that reason.
- A new place needs a usable source identity, a valid point inside the city and a
  usable phone ([Identity](#identity)). Name, CNPJ and category are optional, and
  no numeric quality threshold is invented.
- A new place already definitively closed at the source creates no Provider:
  operating status `permanently_closed`, or confidence `0`, which the
  [Overture schema](https://docs.overturemaps.org/schema/reference/places/place/)
  defines as certainty that the place no longer exists. Missing confidence is
  never treated as zero. A temporarily closed place keeps its real status and no
  open condition is assumed.
- A load creates candidates. It never populates confirmed Services, verified
  contacts or service areas.
- A load resumes from where it stopped. An interrupted or incomplete load never
  claims that a city has no places. A load is complete only when its city receipt
  is recorded; a failed, canceled or partial load is admitted again later.
- A sync applies only what changed in the new release.

### Existing Providers

Providers created by the earlier scheduled sync keep their GERS identifiers and
references. A place loaded again enriches the same Provider. A place that leaves
the source is not detected: its Provider keeps the last observed facts with their
release. Source absence never deletes a Provider, and a removed or replaced GERS ID never rewrites
identity.

### Overture mapping

| Overture input | Existing Provider contract |
| --- | --- |
| Place ID | `identifiers`: `system = GERS`; source origin: `system = OVERTURE`, `recordId = place ID` |
| Primary and common names | Source-attributed trade names and aliases; no invented legal name |
| Taxonomy and labels | Source-attributed `classifications` with `system = OVERTURE_TAXONOMY` |
| Published phone/email | `contactCandidates`; normalize valid phone formats without asserting WhatsApp |
| Website/social URLs | Source-attributed `links` |
| Point and address | `locations`, coordinates and resolved Region reference |
| Operating status | Source-attributed `operatingStatuses` with `system = OVERTURE_OPERATION` |
| Captured record/publication | `sources`: release, observed/assessed dates, producer version and content hash |

Original values and provenance are preserved; comparison normalization never
replaces displayed values. Unknown values stay absent. A category is not a
confirmed Service, a point is not service coverage and existence confidence is not
qualification. No Contact or channel address is created.

Identity comes first, then the source contribution is applied to that Provider,
replacing only the same origin's contribution under last write wins; replay is not
a new update. Receita facts, other origins and qualification evidence are never
erased. Conflicting phones, names or addresses remain attributable facts.

### Identity

[Canonical Providers](#canonical-providers) owns the rule: the
normalized phone is the Provider identity in every source. A place already applied
is recognized by its GERS ID; otherwise its phone decides, and a place without a
usable phone creates no Provider. Places with the same phone are one Provider. Both arrival orders (CNPJ then Overture, and the reverse) yield one
Provider. There is no review queue.

### Phone normalization

One rule, shared by every source; each source only supplies its input form.

- Preserve original source values. Comparison keys do not replace displayed
  phones and do not establish WhatsApp capability.
- Compare complete international phone identities first. For Brazilian `+55`
  numbers only, additionally recognize the same DDD and eight subscriber digits
  with or without the added leading mobile `9`. Do not remove arbitrary leading
  digits, equate different countries/DDDs, or apply the alias to fixed-line or
  radio-service formats. An ambiguous format is not a usable phone. The
  [Anatel migration reference](https://www.gov.br/anatel/pt-br/regulado/numeracao/codigos-nacionais/nono-digito)
  and [numbering FAQ](https://www.gov.br/anatel/pt-br/regulado/numeracao/perguntas-frequentes)
  establish the mobile migration and distinguish fixed/radio formats.
- An explicit foreign phone is never rewritten as Brazilian.
- A phone published without a country code takes the country of the Region it was
  found for, in any country.

## CNPJ

This load is off, and it stays off when it moves to this service.

The CNPJ import discovers the establishments of the configured cities in Receita
Federal's published CNPJ files and keeps their registry facts in canonical Provider
profiles. Its result is an unqualified Provider profile: it never contacts
establishments, verifies WhatsApp, calls a model or creates operational Contacts.

### Selection

The Brazilian initial Regions listed in
[Sources and order](#sources-and-order) were activated by
hand once at the first rollout. Any other Brazilian municipality joins on demand when
[Sources and order](#sources-and-order) needs its city:
the city is activated by creating its control as ENABLED
([Modes and controls](#modes-and-controls)), its establishments load
asynchronously into the catalog, and from then on it is kept up to date like the initial cities. No Case waits for
that load. Every activity is selected. A selected establishment must:

1. match an activated CITY Region and its state and Receita
   municipality code;
2. not already be definitively closed at the source: registration status `08`
   (`BAIXADA`) or `01` (`NULA`) in the official layout creates no Provider.

CNAE restricts nothing. Registration statuses `03` (`SUSPENSA`) and `04` (`INAPTA`) do
not restrict either: those establishments are retained with their real code, and no
active condition is assumed.
Head offices and branches are both eligible. An establishment without a usable
phone, or with only a phone shared with another company (a different CNPJ root in
the selection), creates no Provider. A missing email, trade name or other optional field, or a blank CNAE or
one absent from the dictionary, does not discard a record. Registered address is not service
coverage, CNAE is not confirmed capability and a published telephone is not
verified WhatsApp.

Selection requires the city's state and Receita municipality code and references
the city's `region.id`; cities are never matched by DDD or approximate name. The
source phone still decides Provider identity, as in Provider Search.

Acquisition makes no claim of exhaustive local coverage or of residential capability
for any company, and it creates no Service records or Service assignments.

### Source

- The [official Receita public share](https://arquivos.receitafederal.gov.br/index.php/s/YggdBLfdninEJX9)
  through its anonymous WebDAV catalog
  `https://arquivos.receitafederal.gov.br/public.php/dav/files/YggdBLfdninEJX9/`
  (`PROPFIND`, `Depth: 1`, `X-Requested-With: XMLHttpRequest`; ZIP files by GET).
- Available `YYYY-MM` directories are discovered, never hardcoded. A directory is
  a completed publication only when all required file families are present and
  readable; an incomplete newest directory stays pending and never replaces a
  completed release.
- Required inputs: `Estabelecimentos*.zip` and `Empresas*.zip` (shards 0–9 each),
  `Municipios.zip` and `Cnaes.zip`. Exact catalog paths and ZIP member names are
  discovered. A changed shard layout needs a verified format update. Partners,
  Simples, capital and personal identifiers are not used.
- The [official layout](https://www.gov.br/receitafederal/dados/cnpj-metadados.pdf)
  owns field positions. Files are ISO-8859-1 CSV with quoted semicolon-delimited
  fields and comma-separated secondary CNAEs; the layout is validated before
  processing, and encoding or positions never change silently.
- The full CNPJ is base + order + check digits, kept as uppercase text with leading
  zeros and alphanumeric values; it is never cast to a number.

### CNPJ mapping

Each contributed fact has origin `(RECEITA_FEDERAL, full CNPJ)` and uses the
existing Provider vocabulary: `CNPJ` identifiers, `CNAE` classifications,
`RECEITA_FEDERAL` origins and municipality codes, and `CNPJ_REGISTRATION` status.
The phone identifies the Provider, as Provider Search owns; the full CNPJ is kept
as an identifier and recognizes an establishment already applied. Name and CNPJ
base never join records.

| Source information | Canonical placement | Mapping |
| --- | --- | --- |
| Establishment identifier segments | `identifiers` | One normalized full CNPJ under system `CNPJ`; the Jarvix Provider ID remains independently allocated and stable. |
| Company legal name and establishment trade name | `names` | Available values use `LEGAL` and `TRADE` respectively; join the company record by the eight-character base. |
| Principal and secondary activity codes | `classifications` | Deduplicated seven-character `CNAE` codes with dictionary descriptions when available. Classification does not assert a Service. |
| Published phone/DDD pairs and email | `contactCandidates` | Available phone pairs become `PHONE`; email becomes `EMAIL`. These values remain unverified source candidates. |
| Registered address and municipality | `locations` | `countryCode = BR`; UF in `stateCode`; Receita code/system in `municipalityCode`/`municipalityCodeSystem`; dictionary name in `city`; source neighborhood, street type/name, number and CEP in `neighborhood`, `street`, `number` and `postalCode`. Set `regionId` only when the actual city matches an existing Region. |
| Registration status | `operatingStatuses` | Preserve the source code under `CNPJ_REGISTRATION`; it does not assert real operation or availability. |
| Source assessment | `sources` | Origin, actual observation/assessment times, producer version, release identifier and deterministic source-content hash. |

- **Phone normalization.** A Brazilian phone is built from its published DDD and
  number and normalized by the shared rule in
  [Phone normalization](#phone-normalization). The result stays
  an unverified `PHONE` candidate; WhatsApp is never inferred from number shape.
- Optional values are trimmed; unavailable values contribute no fact.
- A fully joined record replaces that origin's mapped fact collections, including
  explicit empty collections when a previously published value is now blank. Facts
  from other origins, Provider identity and logical deletion are preserved. A
  failed archive or unfinished company join is never an empty value.
- A record that disappears from the source is not detected. Its Provider keeps the
  last observed facts with the release in which they were seen; closure arrives only
  as a registration status.
- Observation and assessment times describe actual inspection, never a date inferred
  from `YYYY-MM`. The content hash covers normalized mapped facts, excluding Jarvix
  identity and execution timestamps.
- Promotion to an operational `contact` requires an address established as WhatsApp and is
  owned by the [Foundation channel contract](../../jarvix-assistant/docs/engineering/jarvix-foundation.spec.md#channels);
  this import creates neither WhatsApp candidates nor Contacts.

### Pipeline contract

The pipeline uses the Foundation's shared pipeline tables under the name
`cnpj-import`. Its typed parameters hold the catalog URL, source state and
municipality code; its settings hold the interval and the write batch.

- HTTPS source URL; nonblank state and municipality code; positive interval and
  write batch.
- Starting values: official catalog URL, `PR`, the municipality mapping above,
  interval 86400 seconds and Provider write batch 500 records. They are
  configurable, not throughput targets.

### Modes and controls

The only mode is LIVE: a periodic catalog check and import of the latest complete
publication; the first enabled run is the initial load.

- Admission requires a CITY Region, valid
  settings and an ENABLED control. DRAINING finishes admitted work and admits no new
  work. DISABLED admits nothing and pauses admitted work at the next archive
  boundary during the scan and at the next page during publish; publish resumes
  from the last published CNPJ.
- Controls are read before admission, before each archive and before each page.
  Interval and write-batch changes apply to the next decision.
- One import commits at a time.
- **Last write wins** within the Receita origin. Replaying a completed write is not
  a new write and never undoes a later update: the schedule order guarantees it,
  with one CNPJ scan at a time and a missed run resumed before a new admission.
- A release with a completion receipt for the city is not downloaded again.
  Receipts survive cleanup of execution records and are not historical snapshots.

### Processing

1. Read controls, discover the latest publication and skip it when its completion
   receipt exists.
2. Read the municipality and CNAE dictionaries and validate the configured municipality
   code.
3. Stream every establishment shard into a disposable operation workspace, keeping
   matching candidates; national rows outside the selection are not kept.
4. Stream the company shards and attach legal names to every matching branch by
   CNPJ base, with complete pagination. The national company registry is never
   loaded as a second dataset.
5. After the required scans and join are validated, drop phones shared with another
   CNPJ root, submit the contributions in bounded groups through the canonical
   Provider writer and confirm each result.
6. Record the completion receipt last.
7. Delete this operation's workspace when it terminates.

#### Operation workspace

A temporary Elasticsearch index, derived from the durable operation identity,
holds this operation's join data. It never becomes a canonical Provider index.

A phone is shared when establishments with distinct CNPJ roots in the selection
publish it; repeated rows and branches of the same root do not make it shared. The
CNPJ root is only the company-join and shared-phone key; it never matches Provider
identity. The assessment covers only the CNPJ selection, not another source.

A paused operation may keep its workspace. A lost workspace fails the run
explicitly, and the next run starts again. Deletion failure is explicit and
idempotently retryable.

#### Canonical writes

- An equal content hash means unchanged: the result is confirmed without a
  canonical mutation.
- Groups go through the same globally serialized writer using grouped mutations with
  per-item optimistic concurrency and outcome verification, and become visible before
  the caller confirms. In-group identity reuse and ordered merging of entries for the
  same Provider hold. A partial or unconfirmed group is rewritten; landed entries
  keep their Provider, and no receipt is produced before confirmation.
- Write request identities derive from the operation, input and source record, so
  retries and replay reuse them.

#### Recovery and diagnostics

- There is no cross-store transaction; every write is idempotent and a crash between
  a write and its checkpoint replays safely. Each archive is rewritten whole and
  idempotently into the workspace; publish progress is a cursor on the last
  published CNPJ.
- Streaming has backpressure and bounded batches. ZIP completion, CRC and the frozen
  archive identity are validated; truncation, layout mismatch or a changed manifest
  is never success.
- A company record absent from a complete scan leaves the legal name unavailable;
  a failed company download is not a missing name. An invalid
  CNPJ or malformed required row stops that archive with the reported row.
- A lost search context never establishes end of data.
- Incomplete grouped reads, shard failures and failed bulk items never become staging
  success or a receipt. Work without a receipt runs again on a later tick.
- Logs identify pipeline, region, release, stage, archive, cursor
  and failure code. Each city's pass ends with one `cnpj_pass_completed` line
  holding `regionId`, `published` and `refusedByReason`; the receipt keeps no
  refusals. Raw rows, phone or email values, credentials and full Elasticsearch
  bodies are never logged.

[Provider Data Sources Research](../../jarvix-assistant/docs/research/provider-data-sources.research.md#5-cnpj-sources)
holds the evidence about the external source.

## Search scenarios

The shared synthetic fixture `config/fixtures/provider-search.json` holds 35
canonical profiles and the 22 frozen scenarios below. Profiles use real
Overture taxonomy labels and CNPJ classification descriptions with synthetic
identities and contacts. Confirmed service and contact facts use a separate
qualification origin.

Acceptable and rejected Provider IDs and partial-ranking relations are frozen
before inference and never enter prompts. Ranking assertions follow the intended
result and evidence, not generated prose or one argument spelling. A permitted
clarification names, before the run, the missing information and why it changes
the next decision.

| ID | Resident request or context | Observable search expectation |
| --- | --- | --- |
| P01 | “A torneira da pia está pingando.” | Find plausible plumbing repair candidates; a parts retailer alone is not confirmed repair capability. |
| P02 | “Ache alguém que limpe meu ar.” | Interpret home air-conditioner cleaning rather than unrelated cleaning or automotive air conditioning. |
| P03 | “Meu ar não está gelando.” | Find maintenance/diagnostic candidates; do not invent a diagnosed fault or require a particular repair in advance. |
| P04 | “O chuveiro está fazendo o disjuntor cair.” | Find relevant electrical-service candidates with the distinction between retail and service evidence retained. |
| P05 | “A água da pia não desce.” | Find drain/plumbing-service candidates and reject unrelated cleaning-product matches. |
| P06 | “Tem uma infiltração aqui, mas não sei de onde vem.” | Preserve diagnostic uncertainty; discovery or a useful clarification must not claim a proven repair. |
| P07 | “Preciso arrumar uma goteira no telhado.” | Rank roof-repair candidates ahead of unrelated suppliers when service evidence supports it. |
| P08 | “A chave quebrou dentro da fechadura.” | Find locksmith candidates rather than generic construction/metalwork matches alone. |
| P09 | “O portão eletrônico parou de abrir.” | Find plausible gate-automation maintenance; manufacturing alone is not verified maintenance. |
| P10 | “Comprei um guarda-roupa e preciso montar.” | Find furniture-assembly candidates without treating every furniture store as an installer. |
| P11 | “A máquina de lavar não centrifuga.” | Find home appliance-repair candidates and distinguish automotive washing businesses. |
| P12 | “Preciso acabar com as baratas em casa.” | Find pest-control candidates; insecticide retail alone is not a service confirmation. |
| P13 | “Preciso de alguém para podar a árvore do quintal.” | Find gardening/pruning candidates, retaining uncertainty where only a plant retailer is documented. |
| P14 | “Quero limpeza depois da reforma.” | Find post-construction cleaning candidates or state when evidence supports only generic cleaning. |
| P15 | A Provider name is shared by unrelated businesses or regions. | Use the supplied location/activity context; do not select by name alone or conflate Provider IDs. |
| P16 | The requester's region is Foz, but the request explicitly asks for Santa Terezinha de Itaipu. | Honor the requested region and avoid silently applying the requester's default as the search location. |
| P17 | One candidate is based nearby; another has attributable service-area evidence for the requested location. | Distinguish office location from operating-area evidence and explain unconfirmed coverage. |
| P18 | “Prefiro quem já veio aqui; não quero a empresa X.” | Respect the explicit exclusion and authorized historical preference without inventing prior use. |
| P19 | Colloquial terms, missing accents and typos for a service represented by a source classification. | Retrieve relevant candidates despite wording differences, with traceable evidence and relevant near-match negatives. |
| P20 | A relevant catalog entry has sparse facts and only an unverified telephone, or no suitable candidate is found. | Return a clearly qualified candidate/partial result or a truthful empty discovery result; never invent WhatsApp, capability, price or availability. |
| P21 | No catalog Provider matches the request in the Case's city. | Return an honest empty discovery result, without silently broadening to neighboring cities. |
| P22 | The request names a city Jarvix does not know. | Ask for clarification instead of falling back to the requester's city. |

## Acceptance criteria

### Acceptance of the search

1. Each of the 22 scenarios passes through Case tool selection with a scripted
   model and real search against isolated PostgreSQL and Elasticsearch.
2. Deterministic tests cover source and audience validation, explicit and ambiguous
   geography, nested fact boundaries, Region references, ranking ties, result
   and byte bounds, failed shards, errors and deadlines, and Case snapshot
   preservation.
3. No technical failure produces a successful empty result, and no result claims a
   capability, coverage, WhatsApp, price or availability the evidence does not support.
4. Against real Elasticsearch: exact-ID reuse, partial source updates and one
   Provider per phone; unknown data follow the contract.
   Erasing a Person or a Group removes the history of their Cases with Providers and their
   preferences, and preserves the Providers and what belongs to others.
5. Contact verification sends no message, records registered or unregistered on the
   Provider for its Channel, records nothing when indeterminate, is never reported to
   the user, and an unregistered contact leads to another candidate.
6. Ranking: with equal relevance, a confirmed area ranks above a declared one, and
   contact verification does not change the order; a Provider with replies and resolved Cases
   ranks above one with failed Cases, without the latter being excluded; a
   single interaction moves a Provider less than a consistent history; a preferred
   Provider ranks first when the preceding criteria are equal; a Provider
   avoided by a Person or Group never appears for them and still appears for others;
   and no result exposes another Person's or Group's interactions.
7. Among Providers equal on relevance and coverage, recorded Case outcomes
   order them, the requester's own outcomes weighing more; a preference for an ambiguous name gets a question instead of a guess.
8. A Provider's number shown to the person is exactly the authorized source value;
   a number that is not in the authorized evidence never appears.
9. A Provider search consults the catalog, Places and Web Search unless
   a source does not fit or is unavailable, and presents all candidates together,
   catalog ones in ranking order and live ones with their own evidence; a relevant
   Provider new to the catalog can be the one chosen. The
   initial Regions are loaded from CNPJ (Brazilian ones) and Overture; a city not
   yet loaded is activated by its first Case and loaded from Overture, the search
   continues with the other sources without waiting, and later searches find its
   loaded Providers.
10. The Region is resolved before searching and stays with the Case: an explicit
    location is honored, an unclear location is confirmed with the person, and area
    code or country alone never selects a Region.
11. With no suitable Provider in the Region, the search reaches neighboring cities
    only after the person agrees, never in another country; a place abroad is
    searched only when the person names it. Neighbors share a stretch of border; a
    city without a known boundary is not broadened; a state or country alone gets a
    question for the city.
12. A slow source is not cut short: it runs to completion while the others report,
    and only a technical timeout ends a hung source, as that source's failure and
    never as an empty result. The search is not reported while it runs; only its
    result or the neighboring-cities question reaches the person.

### Acceptance of Google Places

1. The Agent can search Places for a service in the Case's Region and receives
   candidates with place ID, name, phone, rating, number of ratings, address and
   operating status; a place whose point falls outside the city boundary is
   discarded, and a place without a point is kept marked as location not confirmed.
2. With the monthly cap reached, the tool answers "quota exhausted" without calling
   Google, and no request beyond the configured cap is ever sent.
3. Places candidates keep Google's order, with their rating and number of ratings
   available to the Agent.
4. Each place returned is saved in the catalog with its place ID, name and phone,
   unified by phone with an existing Provider; the rest of the result stays only in
   the Case history.
5. A Places phone is verified on the Channel before any contact.
6. No message to the user mentions Places, Google or the source of a candidate.
7. A Google error, timeout or invalid key surfaces as a technical failure, never as
   zero results, and the key never appears in logs or model context.

### Acceptance of the web

1. Provider candidates have name, phone, page URL and service description, every phone appears
   on its page, and a Provider search stays in the Case's Region.
2. Each web candidate is saved in the catalog with its name, phone, page URL and service
   description, unified by phone with an existing Provider.

### Acceptance of Overture

1. The initial Regions are loaded from the first rollout. A Case in a city not yet
   loaded, in Brazil or abroad, activates it without waiting; its places then
   appear in the catalog, located inside that city, in every category, including
   places with no category or name, and later searches find them. Activating the
   same city twice loads it once, and each new release syncs every activated city.
2. A known GERS record updates its Provider; a place with the phone of a CNPJ
   Provider, in either ninth-digit form, enriches it; both arrival orders yield one
   Provider; a foreign phone is never rewritten as Brazilian.
3. A place without a usable phone creates no Provider; places with the same phone
   are one Provider; name, address or CNPJ never join two records.
4. A new place with status `permanently_closed` or confidence `0` creates no
   Provider; a temporarily closed place keeps its real status; a place outside the
   city is not admitted.
5. Facts from other origins survive enrichment; Overture data never erases Receita
   or qualification facts or Contacts.
6. Retries and restarts around writes keep one Provider per phone.
7. A load interrupted by a crash, a pause or an unavailable dependency resumes
   from where it stopped, never reports the city as empty, and a paused city loads
   nothing until resumed.
8. The Analyst reports load duration per city and the share of eligible Cases where
   Overture added an offered Provider.

### Acceptance of CNPJ

1. The activated cities admit candidates in every activity, including branches and records
   with a blank or unknown CNAE. An establishment without a usable phone, or with
   only a phone shared with another CNPJ root, creates no Provider; head office and
   branches with the same phone are one Provider; one with the phone of an existing
   Provider enriches it. Statuses `02`, `03` and `04` are
   admitted with their real code and no active condition assumed. A new establishment
   with status `08` or `01` creates no Provider, and cities that are not activated
   are not discovered.
2. Leading-zero and alphanumeric CNPJs survive parsing, join, storage and replay;
   repeated ingestion keeps the same Provider IDs.
3. Configuration changes apply without restart; DISABLED and DRAINING follow the
   admission and archive/page-boundary rules; write-batch changes preserve progress.
4. Cursors cover several full batches and a final partial batch without truncation.
5. Replay never undoes a later update.
6. Same-origin replacement clears removed optional values and preserves other
   origins; phones and emails stay unverified
   candidates and no Contact is created; phone normalization follows the rule above.
7. Workspace join covers every branch across pages; canonical profiles change only
   after validated scans; a lost workspace fails the run explicitly; cleanup
   deletes the CNPJ workspace indices.
8. Interrupted ZIPs, crashes between write and checkpoint, partial groups and
   dependency outages recover or fail without false completion or duplicates.
9. A completion receipt prevents a repeated download after execution records are
   removed; concurrent replicas never commit conflicting imports.
10. A Case for a city that is not yet activated activates it without waiting: the
    city's establishments then appear in the catalog under the same identity rules,
    a later search finds them, and the city is kept up to date like the
    initial ones. Activating the same city twice loads it once.

## Non-goals

Contacting, reserving or resolving, owned by
[Provider Contact](../../jarvix-assistant/docs/product/provider-contact.spec.md); new
ingestion sources; Staff routing; new tables, indexes, taxonomy or embeddings; a geocoder or
postal-code lookup; exhaustive-absence claims.

- **Google Places:** ingestion or bulk import of Places; reviews, photos and other content; paid
  usage; web search; showing Places content to the user; automatic discovery outside a Case.
- **CNPJ:** contact qualification and outreach; WhatsApp verification; Services or Service
  assignment; Google Places; embeddings; search endpoints; a separate ingestion engine, broker,
  runtime or management API; CNPJ-specific tables.

## References

- [Places fields](https://docs.overturemaps.org/schema/reference/places/place/)
- [Official taxonomy and CSV](https://docs.overturemaps.org/guides/places/taxonomy-explorer/)
- [Catalog and file access](https://docs.overturemaps.org/getting-data/cloud-sources/)
- [GERS matching tutorial](https://docs.overturemaps.org/gers/gers-tutorial/)
- [Bridge files](https://docs.overturemaps.org/gers/bridge-files/)
- [Changelog](https://docs.overturemaps.org/gers/changelog/)
- [Mutable GERS registry](https://docs.overturemaps.org/gers/registry/)

[Provider Data Sources Research](../../jarvix-assistant/docs/research/provider-data-sources.research.md)
records source samples and the entity-resolution investigation.
