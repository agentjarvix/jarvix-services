import type { FormDescriptor, FormDetails } from "./services/form-descriptor.ts";

/** Why a session could not sign in, read or act. None of them carries the site's own text. */
export type SessionFailureCode =
  | "WRONG_CREDENTIALS"
  | "CODE_NEEDED"
  | "NO_SIGN_IN_FORM"
  | "SIGNED_OUT"
  | "SITE_ERROR"
  | "OFF_SITE"
  | "UNKNOWN_REF"
  /** After the page had loaded, something in it tried to send, and it was cut: nothing went out. */
  | "BLOCKED_SEND"
  /** Filling the boxes made the page go to another address or load again: something may have gone out with it. */
  | "NAVIGATED"
  /** The boxes are not of a search, which only asks: the form needs `submit`. */
  | "NOT_A_SEARCH"
  | "TOO_LARGE";

/** A session that could not do what was asked, before anything was sent. */
export class SessionFailure extends Error
{
  public constructor(public readonly code: SessionFailureCode, message: string, options?: ErrorOptions)
  {
    super(message, options);
    this.name = "SessionFailure";
  }
}

/** Why a form was not sent: the click never happened. */
export type NotSentReason = "MISMATCH" | "MISSING_FIELD" | "MISSING_BUTTON";

export class NotSentError extends Error
{
  public constructor(public readonly reason: NotSentReason)
  {
    super("The form was not sent");
    this.name = "NotSentError";
  }
}

/** The click started and something failed after it: nobody can say whether the site took the form. */
export class MayHaveBeenSentError extends Error
{
  public constructor(options?: ErrorOptions)
  {
    super("The form may have been sent", options);
    this.name = "MayHaveBeenSentError";
  }
}

/** The sign-in of a site; a session keeps it only to cut it out of what it returns. */
export interface SignInCredentials
{
  readonly username: string;
  readonly password: string;
  readonly code?: string | undefined;
}

/** Where a session starts: the address of the site, and its sign-in when it has one. */
export interface SiteStart
{
  readonly siteUrl: string;
  readonly signIn: SignInCredentials | null;
}

export interface SubmitField
{
  readonly ref: number;
  readonly value: string;
}

export interface ReadAction
{
  readonly action: "read";
}

/** Goes to an address of the site. */
export interface OpenAction
{
  readonly action: "open";
  readonly url: string;
}

export interface FollowAction
{
  readonly action: "follow";
  readonly ref: number;
}

export interface TypeAction
{
  readonly action: "type";
  readonly ref: number;
  readonly text: string;
}

export interface ChooseAction
{
  readonly action: "choose";
  readonly ref: number;
  readonly option: string;
}

export interface BackAction
{
  readonly action: "back";
}

/** Fills the boxes of a search and asks: only a form that reads, or boxes with no form. */
export interface SearchAction
{
  readonly action: "search";
  readonly fields: readonly SubmitField[];
}

export interface SubmitButton
{
  readonly ref: number;
}

/** Fills the boxes, when there are any to fill, and says what the form of a button is, for the person to approve; it sends nothing. */
export interface FormAction
{
  readonly action: "form";
  readonly button: SubmitButton;
  readonly fields?: readonly SubmitField[] | undefined;
}

export interface SubmitAction
{
  readonly action: "submit";
  readonly fields: readonly SubmitField[];
  readonly button: SubmitButton;
  /** The form as it was approved: when the page has another one just before the click, nothing is sent. */
  readonly form: FormDescriptor;
}

/** One thing the agent does on the page of a session. */
export type SessionAction =
  | ReadAction
  | OpenAction
  | FollowAction
  | TypeAction
  | ChooseAction
  | BackAction
  | SearchAction
  | FormAction
  | SubmitAction;

/** A page to keep: its address and what it says, without the numbers of its places and what is in its boxes. */
export interface PageText
{
  readonly address: string;
  /** The page as it was drawn, with nothing that a reader does not see: no script, box, token or attribute. */
  readonly html: string;
  readonly text: string;
}

/** What an action gives: the page as text with refs, and whether a form was sent by it. */
export interface ActionResult
{
  readonly page: string;
  readonly sent: boolean;
  /**
   * Of an `open` and of a `follow`: the HTTP status that the site answered for that very address. Left out when it sent
   * the page to another address, when no document was loaded, and when the page has moved on by itself since.
   */
  readonly httpStatus?: number;
  /** Of a `read`: the page as it is kept. */
  readonly content?: PageText;
  /** Of a `form` and of a `submit`: the form of the button. */
  readonly form?: FormDescriptor;
  /** Of a `form`: what the form holds, numbered as in `page`. */
  readonly details?: FormDetails;
}

/** One person's browser: its own process and profile, never shared and never reused. */
export interface IBrowserSession
{
  /** Opens the site, signs in when it has a sign-in, with the code of this program and not a model, and gives the first page. */
  start(site: SiteStart, signal: AbortSignal): Promise<string>;
  act(action: SessionAction, signal: AbortSignal): Promise<ActionResult>;
  /** Ends the process and deletes the profile; calling it again does nothing. */
  close(): Promise<void>;
}

/** Starts the browsers of sessions. Nobody outside an implementation knows the engine. */
export interface ISessionEngine
{
  start(): Promise<IBrowserSession>;
}
