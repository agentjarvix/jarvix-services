---
id: e3dc3875-3aba-4bd7-84ed-3aaabba111a3
title: Finances
status: in_progress
---
# Finances

## Purpose and authority

The finances service records the money that comes in and goes out for a Person, a
Group or a tenant, such as a gym. It answers questions about it, summarizes it and
exports it, including for reimbursement. The model follows Bkper: every movement goes
from one finance account to another, and balances are always computed from the
movements. The user never sees accounting terms.

The service keeps the cashbooks, the transactions and the balances, and offers its
functions through MCP. Runtime talks with people: it understands what they say by text,
audio, photo or PDF, asks what is missing and calls the service. An application without
Runtime may use the service too.

[Jarvix Services](jarvix-services.spec.md) owns what every service shares, such as
access, tenants and notices. [Reminders](reminders.spec.md) owns bill reminders and
routines.

The first version only keeps control of the money. It is built after the services' MCP
door, the access check and the move of Reminders, and production does not wait for it to
change from the current Jarvix to Runtime.

## Decided

### Words the user sees

| Model | User sees | Examples |
| --- | --- | --- |
| Cashbook | caixa | caixa da casa, caixa pessoal, caixa da empresa |
| Finance account where money is kept or owed | conta | Nubank, dinheiro, cartão de crédito, cartão da empresa |
| Finance account that classifies income or expense | categoria, entrada or saída | salário, mercado, combustível |
| Debt on a card | fatura | fatura de dezembro |

### Cashbooks

