export class WebSearchQuotaExhausted extends Error
{
  constructor()
  {
    super("Web search quota exhausted");
    this.name = "WebSearchQuotaExhausted";
  }
}
