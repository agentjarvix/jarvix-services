import type { ProviderIdentifier } from "../../entities/provider/provider-facts.ts";

/** A source cannot be applied under the Provider identity rules. */
export class ProviderSourceRefusal extends Error
{
  constructor(
    readonly reason: "NO_USABLE_PHONE" | "PHONE_IDENTITY_CONFLICT",
    readonly identifier: ProviderIdentifier,
  )
  {
    super(reason);
    this.name = "ProviderSourceRefusal";
  }
}
