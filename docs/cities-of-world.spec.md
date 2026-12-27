---
id: 9acd42f4-c315-43b0-b215-cbf8d9f748cf
title: Cities of World
status: in_progress
---
# Cities of World

## Purpose and authority

Keeps the cities of the world, with their borders, and answers which city a name refers to.

The rules that all the services share, such as access and tenants, are in
[Jarvix Services](jarvix-services.spec.md). Only the user decides.

## Decided

- The world's cities are a service of their own, `cities-of-world`. It keeps the load of
  the cities, and it answers which city a name refers to for whoever asks, such as Jarvix
  Assistant when a person says where they live.

## What it answers

Copied from the current Jarvix. The number is the one of the
[Parity list](../../jarvix-runtime/docs/parity.md).

- The cities that a name may mean: none, one or several. It never picks one by itself. The
  state and the country may be given to narrow it. (PROV-011)
  - The exact name comes first, and then the ones that start with it, each with its state.
    It gives at most ten and says when more fit, so that the person narrows it first. (ING-026)
  - The state of a Brazilian city may be given by its name or by its abbreviation, such as
    `SP`. (ING-026)
  - This is the only question that the agent may ask, because the person talks about it. The border,
    the neighbors and reading many cities at once are for the applications and the other services,
    and the agent doesn't see them.
- The border of a city, when it is known.
- The neighboring cities: the ones of the same country that share a stretch of border. A single
  point that touches does not count, and a city without a known border has no neighbors.
  Providers asks for them when the person agrees to a wider search. (PROV-018)

## The load

- The cities are Overture's localities on land, plus Brasília, with their borders. They are
  loaded again whenever Overture publishes a new release, and only what changed is written.
  (ING-025)
- A city keeps its identity from one release to the next. One that leaves the release leaves the
  search, and can still be read where it is referenced. (ING-025)
- Brazilian cities have their IBGE code. When two codes conflict, none is applied. (ING-025)

## What belongs to others

- Whether to search the neighboring cities, and asking for it, belong to who uses the service,
  as in [Providers](providers.spec.md#geography).
- Asking the person which city is right belongs to who talks with them.
