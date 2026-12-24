import { z } from "zod";

/** What the tests read of the answers of the tools: only the parts a test looks at. */
const IdOnly = z.looseObject({ id: z.string() });
const NamedOnly = z.looseObject({ name: z.string() });

export const InstallmentsAnswerSchema = z.looseObject({
  transactions: z.array(z.looseObject({
    amount: z.number(),
    status: z.string(),
    billDueDate: z.string().nullable(),
    toAccountId: z.string().nullable(),
    description: z.string(),
  })),
});

export const SavedBillAnswerSchema = z.looseObject({
  transaction: z.looseObject({ id: z.string(), status: z.string() }),
  needsReminder: z.boolean(),
});

export const NeedsReminderAnswerSchema = z.looseObject({ needsReminder: z.boolean() });

export const ReceiptAnswerSchema = z.looseObject({
  receipt: z.looseObject({
    id: z.string(),
    readAmount: z.number().nullable(),
    readDate: z.string().nullable(),
    readMerchant: z.string().nullable(),
  }),
});

export const ReceiptContentAnswerSchema = z.looseObject({ contentBase64: z.string() });
export const CurrencyAnswerSchema = z.looseObject({ currency: z.string() });

const CategoryTotalSchema = z.looseObject({ category: NamedOnly, total: z.number() });

export const SummaryAnswerSchema = z.looseObject({
  income: z.array(CategoryTotalSchema),
  expenses: z.array(z.looseObject({
    category: NamedOnly,
    total: z.number(),
    subcategories: z.array(CategoryTotalSchema),
  })),
});

export const OfferAnswerSchema = z.looseObject({ offered: z.boolean(), month: z.string().optional() });

export const ExportAnswerSchema = z.looseObject({
  spreadsheet: z.string(),
  transactionCount: z.int(),
  receipts: z.array(z.looseObject({ fileName: z.string() })),
});

export const CardBillPlanAnswerSchema = z.looseObject({
  total: z.number(),
  purchases: z.array(z.looseObject({
    index: z.int(),
    match: z.string(),
    transactionId: z.string().optional(),
    candidateIds: z.array(z.string()).optional(),
  })),
  unclear: z.array(z.int()),
});

export const ConfirmedBillAnswerSchema = z.looseObject({
  transactions: z.array(z.looseObject({ status: z.string(), description: z.string() })),
});

export const TenantCashbookAnswerSchema = z.looseObject({ cashbook: IdOnly });
export const TenantAccountAnswerSchema = z.looseObject({ account: IdOnly });
export const RefusalAnswerSchema = z.looseObject({ refused: z.string().optional() });

export const ChangedCategoryAnswerSchema = z.looseObject({
  transaction: z.looseObject({ fromAccountId: z.string(), amount: z.number() }),
});