- A Cashbook belongs to a Person, to a Group or to the tenant itself, and has one
  currency. Runtime chooses it by context ("cartão da empresa" goes to the company
  cashbook, "mercado" to the family Group's) and asks only when it is ambiguous.
- A purchase in another currency goes to a Cashbook in that currency; a Person who
  buys in dollars in Paraguay has a dollar cashbook. Money changed between
  currencies leaves one Cashbook and enters the other.

- **The tenant's own Cashbook** opens for a Person only when the application says, in that
  call, that this Person may see and change it. The service keeps no list of these people
  and does not know their roles. In a product for gyms, for example, it may be only the
  manager of the gym, and not the front desk or the manager of the network.
  - The application says it to Runtime too, in its settings, and Runtime repeats it in each call
    that it makes to the service in a private conversation with that Person.
  - Work opened for that Person does not open it, because the work also talks with other
    people.
- The application itself may also write in the tenant's Cashbook, on nobody's behalf.
- In a group's conversation, only that Group's Cashbooks open, because everyone there reads
  the answer. A Person's own Cashbooks and the tenant's open only in private.

### Finance accounts and transactions

- A finance account is a money account (bank, cash, amount to receive), a debt
  account (credit card, loan, amount to pay), an income category or an expense
  category. Categories may have subcategories ("Carro › Combustível").
- A Transaction has a date, an amount, a from-account, a to-account, a description,
  tags and attachments. Examples: salary is income → bank; a card purchase is card →
  expense; paying the card bill is bank → card; a transfer is bank → bank.
- From what the Person says, Runtime fills the accounts using the Cashbook's history
  and asks only when unsure. Until then the Transaction is a draft and counts in no
  balance.
- Accounts and categories are created as needed, with plain names.

### Installments, bills and receipts

- **Installments:** "10x de 300" becomes ten scheduled expenses of 300, one in each
  card bill, so each month shows what is committed.
- **Closing day:** a purchase made until the closing day of the card goes into the bill that
  closes that day, and a later one into the next. Banks differ about the closing day itself,
  so what the Person or the PDF of the bill says wins.
- **Bills:** a bill with a due date ("condomínio de 800 vence dia 10") becomes a
  scheduled expense and gets a [Reminder](reminders.spec.md) before it is due. When
  the Person says it was paid, it becomes a recorded expense.
- **Receipts:** a receipt or invoice photo is read for amount, date and merchant,
  confirmed when unsure, and kept on the Transaction. The service keeps its own copy, so
  the receipt lasts as long as the Transaction. The file is kept outside the database, as in
  Runtime and in Jarvix, in a storage that only this service uses and whose address is
  configurable.
- A photo sent in a Group is attached only to that Group's Cashbooks, because a Group's file
  is never sent in a private chat.

### Transactions sent by an application

- An application may send its own Transactions to the tenant's Cashbook, such as each
  payment that a product for gyms receives for one of them. Each one carries the application's own id,
  and sending it again does not duplicate it.
- **A payment recorded by mistake:** its Transaction is cancelled and counts in no balance,
  because the money never came in.
- **Money that came in and went back,** by a refund or a dispute, whole or in part: it is a
  new Transaction, going out on the day it went back, with the amount returned and linked
  to the original. The original does not change, so a past month keeps its total.
- A Person may change the category of these Transactions. Their amount and date change only
  through the application, so that the two never disagree.

### Card bill in PDF

- A Person sends the PDF of a card bill, and its purchases enter the Cashbook.
- Before anything is recorded, Runtime shows the total and asks for an OK. Without it,
  nothing is recorded.
- A purchase that the Person had already told does not enter twice. Neither does an
  installment already scheduled: it becomes a recorded expense, also when it had been
  scheduled for the bill before or after this one. When it is not clear whether two
  purchases are the same, Runtime asks.
- Each purchase gets its own category, as any other Transaction, and Runtime asks only when it
  is unsure.
- Money that the bill gives back, such as a refund, enters too, so that the total is the one
  that the Person sees in the PDF.

### Questions, summaries and export

- Runtime answers questions such as "quanto gastei com mercado em novembro?" and "quanto
  tenho na conta?" from computed balances.
- **Monthly summary:** income and expenses by category for the month. Runtime offers
  it once, at the end of the first month with Transactions; if accepted, it becomes a
  monthly recurring Reminder. It can always be asked for.
- **Export:** a Cashbook's Transactions for a period, with their receipts, as a
  spreadsheet, for reimbursement or for an accountant. It is an Excel file, which also opens
  on the phone, with its titles in the Person's language. The receipts come together in one
  ZIP file, and the spreadsheet says which one belongs to each Transaction.
- Changing, deleting and correcting happen in conversation, except what only the
  application may change.

### Erasing

- When a Person is erased, their own Cashbooks leave, with the receipts. In a Group's
  Cashbooks and in the tenant's, the Transactions stay, without who told them.
- When a Group is erased, its Cashbooks leave.

### Screens

- They come in the version after the first, embedded in the application, made for the phone
  and in the colors that the application gives, with no second login.
- Until then, an application may show the Cashbook on a screen of its own, with the
  service's functions.

## Acceptance criteria

1. "Gastei 50 no almoço com o cartão da empresa" records a 50 expense from the company
   card to a meal category in the company cashbook; an ambiguous request makes Runtime
   ask.
2. A draft never changes a balance; a recorded Transaction always does, and balances
   are never stored apart from Transactions.
3. "Comprei a geladeira em 10x de 300" creates ten scheduled 300 expenses in ten
   consecutive card bills.
4. A bill with a due date gets a Reminder before it is due and becomes a recorded
   expense when the Person says it was paid.
5. A receipt photo yields amount, date and merchant on the Transaction, with the
   photo attached.
6. A purchase in dollars is recorded in a dollar cashbook; no total mixes currencies.
7. The monthly summary is offered once and then sent only if accepted; questions
   about any period are answered from the Transactions.
8. Exporting a period returns every Transaction of the Cashbook in that period with
   its receipts.
9. No message shows accounting terms such as debit, credit, asset or liability.
10. A Group's Cashbooks are visible to the Group's members only, and a Person's
    Cashbooks only to that Person.
11. The PDF of a card bill shows its total and asks for an OK; with it, every purchase of
    the bill is in the Cashbook, and without it nothing changes.
12. A bill that has a purchase already told, or an installment already scheduled, adds
    neither of them again, even when the bank put the purchase in another bill than the one
    expected.
13. A Person whom the application did not name in the call neither sees nor changes the
    tenant's Cashbook, and loses it as soon as the application stops naming them. In a
    group, it does not open even for a Person who was named, and neither do that Person's
    own Cashbooks. Work opened for a Person who was named does not open it either.
14. The same payment sent twice by an application is one Transaction.
15. A payment undone leaves every balance as if it had never come in. A payment of November
    partly refunded in December leaves November's total as it was, and December has the
    amount that went back.
16. A Person changes the category of a Transaction sent by an application, and is refused
    when changing its amount or date.
17. A bill with purchases from a market, a pharmacy and a gas station puts each one in its
    category, and a refund in the bill lowers its total.
18. After a Person is erased, nothing of their own Cashbooks is left, and the totals of the
    Group's and of the tenant's are the same as before.

## Non-goals

- Charging, generating a Pix and confirming a payment belong to the finances service or
  to the application, never to Runtime. For now they stay in the application.

Bank or card integration; bank statement import; charging, Pix and confirming payments,
which stay in the application for now; autonomous payments; budgets and goals;
investments; tax returns and bookkeeping. Screens are not in the first version.
