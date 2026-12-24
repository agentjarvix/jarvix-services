---
id: b1aa5084-7fe7-40ab-85f5-9a9eb2456c69
title: Jarvix Services
status: draft
---
# Jarvix Services

## Purpose and authority

The services that bring subjects, such as cities, providers, reminders and finances. Each
one offers its functions through MCP to the agents and applications that need them.

This document holds only what the user decided and what is still open. No agent
decides anything here: agents bring facts, options and recommendations.

Jarvix Envoy, `jarvix-envoy/docs/jarvix-envoy.spec.md`, owns how to deal with people. These
services own subjects: their data, rules and functions.

## Decided

- They are separate from Jarvix Assistant and from Jarvix Envoy. They have no agent, and
  talking with people belongs to Envoy. So does understanding what people say, such as a
  task that a group agreed on: Envoy understands it and calls the service to keep it.
- Each service offers its functions through MCP to the agents that need them. Examples:
- The world's cities are a service of their own, `cities-of-world`. It keeps the load of
  the cities, and it answers which city a name refers to for whoever asks, such as Jarvix
  Assistant when a person says where they live.
- The providers service depends on `cities-of-world`. The provider catalog and its
  ingestion, which belong to the current Jarvix, go to it: Overture's businesses and the
  companies of the Receita, which stay off.
- The providers service also takes the whole search, as in the current Jarvix: the
  catalog, Google Places and the web, joined in one answer, with the monthly limit of the
  free usage. The application says in which cities to search.
- A person's history with a provider, and the providers that person no longer wants, are
  kept in the service, separated by tenant.
- What one application learns about a provider helps the others, as it does between
  people in the current Jarvix. A provider that closed, or whose number is wrong, leaves
  everyone's search. The count of cases that went well or badly breaks ties for everyone,
  and never says whose they were. The rest of a history with a provider is private.
- Each service evolves on its own. It has its own data, tests, version and deploy, and it
  asks another one only through that one's functions. All of them live in one repository.
- Code that two services share, such as the reader of Overture's files, goes into
  `jarvix-sdk`. This repository has no library of its own.
- An application, or another service, enters with an access issued by the same external
  provider that Envoy uses. The service only checks it, by the open standards. In our
  deploy it is Keycloak, with the realm `jarvix`.
- Every service is multi-tenant from its first version. It is a premise, and a condition
  for a service of the community to enter the repository.
- The services are for any agent or application, and not only for our products. An
  application with no agent may use one as a module.
- They are offered in two ways: as infrastructure that we run, and as open source that
  anyone runs on their own server. Both are the same, and nothing exists only in what we
  run.
- Each request says the tenant. The service keeps the data of each tenant under the
  application that asked, so an application never reaches the data of another one. When
  Envoy asks on behalf of an application, it says which one, and a service accepts that
  only from the callers it was set to trust.
- A service knows the tenant and the person by the application's own ids, so its data and
  its notices are the same with or without Envoy. A person to whom the application gave no
  id is known by Envoy's. If the application gives them one later, what the service kept
  before stays under the earlier id.
- An application reaches only the services that the external provider allows it to. The
  application itself decides which of its tenants use each one. Without a choice, all of
  them do.
- For now, services have no screens, only MCP. One may have screens later, and an
  application must be able to embed them in its own.
- Each service chooses its own technology. The ones that come from the current Jarvix keep
  its standard, with PostgreSQL and Elasticsearch.
- The cities and the provider catalog of today are copied, not loaded again, because the
  index changes. The current Jarvix keeps its own until production changes. The copy is
  brought up to date on that day, and the old one is deleted after the new one works.
- The current Jarvix's ingester ends when production changes. Each of its loads becomes
  part of the service that owns the data, and still runs apart from the process that
  answers requests.
- The current Jarvix serves people until Envoy's proofs pass. Then production changes all
  at once.
- One agent is responsible for all the services, starting with cities and providers. They
  are built now, at the same time as Envoy. What the current Jarvix does in cities,
  providers and reminders moves before Envoy's proofs.
- Reminders come here as they were built in the current Jarvix. Envoy reminds someone
  only when this capability is turned on for it.
- Routines, such as a summary every Monday, belong to the reminders service.
- When something happens in a service, such as a reminder that is due or a routine whose
  time has come, it tells the application, and the application asks Envoy to talk to the
  person. The notice is signed and repeated in the same format as Envoy's. So a service
  works for any application, even one that does not use Envoy, and never speaks on behalf
  of a customer by itself.
- Charging, generating a Pix and confirming a payment belong to the finances service or
  to the application, never to Envoy. For now they stay in the application.
- The finances service comes after the MCP door, the access check and the move of
  reminders. Its first version only keeps control of the money, as in
  `docs/finances.spec.md`. Production does not wait for it to change.
- Their code lives in a repository of its own, `jarvix-services`. It is open to pull
  requests, as `jarvix-capabilities` is. It starts private and opens together with Envoy,
  under the same license.
- What works in the current Jarvix is copied, with its tests. Services that do not depend
  on each other are built at the same time.

## Decisions to make

- Other services of the first version, besides cities, providers, reminders and finances.
- Where each service runs in production, before its first deploy.
- What the services need to be offered as infrastructure to others, such as signing up,
  charging and availability, before they open to them.

## Verified facts

They limit the options. They are not decisions. Checked in December 2026.

- The current Jarvix has Reminders and Provider Search done. Their specifications are
  `docs/reminders.spec.md` and the ones in `docs/providers`. Reminders already has lists,
  assignees, due dates, alerts and recurrence.
- Finances, `docs/finances.spec.md`, is specified and marked ready. No finance code was
  found in the agent or in the SDK.
- The provider catalog is loaded by a service of its own, `microservices/ingester`.
- No MCP server was found in the code of the agent, the ingester or the SDK.
- A provider's profile exists only in Elasticsearch. PostgreSQL keeps its identity keys
  and the cities. None of them has an owner. The history with a provider belongs to a
  person's or a Group's Cases.
- The cities are used outside the search for providers: for where a person lives and for
  the city of a Case.
- The loads and the search for providers and cities use no model. Reminders use one only
  to understand a message.
- Google Places is limited to its free usage, 1,000 requests a month in total.
- There are no ratings of providers. The ranking reads a count of community
  recommendations that nothing writes.
- On 2026-12-24 the catalog in production had 4.1 million providers and took 5.7 GB. Part
  of it came from searches and from contacts, so loading Overture again would not bring
  everything back.
- MCP Apps is an official extension of MCP. A server offers a screen, and the application
  that uses it shows the screen embedded and isolated. It was read about and not tested.
