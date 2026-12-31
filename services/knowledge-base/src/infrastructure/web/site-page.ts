import type { SourceLanguage } from "../../domain/entities/passage.ts";
import type { SitePageToSave } from "../../domain/repositories/i-knowledge-repository.ts";
import { problemReasons } from "../../domain/services/problem-reasons.ts";
import { pageAddress } from "../../domain/services/site-addresses.ts";
import { footerVersion, pageVersion, type ReadPage, readPage } from "./html-page-reader.ts";

/** What the platform read on a page of a site. */
export interface SitePageRead
{
  readonly url: string;
  /** The page as the browser drew it. Only the text that the reading takes out of it is ever kept. */
  readonly html: string;
}

/** The site a page is of, as it was added. */
export interface SiteOfPage
{
  readonly siteId: string;
  readonly address: string;
  readonly language: SourceLanguage;
}

/** A page of a site as the versions of its documents: the same reading that a site read here gets. */
export interface SitePage
{
  /** The address it is kept by, with nothing in it that is secret or changes at each visit. */
  readonly address: string;
  /** Null when the page says nothing, for the reason in `problem`. */
  readonly page: SitePageToSave | null;
  readonly problem: string;
  /** The footer that the pages of the site repeat, from its own address only; null for any other page. */
  readonly footer: SitePageToSave | null;
}

export function sitePage(read: SitePageRead, site: SiteOfPage): SitePage
{
  const address = pageAddress(read.url) ?? read.url;
  let said: ReadPage;
  try
  {
    said = readPage(read.html, site.language);
  }
  catch (error)
  {
    if (!(error instanceof RangeError)) throw error;
    return { address, page: null, problem: problemReasons.pageTooNested, footer: null };
  }
  return {
    address,
    page: pageVersion(site.siteId, address, said),
    problem: problemReasons.pageSaysNothing,
    footer: said.footer === null || address !== pageAddress(site.address)
      ? null
      : footerVersion(site.siteId, new URL(address).origin, said.footer),
  };
}
