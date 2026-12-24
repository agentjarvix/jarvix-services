import { expect, it } from "vitest";
import { assertCopyTargetDiffersFromSource } from "../src/infrastructure/provider-copy/copy-target-guard.ts";

it("refuses the same cluster with the same alias, whatever the spelling of the address", () =>
{
  expect(() => assertCopyTargetDiffersFromSource({ url: "http://es:9200" }, { url: "http://es:9200/" }))
    .toThrow("same index");
  expect(() =>
    assertCopyTargetDiffersFromSource(
      { url: "http://es:9200", indexPrefix: "jarvix-" },
      { url: "http://ES:9200/", indexPrefix: "jarvix-" },
    )
  ).toThrow("same index");
});

it("proceeds with another cluster, or the same cluster with another alias", () =>
{
  expect(() => assertCopyTargetDiffersFromSource({ url: "http://es:9200" }, { url: "http://other:9200" }))
    .not.toThrow();
  expect(() =>
    assertCopyTargetDiffersFromSource(
      { url: "http://es:9200", indexPrefix: "jarvix-" },
      { url: "http://es:9200" },
    )
  ).not.toThrow();
  expect(() =>
    assertCopyTargetDiffersFromSource(
      { url: "http://es:9200" },
      { url: "http://es:9200", indexPrefix: "new-" },
    )
  ).not.toThrow();
});
