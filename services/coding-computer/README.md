# Coding computer

The program inside the isolated computer that the [Coding service](../coding/README.md) starts for each piece of work,
and the image that it runs from. It does one piece of work and ends.

1. It waits until the network rule holds: the service answers on `CODING_DOOR_URL`, and `CODING_CLOSED_URL` can't be
   reached, three times in a row. Nothing starts before that.
2. It brings the task, the files that came with it, the person's own files and the last conversation.
3. Codex works on the files. Its calls to the model go to the service too, with the token of this work
   (`CODING_WORK_TOKEN`). There is no other credential here.
4. It says that it is alive every 30 seconds, and stops when the service says so.
5. It gives back what is in `outputs/`, keeps what changed for the person's next work, and ends.

It needs `/tmp` to write to, and nothing else: run it with a read-only filesystem, as a non-root user.

`pnpm exec vitest run --config config/typescript/vitest.config.ts --project coding-computer` runs the real Codex against
a model that is only the test: it needs no account and calls nobody.
