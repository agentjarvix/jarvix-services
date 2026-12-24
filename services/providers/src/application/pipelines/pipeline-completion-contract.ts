import { z } from "zod";
import { overturePipelineName, OvertureReleaseSchema } from "../configurations/overture-configuration.ts";
import { PipelineNameSchema } from "../configurations/pipeline-configuration.ts";
import {
  compareSourceRefusals,
  ProviderSourceRefusalResultSchema,
} from "../providers/provider-write-contract.ts";

const OvertureRefusalCountSchema = z.strictObject({
  reason: ProviderSourceRefusalResultSchema.shape.reason,
  count: z.int().positive(),
}).readonly();

export const OvertureRefusalCountsSchema = z.array(OvertureRefusalCountSchema)
  .max(ProviderSourceRefusalResultSchema.shape.reason.options.length)
  .refine((counts) =>
    counts.every((entry, index) =>
    {
      const previous = counts[index - 1];
      return previous === undefined || previous.reason < entry.reason;
    }), { error: "Refusal counts must be unique and ordered by reason." })
  .readonly();

/** `startedAt` and `durationMs` measure the run; a summary recorded before they existed has neither. */
const OvertureCompletionSummarySchema = z.strictObject({
  startedAt: z.iso.datetime({ offset: true }).optional(),
  durationMs: z.int().nonnegative().optional(),
  release: OvertureReleaseSchema,
  refusalCounts: OvertureRefusalCountsSchema,
}).readonly();

export const PipelineCompletionSchema = z.strictObject({
  regionId: z.uuidv7(),
  pipelineName: PipelineNameSchema,
  inputFingerprint: z.string().regex(/\S/u),
  producerVersion: z.int().positive().max(2147483647),
  completedAt: z.iso.datetime({ offset: true }),
  recordCount: z.string().regex(/^(0|[1-9][0-9]*)$/u).pipe(
    z.string().refine((value) => BigInt(value) <= 9223372036854775807n, {
      error: "Record count exceeds PostgreSQL bigint.",
    }),
  ).optional(),
  resultDigest: z.string().regex(/\S/u).optional(),
  sourceRefusals: z.array(ProviderSourceRefusalResultSchema).readonly().default([]),
  overtureSummary: OvertureCompletionSummarySchema.optional(),
}).superRefine((completion, context) =>
{
  if (
    completion.overtureSummary !== undefined
    && (completion.pipelineName !== overturePipelineName || completion.recordCount === undefined
      || completion.sourceRefusals.length !== 0)
  )
  {
    context.addIssue({
      code: "custom",
      path: ["overtureSummary"],
      message: "An Overture completion summary requires a loaded count and an empty source refusal list.",
    });
  }
  for (const [index, refusal] of completion.sourceRefusals.entries())
  {
    const previous = completion.sourceRefusals[index - 1];
    if (previous !== undefined && compareSourceRefusals(previous, refusal) >= 0)
    {
      context.addIssue({
        code: "custom",
        path: ["sourceRefusals", index],
        message: "Source refusals must be unique and ordered by identifier.",
      });
    }
  }
});
export type PipelineCompletionValues = z.input<typeof PipelineCompletionSchema>;
export class PipelineCompletion
{
  static readonly schema = PipelineCompletionSchema;
  readonly regionId: string;
  readonly pipelineName: string;
  readonly inputFingerprint: string;
  readonly producerVersion: number;
  readonly completedAt: string;
  readonly recordCount: string | undefined;
  readonly resultDigest: string | undefined;
  readonly sourceRefusals: z.output<typeof PipelineCompletionSchema>["sourceRefusals"];
  readonly overtureSummary: z.output<typeof OvertureCompletionSummarySchema> | undefined;
  constructor(values: PipelineCompletionValues)
  {
    const completion = PipelineCompletion.schema.parse(values);
    this.regionId = completion.regionId;
    this.pipelineName = completion.pipelineName;
    this.inputFingerprint = completion.inputFingerprint;
    this.producerVersion = completion.producerVersion;
    this.completedAt = completion.completedAt;
    this.recordCount = completion.recordCount;
    this.resultDigest = completion.resultDigest;
    this.sourceRefusals = completion.sourceRefusals;
    this.overtureSummary = completion.overtureSummary;
  }
  static parse(value: unknown): PipelineCompletion
  {
    return new PipelineCompletion(PipelineCompletion.schema.parse(value));
  }
}
