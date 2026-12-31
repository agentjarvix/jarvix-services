import type { SourceLanguage } from "../entities/passage.ts";
import type { KnowledgeScope, VersionToSave } from "./i-knowledge-repository.ts";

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
  /** The link a file the person sent is downloaded from, until it has been read; null for any other source. */
  readonly uploadLink: string | null;
  /** When its lease ends, which also tells this taking from any other. */
  readonly heldUntil: Date;
}

/** A source that was never read, as the first-load lane finds it: whose it is, and which kind. */
export interface FirstLoadSource
{
  readonly scope: KnowledgeScope;
  readonly sourceId: string;
  readonly kind: "SITE" | "FILE";
}

/** How a check of a source ended. */
export interface CheckEnd
{
  /** The lease of the check. When the source was asked for again meanwhile, the end is not kept and it is read again. */
  readonly heldUntil: Date;
  readonly at: Date;
  /** Why the check did not read everything, or null when it did. */
  readonly error: string | null;
  /** When the source is due again, in seconds from `at`; null when it is never checked again. */
  readonly dueInSeconds: number | null;
  /** The file the person sent has been read or has ended: its link is not needed any more. */
  readonly clearUploadLink?: boolean;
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
  /**
   * The sources never read that are due at `at`, across tenants, interleaved by tenant (each one's first, then each one's
   * second...), at most `limit`. Only ids: taking one is `claimFirstLoad`, for its tenant.
   */
  firstLoadDue(at: Date, limit: number): Promise<readonly FirstLoadSource[]>;
  /**
   * Takes one never-read source as `claimDue` takes a due one, for `leaseSeconds`; null when another pass took it first
   * or it has been read, removed or is not due.
   */
  claimFirstLoad(
    scope: KnowledgeScope,
    sourceId: string,
    at: Date,
    leaseSeconds: number,
  ): Promise<ClaimedSource | null>;
  /**
   * Keeps what a file said, unless it was replaced or removed since it was taken; says whether anything was written. A
   * file that took the place of another is never answered with the words of the first.
   */
  saveFile(scope: KnowledgeScope, heldUntil: Date, version: VersionToSave): Promise<boolean>;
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
  /** The SHA-256 of the original of the version in force of a document of the source, in hex; null when there is none, or it no longer answers. */
  openOriginalHash(scope: KnowledgeScope, sourceId: string, address: string): Promise<string | null>;
  /** The site needed the Web Browser: its next pages go straight to it. */
  markNeedsBrowser(scope: KnowledgeScope, sourceId: string): Promise<void>;
  finishCheck(scope: KnowledgeScope, sourceId: string, end: CheckEnd): Promise<void>;
}
