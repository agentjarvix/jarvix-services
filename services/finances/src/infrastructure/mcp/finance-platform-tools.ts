import type { McpServer } from "@modelcontextprotocol/server";
import type {
  FinanceCallScope,
  FinanceScope,
  FinanceTenantScope,
} from "../../domain/repositories/finance/i-finance-repository.ts";
import { FinanceErasure } from "../../domain/services/finance/finance-erasure.ts";
import { PlatformFinanceOperations } from "../../domain/services/finance/platform-finance-operations.ts";
import {
  AccountOutputSchema,
  CancelTransactionInputSchema,
  CashbookOutputSchema,
  ChangeSentTransactionInputSchema,
  EraseAgentInputSchema,
  ErasedOutputSchema,
  EraseGroupInputSchema,
  ErasePersonInputSchema,
  RefundTransactionInputSchema,
  SaveAgentAccountInputSchema,
  SaveAgentCashbookInputSchema,
  SendTransactionInputSchema,
  SentTransactionOutputSchema,
  TransactionOutputSchema,
} from "./finance-tool-schemas.ts";
import type { FinanceToolDependencies } from "./finance-tools.ts";
import { accountView, answered, cashbookView, cents, transactionView } from "./finance-views.ts";
import { sized } from "./tool-result-size.ts";

/**
 * The tools only the platform calls, at /mcp/platform, to write in the agent's own cashbook on nobody's behalf. No
 * model is offered them, and they reach no cashbook of a person or of a group.
 */
