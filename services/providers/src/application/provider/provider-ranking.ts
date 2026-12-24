import type {
  ProviderAnonymousCaseHistory,
  ProviderCaseHistoryContribution,
  ProviderContactSummary,
} from "../../domain/repositories/provider/provider-operations.ts";
export type {
  ProviderAnonymousCaseHistory,
  ProviderCaseHistoryContribution,
} from "../../domain/repositories/provider/provider-operations.ts";

/**
 * The requester's own and the Case audience's Groups' history of a Provider: +1 for each Case it resolved, -1 for each
 * it failed, +1 for each Case that selected it without a decisive outcome and +1 for each Case contact it replied to.
 */
export function providerCaseHistoryScore(cases: readonly ProviderCaseHistoryContribution[]): number
{
  return cases.reduce((score, { outcome, selected, contact }) =>
  {
    const outcomeScore = outcome?.result === "RESOLVED"
      ? 1
      : outcome?.result === "FAILED"
      ? -1
      : outcome === undefined && selected
      ? 1
      : 0;
    return score + outcomeScore + (contact?.replied === true ? 1 : 0);
  }, 0);
}

/** What Cases outside the requester's audience say of a Provider; it only breaks a tie of the own history. */
export function providerAnonymousBalance(anonymous: ProviderAnonymousCaseHistory | undefined): number
{
  return anonymous === undefined ? 0 : anonymous.resolved - anonymous.failed;
}

/**
 * What the Provider's answers to authorized contacts add up to, for the model to weigh: how many Cases contacted it,
 * how many it replied to and the median minutes of its first reply.
 */
export function providerContactSummary(
  cases: readonly ProviderCaseHistoryContribution[],
): ProviderContactSummary | undefined
{
  const contacts = cases.filter(({ contact }) => contact !== undefined).map(({ contact }) => contact);
  if (contacts.length === 0) return undefined;
  const minutes = contacts.flatMap((contact) =>
    contact?.replied === true && contact.firstReplyMinutes !== undefined
      ? [contact.firstReplyMinutes]
      : []
  ).sort((first, second) => first - second);
  const median = minutes[Math.floor((minutes.length - 1) / 2)];
  return {
    contacted: contacts.length,
    replied: minutes.length,
    ...(median === undefined ? {} : { medianFirstReplyMinutes: median }),
  };
}
