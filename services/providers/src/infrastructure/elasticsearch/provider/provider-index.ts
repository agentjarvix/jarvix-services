import { z } from "zod";
import template from "./provider-template.json" with { type: "json" };

export const providerIndexVersion = 1;

/** The prefix a deployment or a test run gives every index, alias and template; empty for the production names. */
const IndexPrefixSchema = z.string().regex(/^[a-z][a-z0-9-]{0,30}-$/u).optional();

/** The Provider index of a run: the alias readers use, the concrete index and its template. */
export function providerIndex(prefix?: string)
{
  const valid = IndexPrefixSchema.parse(prefix) ?? "";
  const alias = `${valid}providers`;
  const name = `${alias}-v${String(providerIndexVersion)}`;
  return {
    alias,
    name,
    template: {
      ...template,
      index_patterns: [name],
      template: { ...template.template, aliases: { [alias]: {} } },
    },
  };
}
