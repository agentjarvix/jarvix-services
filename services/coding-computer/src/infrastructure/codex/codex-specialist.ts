import { Codex, type Thread, type ThreadOptions } from "@openai/codex-sdk";
import { readdir } from "node:fs/promises";
import type { ComputerEnd } from "../../domain/entities/work/computer-work.ts";
import type { ISpecialist } from "../../domain/repositories/work/i-specialist.ts";

export interface CodexSettings
{
  /** The service, which passes the calls to the model on. */
  readonly doorUrl: string;
  readonly token: string;
  readonly workFolder: string;
  /** Its own folder, with its conversations. It is not inside `scratchFolder`, where Codex would not trust it. */
  readonly homeFolder: string;
  readonly scratchFolder: string;
  readonly path: string;
  readonly logError: (message: string, error: unknown) => void;
}

/** How one try ended: `hasActed` says that the specialist had already said or done something. */
interface Turn
{
  readonly end: ComputerEnd;
  readonly hasActed: boolean;
}

/** The conversation that a file of `sessions` has, by its name. */
export function threadIdOf(file: string): string | null
{
  return /^rollout-.*-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/u.exec(
    file.split("/").at(-1) ?? "",
  )?.[1]
    ?? null;
}

/** Codex, which works in the folder with every permission: the computer around it is what isolates it. */
export class CodexSpecialist implements ISpecialist
{
  private readonly codex: Codex;

  public constructor(private readonly settings: CodexSettings)
  {
    this.codex = new Codex({
      // Nothing else of this computer's environment reaches it, nor what it runs.
      env: {
        PATH: settings.path,
        HOME: settings.homeFolder,
        CODEX_HOME: settings.homeFolder,
        TMPDIR: settings.scratchFolder,
        LANG: "C.UTF-8",
        CODING_WORK_TOKEN: settings.token,
      },
      config: {
        model_provider: "door",
        model_providers: {
          door: {
            name: "Door",
            base_url: `${settings.doorUrl}/v1`,
            env_key: "CODING_WORK_TOKEN",
            wire_api: "responses",
            request_max_retries: 3,
            stream_max_retries: 3,
            supports_websockets: false,
          },
        },
        // It would call out by itself, and can reach nobody.
        analytics: { enabled: false },
        feedback: { enabled: false },
        check_for_update_on_startup: false,
        otel: { exporter: "none", trace_exporter: "none", metrics_exporter: "none" },
        features: { apps: false, plugins: false, remote_plugin: false, multi_agent: false, goals: false },
        history: { persistence: "none" },
      },
    });
  }

  public async work(task: string, hasThread: boolean, stop: AbortSignal): Promise<ComputerEnd>
  {
    const options: ThreadOptions = {
      workingDirectory: this.settings.workFolder,
      skipGitRepoCheck: true,
      sandboxMode: "danger-full-access",
      approvalPolicy: "never",
      webSearchMode: "disabled",
    };
    const threadId = hasThread ? await this.lastThread() : null;
    if (threadId !== null)
    {
      const { end, hasActed } = await this.turn(this.codex.resumeThread(threadId, options), task, stop);
      // A conversation that can't be gone on with, such as one of another account, is not worth the work.
      if (end.outcome !== "FAILED" || hasActed) return end;
    }
    return (await this.turn(this.codex.startThread(options), task, stop)).end;
  }

  private async lastThread(): Promise<string | null>
  {
    const files = await readdir(`${this.settings.homeFolder}/sessions`, { recursive: true }).catch(() => []);
    return files.sort().map(threadIdOf).findLast((id) => id !== null) ?? null;
  }

  private async turn(thread: Thread, task: string, stop: AbortSignal): Promise<Turn>
  {
    let text = "";
    let hasActed = false;
    let failure: string | null = null;
    try
    {
      const { events } = await thread.runStreamed(task, { signal: stop });
      for await (const event of events)
      {
        if (event.type === "item.completed" && event.item.type !== "error")
        {
          hasActed = true;
          if (event.item.type === "agent_message") text = event.item.text;
        }
        else if (event.type === "turn.failed") failure = event.error.message;
      }
    }
    catch (error)
    {
      failure ??= String(error);
    }
    if (stop.aborted) return { end: { outcome: "TIME_LIMIT", text }, hasActed };
    if (failure === null) return { end: { outcome: "DONE", text }, hasActed };
    if (failure.includes("WORK_LIMIT_REACHED"))
    {
      return { end: { outcome: "MONEY_LIMIT", text }, hasActed: true };
    }
    for (const outcome of ["ACCOUNT_USED_UP", "ACCOUNT_BUSY"] as const)
    {
      if (failure.includes(outcome)) return { end: { outcome, text }, hasActed: true };
    }
    this.settings.logError("The specialist failed", failure);
    return { end: { outcome: "FAILED", text }, hasActed };
  }
}
