import type { SourceLanguage } from "../entities/passage.ts";
import type { KnowledgeScope } from "./i-knowledge-repository.ts";

/** A source that a pass took to read: it is not offered to another pass until its lease ends. */
export interface ClaimedSource
{
  readonly id: string;
  readonly kind: "SITE" | "FILE";
  readonly address: string;
  readonly language: SourceLanguage;
  readonly checkIntervalSeconds: number;
  /** The site came almost empty the simple way once, so its pages are read with the Web Browser. */
  readonly needsBrowser: boolean;
}

/** How a check of a source ended. */
export interface CheckEnd
{
  readonly at: Date;
  /** Why the check did not read everything, or null when it did. */
  readonly error: string | null;
  /** When the source is due again, in seconds from `at`. */
  readonly dueInSeconds: number;
}

/** What the reading of the sources needs besides saving versions: which are due, and what a check leaves behind. */
export interface IKnowledgeSchedule
{
  /** The application and tenant of every site due at `at`, for a pass that starts from nobody. */
  scopesDue(at: Date): Promise<readonly KnowledgeScope[]>;
  /**
   * Takes up to `limit` sites (or files, when `kind` says so) that are due for one pass and puts their next check `leaseSeconds` ahead, so that no
   * other pass takes them while this one reads. A pass that dies leaves them to be taken again when the lease ends.
   */
  claimDue(
    scope: KnowledgeScope,
    at: Date,
    limit: number,
    leaseSeconds: number,
    kind?: "SITE" | "FILE",
  ): Promise<readonly ClaimedSource[]>;
  /** A page that could not be read, for the customer to see; the version in force keeps answering. Told again, it says it once. */
  recordProblem(scope: KnowledgeScope, sourceId: string, address: string, reason: string): Promise<void>;
  /** The page was read: what was said of it as a problem is over. */
  resolveProblem(scope: KnowledgeScope, sourceId: string, address: string): Promise<void>;
  /** Stops answering with the pages of the source that a complete check did not see; the footer document stays. Returns how many. */
  removeUnseen(
    scope: KnowledgeScope,
    sourceId: string,
    seen: readonly string[],
    keep: string,
  ): Promise<number>;
  /** The SHA-256 of the original of the version in force of a document of the source, in hex; null when there is none. */
  openOriginalHash(scope: KnowledgeScope, sourceId: string, address: string): Promise<string | null>;
  /** The site needed the Web Browser: its next pages go straight to it. */
  markNeedsBrowser(scope: KnowledgeScope, sourceId: string): Promise<void>;
  finishCheck(scope: KnowledgeScope, sourceId: string, end: CheckEnd): Promise<void>;
}
