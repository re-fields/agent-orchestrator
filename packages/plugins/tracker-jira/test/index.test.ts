import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { parseIdentifier } from "../src/parse.js";
import { adfToText } from "../src/adf.js";
import { stripHtml } from "../src/confluence.js";
import { create } from "../src/index.js";
import type { ProjectConfig } from "@composio/ao-core";

// ---------------------------------------------------------------------------
// parseIdentifier
// ---------------------------------------------------------------------------

describe("parseIdentifier", () => {
  it("parses a plain Jira issue key", () => {
    expect(parseIdentifier("PROJ-123")).toEqual({
      kind: "jira-issue",
      key: "PROJ-123",
    });
  });

  it("parses a Jira browse URL", () => {
    expect(
      parseIdentifier("https://myteam.atlassian.net/browse/PROJ-42"),
    ).toEqual({ kind: "jira-issue", key: "PROJ-42" });
  });

  it("parses a Jira board URL with selectedIssue", () => {
    expect(
      parseIdentifier(
        "https://myteam.atlassian.net/jira/software/projects/PROJ/boards/1?selectedIssue=PROJ-99",
      ),
    ).toEqual({ kind: "jira-issue", key: "PROJ-99" });
  });

  it("parses a Confluence page URL", () => {
    expect(
      parseIdentifier(
        "https://myteam.atlassian.net/wiki/spaces/SS/pages/5137694721/Page+Title",
      ),
    ).toEqual({ kind: "confluence-page", pageId: "5137694721" });
  });

  it("parses a Confluence edit-v2 URL", () => {
    expect(
      parseIdentifier(
        "https://myteam.atlassian.net/wiki/spaces/SS/pages/edit-v2/5137694721",
      ),
    ).toEqual({ kind: "confluence-page", pageId: "5137694721" });
  });

  it("throws on unrecognized input", () => {
    expect(() => parseIdentifier("not-a-key")).toThrow("Unrecognized");
  });

  it("throws on unrecognized URL", () => {
    expect(() =>
      parseIdentifier("https://example.com/some/path"),
    ).toThrow("Unrecognized");
  });
});

// ---------------------------------------------------------------------------
// adfToText
// ---------------------------------------------------------------------------

describe("adfToText", () => {
  it("returns empty string for null/undefined", () => {
    expect(adfToText(null)).toBe("");
    expect(adfToText(undefined)).toBe("");
  });

  it("returns string passthrough", () => {
    expect(adfToText("hello world")).toBe("hello world");
  });

  it("converts a simple paragraph", () => {
    const adf = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "Hello world" }],
        },
      ],
    };
    expect(adfToText(adf)).toBe("Hello world");
  });

  it("converts headings", () => {
    const adf = {
      type: "doc",
      content: [
        {
          type: "heading",
          attrs: { level: 2 },
          content: [{ type: "text", text: "Title" }],
        },
      ],
    };
    expect(adfToText(adf)).toBe("## Title");
  });

  it("applies bold/italic/code marks", () => {
    const adf = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "bold",
              marks: [{ type: "strong" }],
            },
            { type: "text", text: " and " },
            {
              type: "text",
              text: "italic",
              marks: [{ type: "em" }],
            },
            { type: "text", text: " and " },
            {
              type: "text",
              text: "code",
              marks: [{ type: "code" }],
            },
          ],
        },
      ],
    };
    expect(adfToText(adf)).toBe("**bold** and *italic* and `code`");
  });

  it("converts bullet lists", () => {
    const adf = {
      type: "doc",
      content: [
        {
          type: "bulletList",
          content: [
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [{ type: "text", text: "item 1" }],
                },
              ],
            },
            {
              type: "listItem",
              content: [
                {
                  type: "paragraph",
                  content: [{ type: "text", text: "item 2" }],
                },
              ],
            },
          ],
        },
      ],
    };
    expect(adfToText(adf)).toBe("- item 1\n- item 2");
  });

  it("converts code blocks", () => {
    const adf = {
      type: "doc",
      content: [
        {
          type: "codeBlock",
          attrs: { language: "typescript" },
          content: [{ type: "text", text: 'const x = 1;' }],
        },
      ],
    };
    expect(adfToText(adf)).toBe("```typescript\nconst x = 1;\n```");
  });

  it("converts links", () => {
    const adf = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "click here",
              marks: [{ type: "link", attrs: { href: "https://example.com" } }],
            },
          ],
        },
      ],
    };
    expect(adfToText(adf)).toBe("[click here](https://example.com)");
  });

  it("converts tables", () => {
    const adf = {
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "Name" }],
                    },
                  ],
                },
                {
                  type: "tableHeader",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "Value" }],
                    },
                  ],
                },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "foo" }],
                    },
                  ],
                },
                {
                  type: "tableCell",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "bar" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const result = adfToText(adf);
    expect(result).toContain("| Name | Value |");
    expect(result).toContain("| --- | --- |");
    expect(result).toContain("| foo | bar |");
  });
});

