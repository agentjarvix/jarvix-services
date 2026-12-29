import { expect, it } from "vitest";
import {
  webProviderWriteRequest,
  webRecordId,
  webSourceSystem,
} from "../src/application/providers/web-provider-write.ts";

const page = {
  url: "https://lima.example/contato",
  phone: "+5520900000010",
  title: "Lima Encanador",
  city: "Foz do Iguaçu",
  description: "Encanador 24 horas",
  observedAt: "2026-12-24T10:00:00.000Z",
};

it("writes the name, the telephone, the page address, the service description and the city the page states", () =>
{
  const { contribution, identifier } = webProviderWriteRequest(page);
  expect(identifier.system).toBe(webSourceSystem);
  expect(contribution.names?.map(({ value }) => value)).toEqual([page.title]);
  expect(contribution.contactCandidates?.map(({ kind, value }) => [kind, value])).toEqual([[
    "PHONE",
    page.phone,
  ]]);
  expect(contribution.links?.map(({ url }) => url)).toEqual([page.url]);
  expect(contribution.descriptions?.map(({ value }) => value)).toEqual([page.description]);
  expect(contribution.locations?.map(({ city }) => city)).toEqual([page.city]);
  expect(contribution.sources.map(({ observedAt }) => observedAt)).toEqual([page.observedAt]);
});

it("keeps the description under the same source record the eligibility filter looks for", () =>
{
  const { contribution, identifier } = webProviderWriteRequest(page);
  const recordId = webRecordId(page.url, page.phone);
  expect(identifier.value).toBe(recordId);
  expect(contribution.descriptions?.map(({ origin }) => origin)).toEqual([
    { system: webSourceSystem, recordId },
  ]);
  // The same page and telephone are one record, however often a search finds them.
  expect(webProviderWriteRequest(page).identifier).toEqual(identifier);
});
