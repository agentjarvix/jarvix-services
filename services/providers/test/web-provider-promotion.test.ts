import { expect, it, vi } from "vitest";
import type { ProviderSourceWriter } from "../src/application/providers/provider-write-contract.ts";
import {
  WebProviderPromoter,
  webProviderWriteRequest,
  webSourceSystem,
} from "../src/application/providers/web-provider-promotion.ts";
import { WebCandidateRefused } from "../src/domain/exceptions/provider/web-candidate-refused.ts";
import type {
  IWebCandidates,
  KeptWebCandidate,
} from "../src/domain/repositories/provider/i-web-candidates.ts";

const scope = { applicationId: "app", tenantId: "tenant" };
const kept: KeptWebCandidate = {
  id: "0199d000-0000-7000-8000-000000000001",
  url: "https://lima.example/contato",
  phone: "+5545999991234",
  title: "Lima Encanador",
  excerpt: "Encanador 24 horas em Foz do Iguaçu",
  observedAt: "2026-12-24T10:00:00.000Z",
};

function fixture()
{
  const take = vi.fn<IWebCandidates["take"]>((_scope, id) => Promise.resolve(id === kept.id ? kept : null));
  const write = vi.fn<ProviderSourceWriter["write"]>().mockResolvedValue([]);
  const promoter = new WebProviderPromoter({ keep: vi.fn(), take }, { write });
  return { promoter, take, write };
}

it("writes the source from the kept page, the telephone and the title, with the run's category and city", () =>
{
  const request = webProviderWriteRequest(kept, {
    id: kept.id,
    category: "Encanador",
    city: "Foz do Iguaçu",
  });
  const contribution = request.contribution;
  expect(request.identifier.system).toBe(webSourceSystem);
  expect(contribution.links?.map(({ url }) => url)).toEqual([kept.url]);
  expect(contribution.contactCandidates?.map(({ value }) => value)).toEqual([kept.phone]);
  expect(contribution.names?.map(({ value }) => value)).toEqual([kept.title]);
  expect(contribution.classifications?.map(({ code }) => code)).toEqual(["Encanador"]);
  expect(contribution.locations?.map(({ city }) => city)).toEqual(["Foz do Iguaçu"]);
  expect(contribution.sources.map(({ observedAt }) => observedAt)).toEqual([kept.observedAt]);
  // The same page and telephone are the same source record, so a second promotion merges.
  expect(webProviderWriteRequest(kept, { id: kept.id }).identifier).toEqual(request.identifier);
});

it("writes a city or a category only when the page's title or excerpt states it, and still promotes", () =>
{
  const mentioned = webProviderWriteRequest(kept, {
    id: kept.id,
    category: "Encanador",
    city: "Foz do Iguaçu",
  });
  expect(mentioned.contribution.classifications?.map(({ code }) => code)).toEqual(["Encanador"]);
  expect(mentioned.contribution.locations?.map(({ city }) => city)).toEqual(["Foz do Iguaçu"]);
  const notMentioned = webProviderWriteRequest(kept, {
    id: kept.id,
    category: "eletricista",
    city: "Curitiba",
  });
  expect(notMentioned.contribution.classifications).toBeUndefined();
  expect(notMentioned.contribution.locations).toBeUndefined();
  expect(notMentioned.contribution.names?.map(({ value }) => value)).toEqual([kept.title]);
  // Each field is judged alone.
  const mixed = webProviderWriteRequest(kept, {
    id: kept.id,
    category: "eletricista",
    city: "Foz do Iguaçu",
  });
  expect(mixed.contribution.classifications).toBeUndefined();
  expect(mixed.contribution.locations?.map(({ city }) => city)).toEqual(["Foz do Iguaçu"]);
});

it("refuses an id that was never returned or has expired, and writes nothing", async () =>
{
  const { promoter, write } = fixture();
  await expect(promoter.promote(scope, { id: "0199d000-0000-7000-8000-0000000000ff" })).rejects.toMatchObject(
    {
      reason: "UNKNOWN_OR_EXPIRED",
    },
  );
  expect(write).not.toHaveBeenCalled();
});

it("refuses a page the writer refuses", async () =>
{
  const { promoter, write } = fixture();
  write.mockResolvedValue([{
    refusal: { reason: "NO_USABLE_PHONE", identifier: { system: webSourceSystem, value: "x" } },
  }]);
  await expect(promoter.promote(scope, { id: kept.id })).rejects.toBeInstanceOf(WebCandidateRefused);
});
