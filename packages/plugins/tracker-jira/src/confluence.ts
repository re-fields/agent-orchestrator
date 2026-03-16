/**
 * Confluence Cloud REST API v2 client.
 *
 * Fetches page content in storage format and strips HTML/XML to plain text.
 */

import type { AuthConfig } from "./auth.js";
import { makeAuthHeader } from "./auth.js";

export interface ConfluencePage {
  id: string;
  title: string;
  bodyText: string;
  status: string;
}

/**
 * Fetch a Confluence page by ID using REST API v2.
 *
 * API: GET {baseUrl}/wiki/api/v2/pages/{pageId}?body-format=storage
 */
export async function fetchConfluencePage(
  pageId: string,
  auth: AuthConfig,
): Promise<ConfluencePage> {
  const url = `${auth.baseUrl}/wiki/api/v2/pages/${pageId}?body-format=storage`;

  const res = await fetch(url, {
    headers: {
      Authorization: makeAuthHeader(auth),
      Accept: "application/json",
    },
  });

  if (res.status === 404) {
    throw new Error(`Confluence page ${pageId} not found`);
  }

  if (res.status === 401 || res.status === 403) {
    throw new Error("Confluence authentication failed");
  }

  if (!res.ok) {
    throw new Error(`Confluence API error: ${res.status} ${res.statusText}`);
  }

  const data = (await res.json()) as {
    id: string;
    title: string;
    status: string;
    body?: { storage?: { value?: string } };
  };

  const storageHtml = data.body?.storage?.value ?? "";

  return {
    id: data.id,
    title: data.title,
    bodyText: stripHtml(storageHtml),
    status: data.status,
  };
}

/**
 * Strip HTML/XML storage format to plain text via regex pipeline.
 *
 * Not a full HTML parser — handles the most common Confluence storage
 * format patterns (tags, entities, CDATA).
 */
export function stripHtml(html: string): string {
  return (
    html
      // Remove CDATA sections but keep content
      .replace(/<!\[CDATA\[([\s\S]*?)]]>/g, "$1")
      // Replace <br>, <br/>, <hr>, <hr/> with newlines
      .replace(/<(?:br|hr)\s*\/?>/gi, "\n")
      // Replace block-level closing tags with newlines
      .replace(/<\/(?:p|div|h[1-6]|li|tr|blockquote)>/gi, "\n")
      // Replace list items opening with bullet
      .replace(/<li[^>]*>/gi, "- ")
      // Remove all remaining HTML tags
      .replace(/<[^>]+>/g, "")
      // Decode common HTML entities
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&nbsp;/g, " ")
      // Collapse multiple blank lines
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}
