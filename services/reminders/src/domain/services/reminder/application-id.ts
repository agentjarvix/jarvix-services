import { z } from "zod";

/** An id the application gives: any text of a sensible size, never checked to be a uuid. */
export const ApplicationIdSchema = z.string().min(1).max(200);
