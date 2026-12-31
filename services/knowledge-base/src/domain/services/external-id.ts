import { z } from "zod";

/** An id that a platform, a person or a group is given by the caller: any text of a sensible size, never checked to be a uuid. */
export const ExternalIdSchema = z.string().min(1).max(200);
