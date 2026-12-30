import { z } from "zod";

/** What the process holds to be an application of its own at the provider that issues accesses. */
export interface ClientCredentialsConfiguration
{
  readonly tokenUrl: URL;
  readonly clientId: string;
  readonly clientSecret: string;
  /** The service the access is for, when the provider needs to be told. */
  readonly audience?: string;
  /** How long the provider has to answer one request. */
  readonly timeoutMs: number;
}

const TokenResponseSchema = z.object({ access_token: z.string().min(1), expires_in: z.number().positive() });

interface KeptToken
{
  readonly token: string;
  readonly expiresAt: number;
}

/** Milliseconds before its expiry that an access is no longer reused. */
const renewalMarginMs = 30_000;

/** Asks for an access with the client credentials grant, and keeps it until shortly before it expires. */
export function createClientCredentialsToken(
  configuration: ClientCredentialsConfiguration,
  now: () => number = Date.now,
): () => Promise<string>
{
  let kept: KeptToken | undefined;
  // Callers that find the access expired together wait for one request, not one each.
  let renewing: Promise<string> | undefined;
  async function renew(): Promise<string>
  {
    const response = await fetch(configuration.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: configuration.clientId,
        client_secret: configuration.clientSecret,
        ...(configuration.audience === undefined ? {} : { audience: configuration.audience }),
      }),
      signal: AbortSignal.timeout(configuration.timeoutMs),
    });
    // The status only: the body may echo the credentials.
    if (!response.ok)
    {
      throw new Error(`The access provider refused the credentials (${String(response.status)})`);
    }
    const body = TokenResponseSchema.parse(await response.json());
    kept = { token: body.access_token, expiresAt: now() + body.expires_in * 1000 };
    return kept.token;
  }
  return async () =>
  {
    if (kept !== undefined && kept.expiresAt - renewalMarginMs > now()) return kept.token;
    renewing ??= renew().finally(() =>
    {
      renewing = undefined;
    });
    return renewing;
  };
}
