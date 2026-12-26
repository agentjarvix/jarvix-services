# Jarvix Services — Vision

> Why Jarvix Services exist, for whom, what they promise and how success is judged. The
> decisions and the rules belong to their [Specification](jarvix-services.spec.md).

## Purpose

Jarvix Services are ready subjects that any agent or application can plug in, instead of
writing them again.

A reminder, a catalog of providers, the cities of the world or the money of a household
look simple until someone builds them well. Each one has data to keep, rules to respect and
exceptions that only appear with use. A service takes care of one of them completely, and
offers it to whoever needs it.

## What a service is

A service is a small application about one subject. It has its own data, rules, tests and
version, and it runs by itself.

- It offers its functions through MCP, so an agent finds and uses them as its own tools.
- It serves many customers at the same time, and keeps the data of each one apart.
- It tells the application when something happens, such as a reminder that is due.
- It has no agent and does not talk with people. Whoever uses it decides what to say, and
  how.

The first ones come from what Jarvix already does: cities, providers and reminders. Finances
come next.

## For whom

- **Who builds an agent** plugs a service into the harness they already have, whichever it
  is, and the agent gains a subject. Nothing of the harness is rewritten.
- **Who builds an application** uses a service as one of its modules, even with no agent at
  all.
- **Jarvix Assistant and the products that use Runtime** use the same services, in the same
  way as everyone else.
- **Who knows a subject well** contributes a service, or improves one.

## How they are offered

- **As infrastructure, ready to use.** We run the services. Who needs a subject connects to
  it, with no database, load or update to take care of.
- **As open source.** Anyone can run a service on their own server, with their own
  configuration.

Both are the same services, with nothing held back. Who uses them takes only the ones they
need, and none of them requires Runtime.

## Many customers from the first day

Being multi-tenant is a premise of every service, and not something to add later. A service
is born knowing which application asks, and for which of its customers.

- What belongs to one customer never reaches another.
- What is true about the world can help everyone, such as a provider that closed or a
  telephone that is wrong. It never says whose experience it came from.

It is what allows the same service to be offered as infrastructure to many, and not
installed again for each one.

## What it is, and what it is not

- **A service brings a subject.** What the agent knows how to do, such as insisting or
  negotiating, is a capability of Runtime. Those of the community live in the `jarvix-capabilities`
  repository.
- **It is a small application, not a library.** Who uses it does not carry its code or its
  data.
- **It may have screens one day,** and then an application can show them inside its own.
- **It is not a part of Jarvix that others borrow.** It is made for anyone, and Jarvix is one
  of those who use it.

## A community that takes care of them

The services are open and grow with who uses them. Anyone can propose a new service, or
correct and improve one, with a pull request. One place for all of them means that a good
solution for a subject is improved by many, instead of being written again by each one.

## Principles

- **One subject, taken care of completely:** a service does one thing, including its
  exceptions.
- **Multi-tenant, always:** a service that serves only one customer is not ready.
- **Independent:** each one evolves, is published and can be replaced without the others. When
  one needs another, it asks, as any application would.
- **At home in any harness:** open standards, and nothing that only works with our products.
- **The person belongs to the application:** a service keeps what its subject needs, and
  nothing more about anyone.

## How success is judged

- An agent that we did not build uses a service without a change in the service.
- An application without an agent uses one as a module.
- A new customer comes in without a new installation.
- Someone outside our team contributes a service, or runs one, without our help.
