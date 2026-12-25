import { fileResource } from "@agentjarvix/sdk/mcp";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { zipSync } from "fflate";
import type { CashbookAudience } from "../../domain/services/finance/cashbook-audience.ts";
import {
  FinanceOperations,
  periodTooLargeRefusal,
} from "../../domain/services/finance/finance-operations.ts";
import { toCents } from "../../domain/services/finance/money.ts";
import {
  AttachReceiptInputSchema,
  ExportCashbookInputSchema,
  ExportOutputSchema,
  ReceiptIdInputSchema,
  ReceiptOutputSchema,
} from "./finance-tool-schemas.ts";
import type { FinanceToolDependencies } from "./finance-tools.ts";
import { noPersonRefusal } from "./finance-tools.ts";
import { receiptView } from "./finance-views.ts";
import type { ResultLog } from "./tool-result-size.ts";

interface FileToReturn
{
  readonly folder: string;
  readonly name: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

/** A result that says what it holds in one short text and carries the file in its content, apart from the structured answer. */
function withFile(
  log: ResultLog,
  tool: string,
  structured: Record<string, unknown>,
  file?: FileToReturn,
): CallToolResult
{
  const text = file === undefined ? JSON.stringify(structured) : `${file.name} (${file.mimeType})`;
  log({ tool, bytes: Buffer.byteLength(text) });
  return {
    content: file === undefined
      ? [{ type: "text", text }]
      : [{ type: "text", text }, fileResource(file.folder, file.name, file.mimeType, file.bytes)],
    structuredContent: structured,
  };
}

/**
 * The tools that take or give a file, which the Runtime's client swaps for the file itself: the model never writes or reads its
 * content. They are offered at /mcp, to the person's call and to no other.
 */
export function registerFinanceFileTools(
  server: McpServer,
  audience: CashbookAudience | null,
  dependencies: FinanceToolDependencies,
): void
{
  const { repository, now, log, storage, spreadsheets, exportLimitBytes } = dependencies;
  const operations = new FinanceOperations(repository, now, storage, spreadsheets);

  server.registerTool("attach_receipt", {
    description:
      "Keep the photo or PDF of a receipt on a transaction, with the amount, date and merchant read from it when they were read. The service keeps its own copy for as long as the transaction lives.",
    inputSchema: AttachReceiptInputSchema,
    outputSchema: ReceiptOutputSchema,
  }, async (input) =>
  {
    if (audience === null) return withFile(log, "attach_receipt", { refused: noPersonRefusal });
    const content = new Uint8Array(Buffer.from(input.file.data, "base64"));
    const attached = await operations.attachReceipt(audience, {
      transactionId: input.transactionId,
      fileName: input.file.name,
      contentType: input.file.mimeType,
      content,
      ...(input.readAmount == null ? {} : { readAmountCents: toCents(input.readAmount) }),
      ...(input.readDate == null ? {} : { readDate: input.readDate }),
      ...(input.readMerchant == null ? {} : { readMerchant: input.readMerchant }),
    });
    return withFile(
      log,
      "attach_receipt",
      attached.ok ? { receipt: receiptView(attached.value) } : { refused: attached.refused },
    );
  });

  server.registerTool("get_receipt", {
    description: "The file of a receipt kept on a transaction of a cashbook this conversation opens.",
    inputSchema: ReceiptIdInputSchema,
    outputSchema: ReceiptOutputSchema,
  }, async (input) =>
  {
    if (audience === null) return withFile(log, "get_receipt", { refused: noPersonRefusal });
    const opened = await operations.openReceipt(audience, input.receiptId);
    if (!opened.ok) return withFile(log, "get_receipt", { refused: opened.refused });
    const { receipt, bytes } = opened.value;
    return withFile(
      log,
      "get_receipt",
      { receipt: receiptView(receipt) },
      {
        folder: `finances://receipts/${receipt.id}`,
        name: receipt.fileName,
        mimeType: receipt.contentType,
        bytes,
      },
    );
  });

  server.registerTool("export_cashbook", {
    description:
      "The transactions of a cashbook in a period as an Excel file, with the receipts of those transactions beside it, all in one ZIP file. The spreadsheet says which receipt file belongs to each transaction. For reimbursement or for an accountant. When the period is too large it refuses: ask the person for a shorter one.",
    inputSchema: ExportCashbookInputSchema,
    outputSchema: ExportOutputSchema,
  }, async (input) =>
  {
    if (audience === null) return withFile(log, "export_cashbook", { refused: noPersonRefusal });
    const exported = await operations.export(
      audience,
      input.cashbookId,
      { from: input.from, to: input.to },
      input.locale ?? "en",
      exportLimitBytes,
    );
    if (!exported.ok) return withFile(log, "export_cashbook", { refused: exported.refused });
    const { spreadsheet, receiptFiles } = exported.value;
    // The receipts and the spreadsheet are already compressed: the archive only holds them.
    const bytes = zipSync(
      Object.fromEntries([
        [spreadsheet.fileName, spreadsheet.bytes],
        ...receiptFiles.map(({ path, bytes: content }): [string, Uint8Array] => [path, content]),
      ]),
      { level: 0 },
    );
    // The archive adds a header for each file, so the files under the limit can make an archive over it.
    if (bytes.length > exportLimitBytes)
    {
      return withFile(log, "export_cashbook", { refused: periodTooLargeRefusal });
    }
    const name = spreadsheet.fileName.replace(/\.xlsx$/u, ".zip");
    return withFile(
      log,
      "export_cashbook",
      { fileName: name, receipts: receiptFiles.length },
      { folder: `finances://exports/${input.cashbookId}`, name, mimeType: "application/zip", bytes },
    );
  });
}
