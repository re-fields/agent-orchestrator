/**
 * Jira Cloud / Confluence authentication helpers.
 *
 * Reads baseUrl, email, and API token from project tracker config + env vars.
 */

import type { ProjectConfig } from "@composio/ao-core";

export interface AuthConfig {
  baseUrl: string;
  email: string;
  apiToken: string;
}

/** Extract Jira/Confluence auth config from the project's tracker settings. */
export function getAuthConfig(project: ProjectConfig): AuthConfig {
  const tracker = project.tracker;
  if (!tracker) {
    throw new Error("No tracker configuration found for this project");
  }

  const baseUrl = tracker.baseUrl as string | undefined;
  if (!baseUrl) {
    throw new Error("Jira tracker requires 'baseUrl' in tracker config");
  }

  const email =
    (tracker.email as string | undefined) ?? process.env["JIRA_EMAIL"];
  if (!email) {
    throw new Error(
      "Jira email not found. Set tracker.email in config or JIRA_EMAIL env var",
    );
  }

  const tokenEnvVar =
    (tracker.apiTokenEnvVar as string | undefined) ?? "JIRA_API_TOKEN";
  const apiToken = process.env[tokenEnvVar];
  if (!apiToken) {
    throw new Error(
      `Jira API token not found. Set the ${tokenEnvVar} environment variable`,
    );
  }

  return { baseUrl: baseUrl.replace(/\/+$/, ""), email, apiToken };
}

/** Build a Basic auth header value for Jira Cloud / Confluence. */
export function makeAuthHeader(auth: AuthConfig): string {
  const encoded = Buffer.from(`${auth.email}:${auth.apiToken}`).toString(
    "base64",
  );
  return `Basic ${encoded}`;
}
