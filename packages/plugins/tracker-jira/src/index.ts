/**
 * tracker-jira plugin — Jira Cloud + Confluence as an issue tracker.
 *
 * Uses the Jira REST API v3 and Confluence REST API v2 with Basic auth
 * (email + API token).
 */

import type { PluginModule, Tracker, Issue, ProjectConfig } from "@composio/ao-core";
import { getAuthConfig, makeAuthHeader } from "./auth.js";
import { parseIdentifier } from "./parse.js";
import { adfToText } from "./adf.js";
import { fetchConfluencePage } from "./confluence.js";

// ---------------------------------------------------------------------------
// Jira REST API helpers
// ---------------------------------------------------------------------------

interface JiraIssueResponse {
  key: string;
  fields: {
    summary: string;
    description: unknown; // ADF document
    status: {
      name: string;
      statusCategory: { key: string };
    };
    labels: string[];
    assignee?: { displayName?: string; emailAddress?: string } | null;
    priority?: { name?: string; id?: string } | null;
  };
}

function mapJiraState(
  statusCategoryKey: string,
): Issue["state"] {
  switch (statusCategoryKey) {
    case "done":
      return "closed";
    case "indeterminate":
      return "in_progress";
    case "new":
    default:
      return "open";
  }
}

async function fetchJiraIssue(
  key: string,
  auth: { baseUrl: string; email: string; apiToken: string },
): Promise<JiraIssueResponse> {
  const url = `${auth.baseUrl}/rest/api/3/issue/${encodeURIComponent(key)}`;

  const res = await fetch(url, {
    headers: {
      Authorization: makeAuthHeader(auth),
      Accept: "application/json",
    },
  });

  if (res.status === 404) {
    throw new Error(`Issue ${key} not found`);
  }

  if (res.status === 401 || res.status === 403) {
    throw new Error("Jira authentication failed");
  }

  if (!res.ok) {
    throw new Error(`Jira API error: ${res.status} ${res.statusText}`);
  }

  return (await res.json()) as JiraIssueResponse;
}

function jiraIssueToIssue(
  data: JiraIssueResponse,
  baseUrl: string,
): Issue {
  return {
    id: data.key,
    title: data.fields.summary,
    description: adfToText(data.fields.description),
    url: `${baseUrl}/browse/${data.key}`,
    state: mapJiraState(data.fields.status.statusCategory.key),
    labels: data.fields.labels ?? [],
    assignee: data.fields.assignee?.displayName ?? data.fields.assignee?.emailAddress,
  };
}

// ---------------------------------------------------------------------------
// Tracker implementation
// ---------------------------------------------------------------------------

function createJiraTracker(): Tracker {
  return {
    name: "jira",

    async getIssue(identifier: string, project: ProjectConfig): Promise<Issue> {
      const auth = getAuthConfig(project);
      const parsed = parseIdentifier(identifier);

      if (parsed.kind === "confluence-page") {
        const page = await fetchConfluencePage(parsed.pageId, auth);
        return {
          id: `confluence:${page.id}`,
          title: page.title,
          description: page.bodyText,
          url: `${auth.baseUrl}/wiki/spaces/_/pages/${page.id}`,
          state: page.status !== "current" ? "closed" : "open",
          labels: ["confluence"],
        };
      }

      // Jira issue
      const data = await fetchJiraIssue(parsed.key, auth);
      return jiraIssueToIssue(data, auth.baseUrl);
    },

    async isCompleted(identifier: string, project: ProjectConfig): Promise<boolean> {
      const auth = getAuthConfig(project);
      const parsed = parseIdentifier(identifier);

      if (parsed.kind === "confluence-page") {
        const page = await fetchConfluencePage(parsed.pageId, auth);
        return page.status !== "current";
      }

      const data = await fetchJiraIssue(parsed.key, auth);
      return data.fields.status.statusCategory.key === "done";
    },

    issueUrl(identifier: string, project: ProjectConfig): string {
      const auth = getAuthConfig(project);
      const parsed = parseIdentifier(identifier);

      if (parsed.kind === "confluence-page") {
        return `${auth.baseUrl}/wiki/spaces/_/pages/${parsed.pageId}`;
      }

      return `${auth.baseUrl}/browse/${parsed.key}`;
    },

    issueLabel(url: string, _project: ProjectConfig): string {
      // Confluence page URL
      const pageMatch = url.match(/\/pages\/(?:edit-v2\/)?(\d+)/);
      if (pageMatch) {
        return `Confluence:${pageMatch[1]}`;
      }

      // Jira browse URL — extract the issue key
      const browseMatch = url.match(/\/browse\/([A-Z][A-Z0-9_]+-\d+)/);
      if (browseMatch) {
        return browseMatch[1];
      }

      // selectedIssue query param
      try {
        const parsed = new URL(url);
        const selected = parsed.searchParams.get("selectedIssue");
        if (selected) return selected;
      } catch {
        // Not a URL
      }

      // Fallback
      const parts = url.split("/");
      return parts[parts.length - 1] ?? url;
    },

    branchName(identifier: string, _project: ProjectConfig): string {
      const parsed = parseIdentifier(identifier);

      if (parsed.kind === "confluence-page") {
        return `feat/confluence-${parsed.pageId}`;
      }

      return `feat/${parsed.key.toLowerCase()}`;
    },

    async generatePrompt(identifier: string, project: ProjectConfig): Promise<string> {
      const issue = await this.getIssue(identifier, project);
      const lines: string[] = [];

      if (issue.labels.includes("confluence")) {
        lines.push(
          `You are working on a task described in a Confluence page: ${issue.title}`,
          `Page URL: ${issue.url}`,
          "",
        );
        if (issue.description) {
          lines.push("## Page Content", "", issue.description);
        }
      } else {
        lines.push(
          `You are working on Jira issue ${issue.id}: ${issue.title}`,
          `Issue URL: ${issue.url}`,
          "",
        );
        if (issue.labels.length > 0) {
          lines.push(`Labels: ${issue.labels.join(", ")}`);
        }
        if (issue.description) {
          lines.push("## Description", "", issue.description);
        }
      }

      lines.push(
        "",
        "Please implement the changes described in this issue. When done, commit and push your changes.",
      );

      return lines.join("\n");
    },
  };
}

// ---------------------------------------------------------------------------
// Plugin module export
// ---------------------------------------------------------------------------

export const manifest = {
  name: "jira",
  slot: "tracker" as const,
  description: "Tracker plugin: Jira Cloud + Confluence",
  version: "0.1.0",
};

export function create(): Tracker {
  return createJiraTracker();
}

export default { manifest, create } satisfies PluginModule<Tracker>;
