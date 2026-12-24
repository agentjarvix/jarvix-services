import { z } from "zod";

export const OvertureLoadProfileSchema = z.strictObject({
  catalogUrl: z.url({ protocol: /^https$/u }),
  intervalSeconds: z.int().positive(),
  scanBatchSize: z.int().positive(),
  writeBatchSize: z.int().positive(),
  writeBatchGapMs: z.int().nonnegative(),
});

export type OvertureLoadProfile = z.infer<typeof OvertureLoadProfileSchema>;
