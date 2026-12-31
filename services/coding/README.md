# Coding

The line of the pieces of work that need a computer of their own, and the count of how long each computer ran. This is
the first part of the service: it has no command to run yet.

## The line

- A request enters with an id chosen by whoever asks, so that asking again counts once. The schema `services_coding`
  holds only ids, times, limits and states, never what was asked.
- **Places.** At most `CODING_PLACES` run at once, over every pod. The tenants are served in turns: the next place goes
  to the one that was served longest ago. None goes above its most, and a person has one piece of work at a time.
- **Waiting.** A pod looks at the line when a request comes in, when a place is freed, and every 2 seconds in case a
  notice was lost. A request that waits longer than `CODING_LONGEST_WAIT_MINUTES` ends without starting.
- **Limits.** Each request keeps the most of its tenant and the time it came with. Its time counts from when its computer
  starts. The limit of money is the Runtime's, which stops at it, so it is not kept here.
- **Machine time** goes from the start of the computer to its end, by the database's clock, rounded up to a second. The
  time in the line does not count. A computer says that it is alive every 30 seconds; after 90 without a sign it is taken
  as dead, and is counted only until the last one. One that has not started has 300 seconds to do so.

## Settings

They are the `Coding` block of [`.env.example`](../../.env.example).

## Test

`pnpm exec vitest run --config config/typescript/vitest.config.ts --project coding-unit` at the root needs nothing. The
`coding` project starts a PostgreSQL of its own, so it needs a Docker.
