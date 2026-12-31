# Coding

Runs pieces of work that need a computer of their own: it keeps their line, starts an isolated computer for each one,
keeps the files, and gives the result back to the Runtime. `pnpm start serve` runs it, in any number of pods.

## A piece of work

1. The Runtime brings each file and then gives the work, on the port `CODING_PORT`:
   `PUT /works/{workId}/files/{name}` and `POST /works/{workId}`.
2. When it gets a place, the service asks the Runtime for a token that is good for that work alone, and starts a pod
   with it. The database keeps only the hash of the token.
3. The pod calls the service on the port `CODING_COMPUTER_PORT`, the only address that it reaches: for its task and its
   files, to say that it is alive, to call the model and to give the result. The calls to the model go on to the Runtime,
   which holds the credential and stops at the limit of money. The token already says whose work it is.
4. When the work ends, the pod is taken away and the result goes to the Runtime, again until it answers. The Runtime
   takes each file with `GET /works/{workId}/files/{name}`.

When it asks for the token and gives the result, the service names the platform, the tenant and the agent that the
work came with, in `x-jarvix-platform`, `x-jarvix-tenant` and `x-jarvix-agent`, percent-encoded. With any other, or with none, the Runtime answers
`404 unknown_work`, as for a work that does not exist.

`POST /erase-person` answers only when the person has no pod, no place in the line and no file.
`POST /erase-agent` has no body: the three headers say which agent. It answers `204` only when the agent has no pod, no row
and no file, of anybody, and its machine time goes too, so whoever needs that reads `GET /usage` before. Any other answer
means that something may be left, and both may be asked for again. The platform stops giving the agent work before it asks.
`GET /usage` gives the
machine time of a platform, and says the tenant and the agent of each one. A call needs the three headers, except
`GET /usage`, which needs only the platform.

## The files

They are in the object storage, under the platform, the tenant, the agent and the person: a platform names
a person within an agent, so the same id with another agent may be somebody else, and is erased apart. What a person's computer had stays for
the next piece of work. All that stays of one person is at most half of `CODING_COMPUTER_FILES_MB`, so that it fits in the next computer. The rule of the bucket deletes each object 30 days after it was last saved: this service has no
job for it, so **the bucket needs that rule**.

## The line

- A request enters with an id chosen by whoever asks, so that asking again counts once. The schema `services_coding`
  holds only ids, times, limits and states, never what was asked.
- **Places.** At most `CODING_PLACES` run at once, over every pod. The tenants are served in turns: the next place goes
  to the one that was served longest ago. None goes above its most, over all of its agents, and a person has one
  piece of work at a time. The same id with another agent is another person.
- **Waiting.** A pod looks at the line when a request comes in, when a place is freed, and every 2 seconds in case a
  notice was lost. A request that waits longer than `CODING_LONGEST_WAIT_MINUTES` ends without starting.
- **Limits.** Each request keeps the most of its tenant and the time it came with. Its time counts from when its computer
  starts. The limit of money is the Runtime's, which stops at it, so it is not kept here.
- **Machine time** goes from the start of the computer to its end, by the database's clock, rounded up to a second. The
  time in the line does not count. A computer says that it is alive every 30 seconds; after 90 without a sign it is taken
  as dead, and is counted only until the last one. One that has not started has 300 seconds to do so.

## Settings

They are the `Coding` block of [`.env.example`](../../.env.example).

With `SENTRY_DSN`, a production image sends its errors to Sentry: their type, where in the code they happened and what was
being done, never what they say nor anything of a call. The same thing failing again within a minute is only logged.

## Test

`pnpm exec vitest run --config config/typescript/vitest.config.ts --project coding-unit` at the root needs nothing.
`test/whole-work.test.ts` has the service and the real program of the computer do whole pieces of work, with a Runtime
and a model that are only the test. The `coding` project starts a PostgreSQL of its own, so it needs a Docker.
