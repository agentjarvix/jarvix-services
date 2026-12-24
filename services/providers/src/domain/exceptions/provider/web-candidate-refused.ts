/** A web page cannot become a Provider: its id was never returned to this tenant, has expired, or the write refused it. */
export class WebCandidateRefused extends Error
{
  constructor(readonly reason: "UNKNOWN_OR_EXPIRED" | "NO_USABLE_PHONE" | "PHONE_IDENTITY_CONFLICT")
  {
    super(`Web candidate refused: ${reason}`);
    this.name = "WebCandidateRefused";
  }
}
