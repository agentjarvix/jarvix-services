import type { ServiceCaller } from "@agentjarvix/sdk/access";

/**
 * A caller that names its customer. Reminders are kept with the customer next to the agent, so a call that names none
 * is refused: the agent's id is never read in its place.
 */
export interface CustomerCaller extends ServiceCaller
{
  readonly tenantId: string;
}

/** The caller with its customer, or undefined when the call names none. */
export function withCustomer(caller: ServiceCaller): CustomerCaller | undefined
{
  return caller.tenantId === undefined ? undefined : { ...caller, tenantId: caller.tenantId };
}
