---
id: b1aa5084-7fe7-40ab-85f5-9a9eb2456c69
title: Jarvix Services
status: in_progress
---
# Jarvix Services

## Purpose and authority

The services that bring subjects, such as cities, providers, reminders and finances. Each
one offers its functions through MCP to the agents and applications that need them.

This document holds only what the user decided and what is still open. No agent
decides anything here: agents bring facts, options and recommendations.

Jarvix Runtime, `jarvix-runtime/docs/jarvix-runtime.spec.md`, owns what the agent knows how to do.
These services own subjects: their data, rules and functions. What was measured before they were
built is in [Verified Facts](research/services-verified-facts.research.md).

## The services

There is one Specification for each service. This one keeps only what is true for all of
them.

| Service | Owns |
| --- | --- |
| [Cities of World](cities-of-world.spec.md) | The cities of the world, their borders, and which one a name refers to. |
| [Providers](providers.spec.md) | The catalog of providers, its loads, the search and the history with each one. |
| [Reminders](reminders.spec.md) | Lists, tasks, reminders and routines of a person or a group. |
| [Finances](finances.spec.md) | Income and expenses in cashbooks. Not built yet. |

## What a service is

- They are separate from Jarvix Assistant and from Jarvix Runtime. They have no agent, and
  talking with people belongs to Runtime. So does understanding what people say, such as a
  task that a group agreed on: Runtime understands it and calls the service to keep it.
- Each service offers its functions through MCP to the agents that need them. Examples:
  a product for hospitals uses providers, and one for gyms uses finances.
- The services are for any agent or application, and not only for our products. An
  application with no agent may use one as a module.
- Each service evolves on its own. It has its own data, tests, version and deploy, and it
  asks another one only through that one's functions. All of them live in one repository.
  - Its data is in a PostgreSQL schema of its own, named after it, such as `services_reminders`.
    Several services may share one database, with any name, and each can also be installed alone.
    None reads another's schema.
- When something happens in a service, such as a reminder that is due or a routine whose
  time has come, it tells the application, and the application asks Runtime to talk to the
  person. The notice is signed and repeated in the same format as Runtime's, and goes only to
  the addresses that Runtime's may go to: public ones through HTTPS, and the exact internal ones
  that whoever runs the server listed. So a service works for any application, even one that does not use Runtime, and never speaks on behalf
  of a customer by itself.
- A file, such as a receipt or a spreadsheet, goes between Runtime and a service without its
  content passing through the model, in both directions. For now, only in a conversation.
- For now, services have no screens, only MCP. One may have screens later, and an
  application must be able to embed them in its own.
- Each service chooses its own technology. The ones that come from the current Jarvix keep
  its standard, with PostgreSQL and Elasticsearch.

## Access and tenants

- An application, or another service, enters with an access issued by the same external
  provider that Runtime uses. The service only checks it, by the open standards. In our
  deploy it is Keycloak, with the realm `jarvix`.
- An application reaches only the services that the external provider allows it to. The
  application itself decides which of its tenants use each one. Without a choice, all of
  them do.
- Every service is multi-tenant from its first version. It is a premise, and a condition
  for a service of the community to enter the repository.
- Each request says the tenant. The service keeps the data of each tenant under the
  application that asked, so an application never reaches the data of another one. When
  Runtime asks on behalf of an application, it says which one, and a service accepts that
  only from the callers it was set to trust.
- A service knows the tenant and the person by the application's own ids, so its data and
  its notices are the same with or without Runtime. A person to whom the application gave no
  id is known by Runtime's. If the application gives them one later, what the service kept
  before stays under the earlier id.
- When a person or a group is erased, the application asks each service that it uses to erase
  them, by every id that the service may know them by. Asking again changes nothing, so the
  application repeats until each one has done it. What leaves is in the Specification of each service.

## Repository and how they are offered

- They are offered in two ways: as infrastructure that we run, and as open source that
  anyone runs on their own server. Both are the same, and nothing exists only in what we
  run.
- Their code lives in a repository of its own, `jarvix-services`. It is open to pull
  requests, as `jarvix-capabilities` is. It starts private and opens together with
  `jarvix-sdk` and `jarvix-capabilities`, under Apache-2.0.
- Code that two services share, such as the reader of Overture's files, goes into
  `jarvix-sdk`. This repository has no library of its own.

## How they are built, and the move from the current Jarvix

- One agent is responsible for all the services, starting with cities and providers. They
  are built now, at the same time as Runtime. What the current Jarvix does in cities,
  providers and reminders moves before Runtime's proofs.
- What works in the current Jarvix is copied, with its tests. Services that do not depend
  on each other are built at the same time.
- The finances service comes after the MCP door, the access check and the move of
  reminders. Its first version only keeps control of the money, as in
  `docs/finances.spec.md`. Production does not wait for it to change.
- The cities and the provider catalog of today are copied, not loaded again, because the
  index changes. The current Jarvix keeps its own until production changes. The copy is
  brought up to date on that day, and the old one is deleted after the new one works.
- The current Jarvix's ingester ends when production changes. Each of its loads becomes
  part of the service that owns the data, and still runs apart from the process that
  answers requests.
- The current Jarvix serves people until the new one is ready. Then production changes all at once,
  without waiting for Runtime's proofs, as the user decided on 2026-12-27.
- What we run stays on the same server as Runtime, with each service apart from the others and in an
  image of its own, so that one is updated or restarted without touching the rest. A service starts
  when an application uses it: cities, providers and reminders on the day production changes, and
  finances later. The user decided it on 2026-12-26.

## Decisions to make

- Other services of the first version, besides cities, providers, reminders and finances.
- What the services need to be offered as infrastructure to others, such as signing up,
  charging and availability, before they open to them.
