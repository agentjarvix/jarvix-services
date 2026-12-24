import { expect, it, vi } from "vitest";
import { OvertureSource } from "../src/infrastructure/overture/overture-source.ts";

it("cancels an in-flight release catalog request during Places preparation", async () =>
{
  const controller = new AbortController();
  let observed: AbortSignal | null | undefined;
  const request = vi.fn<typeof fetch>((_input, options) =>
  {
    observed = options?.signal;
    return new Promise<Response>((_resolve, reject) =>
    {
      observed?.addEventListener("abort", () => reject(new Error("deadline")), { once: true });
    });
  });
  const source = new OvertureSource(request);
  const result = source.preparePlaces(
    "https://example.invalid/catalog.json",
    "2026-09-23.1",
    controller.signal,
  );
  const failure = expect(result).rejects.toThrow("deadline");
  controller.abort(new Error("deadline"));
  await failure;
  expect(observed?.aborted).toBe(true);
  expect(request).toHaveBeenCalledTimes(1);
});
