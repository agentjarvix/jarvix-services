import type { PublicFetchDependencies } from "./public-fetcher.ts";
import {
  fetchPublic,
  FetchRefusedError,
  type PublicFetchLimits,
  type PublicFetchResult,
  systemDependencies,
} from "./public-fetcher.ts";

/** Whether a link is to the one host files the person sent are kept at: its exact name, never a part of it. */
export function isFromUploadHost(link: string, uploadHost: string | null): boolean
{
  if (uploadHost === null) return false;
  try
  {
    return new URL(link).hostname === uploadHost;
  }
  catch
  {
    return false;
  }
}

/**
 * Downloads a file the person sent, from the link the application gave: one GET, no redirect, the size capped, and only
 * from the one host. The link is judged again here, though it was when it was given, as it has been kept since.
 */
export function fetchUpload(
  link: string,
  uploadHost: string | null,
  limits: PublicFetchLimits,
  dependencies: PublicFetchDependencies = systemDependencies,
): Promise<PublicFetchResult>
{
  if (!isFromUploadHost(link, uploadHost))
  {
    return Promise.reject(
      new FetchRefusedError("ADDRESS", "The link is not from the place files are sent to"),
    );
  }
  return fetchPublic(link, { ...limits, maxRedirects: 0 }, {}, dependencies);
}
