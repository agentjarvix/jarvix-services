import type { PlatformCaller, ServiceCaller } from "@agentjarvix/sdk/access";
import type { ReminderScope } from "../../domain/repositories/reminder/i-reminder-repository.ts";

/**
 * A caller that names its customer. Reminders are kept with the customer next to the agent, so a call that names none
 * is refused: the agent's id is never read in its place.
 */
export interface CustomerCaller extends ServiceCaller
{
  readonly tenantId: string;
}

/** As `CustomerCaller`, for the platform's own path, where the agent may be missing: the call is for the whole customer. */
export interface PlatformCustomerCaller extends PlatformCaller
{
  readonly tenantId: string;
}

/** The caller with its customer, or undefined when the call names none. */
export function withCustomer(caller: PlatformCaller): PlatformCustomerCaller | undefined
{
  return caller.tenantId === undefined ? undefined : { ...caller, tenantId: caller.tenantId };
}

/** The caller with its agent. Every platform tool but the one that erases the customer is for one agent, and a call that names none cannot say which. */
export function withAgent(caller: PlatformCustomerCaller): CustomerCaller
{
  const { agentId } = caller;
  if (agentId === undefined) throw new Error("The call must name the agent");
  return { ...caller, agentId };
}

/** What a call's reminders are kept by: its platform, its customer and its agent. */
export function scopeOf(caller: CustomerCaller): ReminderScope
{
  return { platformId: caller.platformId, tenantId: caller.tenantId, agentId: caller.agentId };
}