export function registerPlatformFinanceTools(
  server: McpServer,
  caller: FinanceCallScope,
  dependencies: FinanceToolDependencies,
): void
{
  // The customer as a whole, for the one tool that erases everything it kept, whichever agent kept it.
  const tenant: FinanceTenantScope = { platformId: caller.platformId, tenantId: caller.tenantId };
  // Every other tool is for one agent, and a call that names none cannot say which.
  const agentScope = (): FinanceScope =>
  {
    if (caller.agentId === undefined) throw new Error("The call must name the agent");
    return { ...tenant, agentId: caller.agentId };
  };
  const { repository, log, storage } = dependencies;
  const operations = new PlatformFinanceOperations(repository);
  const erasure = new FinanceErasure(repository, storage);

  server.registerTool("save_agent_cashbook", {
    description: "Open the agent's own cashbook in one currency, or get the one that already has that name.",
    inputSchema: SaveAgentCashbookInputSchema,
    outputSchema: CashbookOutputSchema,
  }, (input) =>
    sized(log, "save_agent_cashbook", async () => ({
      cashbook: cashbookView(await operations.saveCashbook(agentScope(), input.name, input.currency)),
    })));

  server.registerTool("save_agent_account", {
    description:
      "Create an account or a category in the agent's cashbook, or get the one that already has that name. For a card, give its closing and due days.",
    inputSchema: SaveAgentAccountInputSchema,
    outputSchema: AccountOutputSchema,
  }, (input) =>
    sized(log, "save_agent_account", async () =>
      answered(
        await operations.saveAccount(agentScope(), {
          cashbookId: input.cashbookId,
          name: input.name,
          kind: input.kind,
          ...(input.parentAccountId == null ? {} : { parentAccountId: input.parentAccountId }),
          ...(input.cardClosingDay == null ? {} : { cardClosingDay: input.cardClosingDay }),
          ...(input.cardDueDay == null ? {} : { cardDueDay: input.cardDueDay }),
        }),
        (account) => ({ account: accountView(account) }),
      )));

  server.registerTool("send_transaction", {
    description:
      "Record a payment the platform received or made in the agent's cashbook. It carries the platform's own id: sent twice, it is one transaction, and created says whether this call made it.",
    inputSchema: SendTransactionInputSchema,
    outputSchema: SentTransactionOutputSchema,
  }, (input) =>
    sized(log, "send_transaction", async () =>
      answered(
        await operations.send(agentScope(), {
          externalId: input.externalId,
          cashbookId: input.cashbookId,
          date: input.date,
          amountCents: cents(input.amount),
          fromAccountId: input.fromAccountId,
          toAccountId: input.toAccountId,
          description: input.description ?? "",
          tags: input.tags ?? [],
        }),
        ({ transaction, created }) => ({ transaction: transactionView(transaction), created }),
      )));

  server.registerTool(
    "cancel_transaction",
    {
      description:
        "A payment recorded by mistake: it is cancelled and counts in no balance, as if it had never come in. Cancelling it again changes nothing.",
      inputSchema: CancelTransactionInputSchema,
      outputSchema: TransactionOutputSchema,
    },
    (input) =>
      sized(
        log,
        "cancel_transaction",
        async () =>
          answered(await operations.cancel(agentScope(), input.externalId), (transaction) => ({
            transaction: transactionView(transaction),
          })),
      ),
  );

  server.registerTool("refund_transaction", {
    description:
      "A refund or a dispute: a new transaction on the day the money went back, linked to the original and for the amount returned. The original stays as it was, so the month it was paid in does not change. Sent again with the same refund id, it is one refund.",
    inputSchema: RefundTransactionInputSchema,
    outputSchema: SentTransactionOutputSchema,
  }, (input) =>
    sized(log, "refund_transaction", async () =>
      answered(
        await operations.refund(agentScope(), {
          originalExternalId: input.originalExternalId,
          externalId: input.externalId,
          date: input.date,
          amountCents: cents(input.amount),
          description: input.description ?? "",
        }),
        ({ transaction, created }) => ({ transaction: transactionView(transaction), created }),
      )));

  server.registerTool("change_sent_transaction", {
    description: "Change the amount or the date of a transaction the platform sent. A person cannot.",
    inputSchema: ChangeSentTransactionInputSchema,
    outputSchema: TransactionOutputSchema,
  }, (input) =>
    sized(log, "change_sent_transaction", async () =>
      answered(
        await operations.change(agentScope(), input.externalId, {
          ...(input.date == null ? {} : { date: input.date }),
          ...(input.amount == null ? {} : { amountCents: cents(input.amount) }),
        }),
        (transaction) => ({ transaction: transactionView(transaction) }),
      )));

  server.registerTool(
    "erase_person",
    {
      description:
        "A person was erased: their own cashbooks leave with their receipts, and in a group's cashbooks and the agent's the transactions stay, without who told them.",
      inputSchema: ErasePersonInputSchema,
      outputSchema: ErasedOutputSchema,
    },
    (input) =>
      sized(log, "erase_person", async () => ({
        receiptsErased: await erasure.erasePerson(agentScope(), input.personId),
      })),
  );

  server.registerTool(
    "erase_group",
    {
      description: "A group was erased: its cashbooks leave, with their receipts.",
      inputSchema: EraseGroupInputSchema,
      outputSchema: ErasedOutputSchema,
    },
    (input) =>
      sized(log, "erase_group", async () => ({
        receiptsErased: await erasure.eraseGroup(agentScope(), input.groupId),
      })),
  );

  server.registerTool(
    "erase_agent",
    {
      description:
        "The agent was erased: every cashbook it has leaves, with the accounts, transactions and receipts in them. Erasing it again changes nothing.",
      inputSchema: EraseAgentInputSchema,
      outputSchema: ErasedOutputSchema,
    },
    () =>
      sized(log, "erase_agent", async () => ({
        receiptsErased: await erasure.eraseAgent(agentScope()),
      })),
  );

  server.registerTool(
    "erase_tenant",
    {
      description:
        "The last agent of the customer was erased: every cashbook of the customer leaves, whichever agent kept it, with the accounts, transactions and receipts in them. Erasing it again changes nothing.",
      inputSchema: EraseAgentInputSchema,
      outputSchema: ErasedOutputSchema,
    },
    () =>
      sized(log, "erase_tenant", async () => ({
        receiptsErased: await erasure.eraseTenant(tenant),
      })),
  );
}
