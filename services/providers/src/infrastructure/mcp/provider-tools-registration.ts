import type { McpServer } from "@modelcontextprotocol/server";
import type { CallToolResult } from "@modelcontextprotocol/server";
import {
  eraseAgentToolDescription,
  EraseAgentToolInputSchema,
  eraseGroupToolDescription,
  EraseGroupToolInputSchema,
  erasePersonToolDescription,
  ErasePersonToolInputSchema,
  eraseTenantToolDescription,
  EraseTenantToolInputSchema,
  type IProviderTools,
  providerSearchToolDescription,
  ProviderSearchToolInputSchema,
  type ProviderToolCaller,
  ProviderToolRefusal,
  recordChannelVerificationToolDescription,
  RecordChannelVerificationToolInputSchema,
  recordWorkContactsToolDescription,
  RecordWorkContactsToolInputSchema,
  resolveContactReferenceToolDescription,
  ResolveContactReferenceToolInputSchema,
  setProviderPreferenceToolDescription,
  SetProviderPreferenceToolInputSchema,
} from "../../application/providers/provider-tools-contract.ts";
import { reportError } from "../sentry/error-reports.ts";
import { type ResultLog, sized } from "./tool-result-size.ts";

/** A refusal is the tool's answer for the model to read; any other failure is the call's. */
export async function answered(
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
    reportError(error, { tool });
    throw error;
  }
}

/**
 * The tools offered to a run's model, at /mcp, for the platform, agent and person the call names. The run of the call is information
 * only: no tool is offered or refused because of it.
 */
/** Registers one set of tools on the server of a call. */
export type ToolRegistration = (
  server: McpServer,
  caller: ProviderToolCaller,
  tools: IProviderTools,
  log: ResultLog,
) => void;

export function registerModelProviderTools(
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
}

/**
 * The tools only the platform calls, at /mcp/platform: they record what the platform knows and what the
 * Channel answered, and no model is ever offered them.
 */
export function registerPlatformProviderTools(
  server: McpServer,
  caller: ProviderToolCaller,
  tools: IProviderTools,
  log: ResultLog,
): void
{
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
  server.registerTool(
    "resolve_contact_reference",
    {
      description: resolveContactReferenceToolDescription,
      inputSchema: ResolveContactReferenceToolInputSchema,
    },
    (input) =>
      answered(log, "resolve_contact_reference", async () => ({
        ...await tools.resolveContactReference(caller, input),
      })),
  );
  server.registerTool(
    "erase_person",
    { description: erasePersonToolDescription, inputSchema: ErasePersonToolInputSchema },
    (input) => answered(log, "erase_person", async () => ({ ...await tools.erasePerson(caller, input) })),
  );
  server.registerTool(
    "erase_group",
    { description: eraseGroupToolDescription, inputSchema: EraseGroupToolInputSchema },
    (input) => answered(log, "erase_group", async () => ({ ...await tools.eraseGroup(caller, input) })),
  );
  server.registerTool(
    "erase_agent",
    { description: eraseAgentToolDescription, inputSchema: EraseAgentToolInputSchema },
    () => answered(log, "erase_agent", async () => ({ ...await tools.eraseAgent(caller) })),
  );
  server.registerTool(
    "erase_tenant",
    { description: eraseTenantToolDescription, inputSchema: EraseTenantToolInputSchema },
    () => answered(log, "erase_tenant", async () => ({ ...await tools.eraseTenant(caller) })),
  );
}