// ---------------------------------------------------------------------------
// stripHtml (Confluence storage format)
// ---------------------------------------------------------------------------

describe("stripHtml", () => {
  it("strips simple HTML tags", () => {
    expect(stripHtml("<p>Hello <b>world</b></p>")).toBe("Hello world");
  });

  it("replaces br and hr with newlines", () => {
    expect(stripHtml("line1<br/>line2<hr>line3")).toBe("line1\nline2\nline3");
  });

  it("decodes HTML entities", () => {
    expect(stripHtml("&amp; &lt; &gt; &quot; &#39;")).toBe('& < > " \'');
  });

  it("handles list items", () => {
    expect(stripHtml("<ul><li>one</li><li>two</li></ul>")).toBe("- one\n- two");
  });

  it("collapses multiple blank lines", () => {
    expect(stripHtml("<p>a</p>\n\n\n\n<p>b</p>")).toBe("a\n\nb");
  });
});

// ---------------------------------------------------------------------------
// Tracker integration (with fetch mocks)
// ---------------------------------------------------------------------------

describe("Jira Tracker", () => {
  const mockProject: ProjectConfig = {
    repo: "myorg/myrepo",
    path: "/tmp/myrepo",
    tracker: {
      plugin: "jira",
      baseUrl: "https://myteam.atlassian.net",
      email: "user@example.com",
      apiTokenEnvVar: "TEST_JIRA_TOKEN",
    },
  };

  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    process.env["TEST_JIRA_TOKEN"] = "test-token-123";
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env["TEST_JIRA_TOKEN"];
  });

  function mockFetch(handler: (url: string) => unknown) {
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = handler(url);
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
  }

  function mockFetchWithStatus(status: number, body: unknown = {}) {
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify(body), {
        status,
        statusText: status === 404 ? "Not Found" : "Error",
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
  }

  const jiraIssuePayload = {
    key: "PROJ-123",
    fields: {
      summary: "Fix login bug",
      description: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: "Users cannot log in" }],
          },
        ],
      },
      status: {
        name: "In Progress",
        statusCategory: { key: "indeterminate" },
      },
      labels: ["bug", "urgent"],
      assignee: { displayName: "Alice", emailAddress: "alice@example.com" },
      priority: { name: "High", id: "2" },
    },
  };

  const confluencePagePayload = {
    id: "5137694721",
    title: "Migration Guide",
    status: "current",
    body: {
      storage: {
        value: "<p>Step 1: <b>Back up</b> the database.</p><p>Step 2: Run migrations.</p>",
      },
    },
  };

  describe("getIssue", () => {
    it("fetches a Jira issue by key", async () => {
      mockFetch(() => jiraIssuePayload);
      const tracker = create();
      const issue = await tracker.getIssue("PROJ-123", mockProject);

      expect(issue.id).toBe("PROJ-123");
      expect(issue.title).toBe("Fix login bug");
      expect(issue.description).toBe("Users cannot log in");
      expect(issue.state).toBe("in_progress");
      expect(issue.labels).toEqual(["bug", "urgent"]);
      expect(issue.assignee).toBe("Alice");
      expect(issue.url).toBe("https://myteam.atlassian.net/browse/PROJ-123");
    });

    it("fetches a Confluence page", async () => {
      mockFetch(() => confluencePagePayload);
      const tracker = create();
      const issue = await tracker.getIssue(
        "https://myteam.atlassian.net/wiki/spaces/SS/pages/5137694721/Migration+Guide",
        mockProject,
      );

      expect(issue.id).toBe("confluence:5137694721");
      expect(issue.title).toBe("Migration Guide");
      expect(issue.labels).toEqual(["confluence"]);
      expect(issue.description).toContain("Back up");
      expect(issue.state).toBe("open");
    });

    it("throws on 404", async () => {
      mockFetchWithStatus(404);
      const tracker = create();
      await expect(tracker.getIssue("PROJ-999", mockProject)).rejects.toThrow(
        "Issue PROJ-999 not found",
      );
    });

    it("throws on auth failure", async () => {
      mockFetchWithStatus(401);
      const tracker = create();
      await expect(tracker.getIssue("PROJ-123", mockProject)).rejects.toThrow(
        "Jira authentication failed",
      );
    });
  });

  describe("isCompleted", () => {
    it("returns true for done status", async () => {
      const donePayload = {
        ...jiraIssuePayload,
        fields: {
          ...jiraIssuePayload.fields,
          status: {
            name: "Done",
            statusCategory: { key: "done" },
          },
        },
      };
      mockFetch(() => donePayload);
      const tracker = create();
      expect(await tracker.isCompleted("PROJ-123", mockProject)).toBe(true);
    });

    it("returns false for in-progress status", async () => {
      mockFetch(() => jiraIssuePayload);
      const tracker = create();
      expect(await tracker.isCompleted("PROJ-123", mockProject)).toBe(false);
    });

    it("returns true for non-current Confluence page", async () => {
      const archivedPage = { ...confluencePagePayload, status: "archived" };
      mockFetch(() => archivedPage);
      const tracker = create();
      expect(
        await tracker.isCompleted(
          "https://myteam.atlassian.net/wiki/spaces/SS/pages/5137694721",
          mockProject,
        ),
      ).toBe(true);
    });
  });

  describe("issueUrl", () => {
    it("builds Jira browse URL", () => {
      const tracker = create();
      expect(tracker.issueUrl("PROJ-123", mockProject)).toBe(
        "https://myteam.atlassian.net/browse/PROJ-123",
      );
    });

    it("builds Confluence page URL", () => {
      const tracker = create();
      expect(
        tracker.issueUrl(
          "https://myteam.atlassian.net/wiki/spaces/SS/pages/5137694721",
          mockProject,
        ),
      ).toBe("https://myteam.atlassian.net/wiki/spaces/_/pages/5137694721");
    });
  });

  describe("issueLabel", () => {
    it("extracts Jira key from browse URL", () => {
      const tracker = create();
      expect(
        tracker.issueLabel!(
          "https://myteam.atlassian.net/browse/PROJ-123",
          mockProject,
        ),
      ).toBe("PROJ-123");
    });

    it("extracts Confluence page ID", () => {
      const tracker = create();
      expect(
        tracker.issueLabel!(
          "https://myteam.atlassian.net/wiki/spaces/SS/pages/5137694721",
          mockProject,
        ),
      ).toBe("Confluence:5137694721");
    });
  });

  describe("branchName", () => {
    it("generates branch name for Jira issue", () => {
      const tracker = create();
      expect(tracker.branchName("PROJ-123", mockProject)).toBe("feat/proj-123");
    });

    it("generates branch name for Confluence page", () => {
      const tracker = create();
      expect(
        tracker.branchName(
          "https://myteam.atlassian.net/wiki/spaces/SS/pages/5137694721",
          mockProject,
        ),
      ).toBe("feat/confluence-5137694721");
    });
  });

  describe("generatePrompt", () => {
    it("generates prompt for Jira issue", async () => {
      mockFetch(() => jiraIssuePayload);
      const tracker = create();
      const prompt = await tracker.generatePrompt("PROJ-123", mockProject);

      expect(prompt).toContain("Jira issue PROJ-123");
      expect(prompt).toContain("Fix login bug");
      expect(prompt).toContain("Users cannot log in");
      expect(prompt).toContain("Labels: bug, urgent");
    });

    it("generates prompt for Confluence page", async () => {
      mockFetch(() => confluencePagePayload);
      const tracker = create();
      const prompt = await tracker.generatePrompt(
        "https://myteam.atlassian.net/wiki/spaces/SS/pages/5137694721",
        mockProject,
      );

      expect(prompt).toContain("Confluence page");
      expect(prompt).toContain("Migration Guide");
      expect(prompt).toContain("Back up");
    });
  });

  describe("state mapping", () => {
    it("maps 'new' to 'open'", async () => {
      const payload = {
        ...jiraIssuePayload,
        fields: {
          ...jiraIssuePayload.fields,
          status: { name: "To Do", statusCategory: { key: "new" } },
        },
      };
      mockFetch(() => payload);
      const tracker = create();
      const issue = await tracker.getIssue("PROJ-1", mockProject);
      expect(issue.state).toBe("open");
    });

    it("maps 'indeterminate' to 'in_progress'", async () => {
      mockFetch(() => jiraIssuePayload);
      const tracker = create();
      const issue = await tracker.getIssue("PROJ-1", mockProject);
      expect(issue.state).toBe("in_progress");
    });

    it("maps 'done' to 'closed'", async () => {
      const payload = {
        ...jiraIssuePayload,
        fields: {
          ...jiraIssuePayload.fields,
          status: { name: "Done", statusCategory: { key: "done" } },
        },
      };
      mockFetch(() => payload);
      const tracker = create();
      const issue = await tracker.getIssue("PROJ-1", mockProject);
      expect(issue.state).toBe("closed");
    });
  });
});
