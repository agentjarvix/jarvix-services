import { buildLogRecordData, MastraLogger, resolveTraceFields } from "@mastra/core/logger";
import type { Logger } from "pino";

/** Keep native execution logs on the runtime's structured JSON sink. */
export class PinoMastraLogger extends MastraLogger
{
  constructor(private readonly logger: Logger)
  {
    super({ name: "providers" });
  }

  debug(message: string, ...arguments_: unknown[]): void
  {
    this.logger.debug({ ...buildLogRecordData(arguments_), ...resolveTraceFields() }, message);
  }

  info(message: string, ...arguments_: unknown[]): void
  {
    this.logger.info({ ...buildLogRecordData(arguments_), ...resolveTraceFields() }, message);
  }

  warn(message: string, ...arguments_: unknown[]): void
  {
    this.logger.warn({ ...buildLogRecordData(arguments_), ...resolveTraceFields() }, message);
  }

  error(message: string, ...arguments_: unknown[]): void
  {
    this.logger.error({ ...buildLogRecordData(arguments_), ...resolveTraceFields() }, message);
  }

  override trackException(error: Error, metadata?: Record<string, unknown>): void
  {
    this.logger.error({ ...metadata, ...resolveTraceFields(), err: error }, error.message);
  }
}
