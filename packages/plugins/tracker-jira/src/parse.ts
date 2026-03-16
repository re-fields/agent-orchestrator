/**
 * Identifier / URL parser for Jira issues and Confluence pages.
 */

export type ParsedIdentifier =
  | { kind: "jira-issue"; key: string }
  | { kind: "confluence-page"; pageId: string };

const JIRA_KEY_RE = /^[A-Z][A-Z0-9_]+-\d+$/;

/**
 * Parse a Jira issue key, Jira browse URL, or Confluence page URL.
 *
 * Examples:
 *   "PROJ-123"                                        → jira-issue
 *   "https://x.atlassian.net/browse/PROJ-123"         → jira-issue
 *   "https://x.atlassian.net/...?selectedIssue=PROJ-1" → jira-issue
 *   "https://x.atlassian.net/wiki/.../pages/12345"    → confluence-page
 *   "https://x.atlassian.net/wiki/.../pages/edit-v2/12345" → confluence-page
 */
export function parseIdentifier(input: string): ParsedIdentifier {
  // Plain issue key (e.g. PROJ-123)
  if (JIRA_KEY_RE.test(input)) {
    return { kind: "jira-issue", key: input };
  }

  // Try to parse as URL
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error(`Unrecognized Jira/Confluence identifier: ${input}`);
  }

  // Confluence page URL — contains /wiki/ and /pages/
  if (url.pathname.includes("/wiki/")) {
    // /wiki/spaces/XX/pages/12345/... or /wiki/spaces/XX/pages/edit-v2/12345
    const pageMatch = url.pathname.match(/\/pages\/(?:edit-v2\/)?(\d+)/);
    if (pageMatch) {
      return { kind: "confluence-page", pageId: pageMatch[1] };
    }
  }

  // Jira browse URL — /browse/PROJ-123
  const browseMatch = url.pathname.match(/\/browse\/([A-Z][A-Z0-9_]+-\d+)/);
  if (browseMatch) {
    return { kind: "jira-issue", key: browseMatch[1] };
  }

  // Jira board URL with selectedIssue query param
  const selectedIssue = url.searchParams.get("selectedIssue");
  if (selectedIssue && JIRA_KEY_RE.test(selectedIssue)) {
    return { kind: "jira-issue", key: selectedIssue };
  }

  throw new Error(`Unrecognized Jira/Confluence identifier: ${input}`);
}
