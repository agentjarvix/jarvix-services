import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  type IProviderTools,
  promoteWebCandidateToolDescription,
  PromoteWebCandidateToolInputSchema,
  providerSearchToolDescription,
  ProviderSearchToolInputSchema,
  type ProviderToolCaller,
  ProviderToolRefusal,
  recordChannelVerificationToolDescription,
  RecordChannelVerificationToolInputSchema,
  recordWorkContactsToolDescription,
  RecordWorkContactsToolInputSchema,
  setProviderPreferenceToolDescription,
  SetProviderPreferenceToolInputSchema,
} from "../../application/providers/provider-tools-contract.ts";
import { type ResultLog, sized } from "./tool-result-size.ts";

/** A refusal is the tool's answer for the model to read; any other failure is the call's. */
async function answered(
  log: ResultLog,
  tool: string,
  run: () => Promise<Record<string, unknown>>,
): Promise<CallToolResult>
{
  try
  {
    return await sized(log, tool, run);
  }
  catch (error)
  {
    if (error instanceof ProviderToolRefusal)
    {
      return { isError: true, content: [{ type: "text", text: error.message }] };
    }
    throw error;
  }
}

/**
 * The tools offered to one call, for the application, tenant and person it names. The run of the call is information
 * only: no tool is offered or refused because of it.
 */
export function registerProviderTools(
  server: McpServer,
  caller: ProviderToolCaller,
  tools: IProviderTools,
  log: ResultLog,
): void
{
  server.registerTool(
    "provider_search",
    { description: providerSearchToolDescription, inputSchema: ProviderSearchToolInputSchema },
    (input) => answered(log, "provider_search", async () => ({ ...await tools.search(caller, input) })),
  );
  server.registerTool(
    "set_provider_preference",
    { description: setProviderPreferenceToolDescription, inputSchema: SetProviderPreferenceToolInputSchema },
    (input) =>
      answered(log, "set_provider_preference", async () => ({ ...await tools.setPreference(caller, input) })),
  );
  server.registerTool(
    "promote_web_candidate",
    { description: promoteWebCandidateToolDescription, inputSchema: PromoteWebCandidateToolInputSchema },
    (input) =>
      answered(log, "promote_web_candidate", async () => ({
        ...await tools.promoteWebCandidate(caller, input),
      })),
  );
  server.registerTool(
    "record_channel_verification",
    {
      description: recordChannelVerificationToolDescription,
      inputSchema: RecordChannelVerificationToolInputSchema,
    },
    (input) =>
      answered(log, "record_channel_verification", async () => ({
        ...await tools.recordChannelVerification(caller, input),
      })),
  );
  server.registerTool(
    "record_work_contacts",
    { description: recordWorkContactsToolDescription, inputSchema: RecordWorkContactsToolInputSchema },
    (input) =>
      answered(log, "record_work_contacts", async () => ({
        ...await tools.recordWorkContacts(caller, input),
      })),
  );
}
