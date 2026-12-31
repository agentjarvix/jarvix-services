/** Why a session could not sign in, read or act. None of them carries the site's own text. */
export type SessionFailureCode =
  | "WRONG_CREDENTIALS"
  | "CODE_NEEDED"
  | "NO_SIGN_IN_FORM"
  | "SIGNED_OUT"
  | "SITE_ERROR"
  | "OFF_SITE"
  | "UNKNOWN_REF"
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

/** What the Runtime sends once, to open a session; the session keeps it only to cut it out of what it returns. */
export interface SignInCredentials
{
  readonly siteUrl: string;
  readonly username: string;
  readonly password: string;
  readonly code?: string | undefined;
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

export interface SubmitButton
{
  readonly ref: number;
}

export interface SubmitAction
{
  readonly action: "submit";
  readonly fields: readonly SubmitField[];
  readonly button: SubmitButton;
}

/** One thing the agent does on the page of a session. */
export type SessionAction = ReadAction | FollowAction | TypeAction | ChooseAction | BackAction | SubmitAction;

/** What an action gives: the page as text with refs, and whether a form was sent by it. */
export interface ActionResult
{
  readonly page: string;
  readonly sent: boolean;
}

/** One person's browser: its own process and profile, never shared and never reused. */
export interface IBrowserSession
{
  /** Signs in with the code of this program, not a model, and gives the first page. */
  signIn(credentials: SignInCredentials, signal: AbortSignal): Promise<string>;
  act(action: SessionAction, signal: AbortSignal): Promise<ActionResult>;
  /** Ends the process and deletes the profile; calling it again does nothing. */
  close(): Promise<void>;
}

/** Starts the browsers of sessions. Nobody outside an implementation knows the engine. */
export interface ISessionEngine
{
  start(): Promise<IBrowserSession>;
}
