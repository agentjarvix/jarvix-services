import { Writable } from "node:stream";
import type { Logger } from "pino";
import { describe, expect, it, vi } from "vitest";
import { type FailureReport, providersLogger } from "../src/application/configurations/providers-logger.ts";
import { causeChain, errorName } from "../src/application/pipelines/failure-causes.ts";

// A failure's text can carry what a provider said. Test numbers have 0 right after the area code.
const phone = "+55 45 09999-0001";
const address = "Rua das Palmeiras, 123";

class ProviderRefusedError extends Error
{
  override readonly name = "ProviderRefusedError";
}

/** An error and its causes, each one carrying the phone number or the address. */
function failure(): Error
{
  return new Error(`could not load ${address}`, {
    cause: new ProviderRefusedError(`refused ${phone}`, { cause: new Error(address) }),
  });
}

/** A Providers logger and the lines it wrote. */
interface Captured
{
  readonly lines: string[];
  readonly logger: Logger;
}

/** A Providers logger that keeps the lines it writes. */
function captured(report?: FailureReport): Captured
{
  const lines: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _encoding, done): void
    {
      lines.push(chunk.toString());
      done();
    },
  });
  const logger = providersLogger({
    name: "providers-loader",
    level: "info",
    destination,
    ...(report === undefined ? {} : { report }),
  });
  return { lines, logger };
}

describe("failures in the Providers log", () =>
{
  it("keeps only the name of each wrapped failure, never its text", () =>
  {
    const error = new Error(`could not import ${phone}`, {
      cause: new ProviderRefusedError(`refused ${phone}`, { cause: `raw ${phone}` }),
    });
    expect(causeChain(error)).toEqual(["Error", "ProviderRefusedError", "[string]"]);
    expect(errorName(new ProviderRefusedError(phone))).toBe("ProviderRefusedError");
    expect(errorName({ message: phone })).toBe("Error");
    expect(errorName(phone)).toBe("[string]");
  });

  it("writes the name of a logged err and of its causes, and none of their text", () =>
  {
    const { lines, logger } = captured();
    const error = failure();
    logger.error({ event: "overture_load_due_failed", causes: causeChain(error), err: error });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`"err":"Error"`);
    expect(lines[0]).toContain(`"causes":["Error","ProviderRefusedError","Error"]`);
    expect(lines[0]).toContain(`"msg":"Error"`);
    expect(lines[0]).not.toContain("09999");
    expect(lines[0]).not.toContain("Palmeiras");
  });

  it("still sends the whole logged err, with its event, to be reported", () =>
  {
    const report = vi.fn<FailureReport>();
    const { lines, logger } = captured(report);
    const error = failure();
    logger.error({ event: "overture_scan_failed_unexpectedly", err: error });
    logger.warn({ event: "overture_scan_failed", err: error });
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(error, { event: "overture_scan_failed_unexpectedly" });
    expect(lines.join("")).not.toContain("Palmeiras");
  });

  it("writes only the name of an error logged on its own", () =>
  {
    const { lines, logger } = captured();
    logger.error(failure());
    expect(lines[0]).toContain(`"msg":"Error"`);
    expect(lines[0]).not.toContain("Palmeiras");
    expect(lines[0]).not.toContain("09999");
  });

  it("keeps a message the call gives, and still none of the error's text", () =>
  {
    const { lines, logger } = captured();
    logger.error({ event: "providers_loader_keepalive_failed", err: failure() }, "keepalive failed");
    expect(lines[0]).toContain(`"msg":"keepalive failed"`);
    expect(lines[0]).not.toContain("Palmeiras");
  });
});
