/**
 * Jira Atlassian Document Format (ADF) → plain text / markdown converter.
 *
 * Handles the most common ADF node types returned by the Jira REST API v3.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface AdfNode {
  type: string;
  text?: string;
  content?: AdfNode[];
  attrs?: Record<string, any>;
  marks?: Array<{ type: string; attrs?: Record<string, any> }>;
}

/** Convert an ADF document (or fragment) to markdown-ish plain text. */
export function adfToText(adf: unknown): string {
  if (adf == null) return "";
  if (typeof adf === "string") return adf;

  const node = adf as AdfNode;
  if (!node.type) return "";

  return renderNode(node).trim();
}

function renderNode(node: AdfNode): string {
  switch (node.type) {
    case "doc":
      return renderChildren(node, "\n\n");

    case "paragraph":
      return renderChildren(node);

    case "heading": {
      const level = (node.attrs?.level as number) ?? 1;
      const prefix = "#".repeat(level);
      return `${prefix} ${renderChildren(node)}`;
    }

    case "text":
      return applyMarks(node.text ?? "", node.marks);

    case "hardBreak":
      return "\n";

    case "rule":
      return "---";

    case "bulletList":
      return renderListItems(node, "- ");

    case "orderedList":
      return renderOrderedListItems(node);

    case "listItem":
      return renderChildren(node, "\n");

    case "codeBlock": {
      const lang = (node.attrs?.language as string) ?? "";
      const code = renderChildren(node);
      return `\`\`\`${lang}\n${code}\n\`\`\``;
    }

    case "blockquote": {
      const inner = renderChildren(node, "\n");
      return inner
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
    }

    case "table":
      return renderTable(node);

    case "tableRow":
      return renderChildren(node, " | ");

    case "tableHeader":
    case "tableCell":
      return renderChildren(node);

    case "mention": {
      const mentionText =
        (node.attrs?.text as string) ?? (node.attrs?.id as string) ?? "";
      return mentionText;
    }

    case "inlineCard":
    case "mediaSingle":
    case "media":
      return (node.attrs?.url as string) ?? (node.attrs?.alt as string) ?? "";

    case "emoji":
      return (
        (node.attrs?.shortName as string) ?? (node.attrs?.text as string) ?? ""
      );

    default:
      // Unknown node — recurse into children if present
      return node.content ? renderChildren(node, "\n") : "";
  }
}

function renderChildren(node: AdfNode, separator = ""): string {
  if (!node.content) return "";
  return node.content.map(renderNode).join(separator);
}

function renderListItems(node: AdfNode, prefix: string): string {
  if (!node.content) return "";
  return node.content
    .map((item) => {
      const text = renderNode(item);
      // Indent nested lines
      const lines = text.split("\n");
      return (
        `${prefix}${lines[0]}` +
        (lines.length > 1
          ? "\n" + lines.slice(1).map((l) => `  ${l}`).join("\n")
          : "")
      );
    })
    .join("\n");
}

function renderOrderedListItems(node: AdfNode): string {
  if (!node.content) return "";
  return node.content
    .map((item, i) => {
      const text = renderNode(item);
      const lines = text.split("\n");
      return (
        `${i + 1}. ${lines[0]}` +
        (lines.length > 1
          ? "\n" + lines.slice(1).map((l) => `   ${l}`).join("\n")
          : "")
      );
    })
    .join("\n");
}

function renderTable(node: AdfNode): string {
  if (!node.content) return "";

  const rows = node.content.map((row) => {
    if (!row.content) return [];
    return row.content.map(renderNode);
  });

  if (rows.length === 0) return "";

  const result = rows.map((cells) => `| ${cells.join(" | ")} |`);

  // Insert header separator after first row
  if (rows.length > 0) {
    const sep = rows[0].map(() => "---");
    result.splice(1, 0, `| ${sep.join(" | ")} |`);
  }

  return result.join("\n");
}

function applyMarks(
  text: string,
  marks?: Array<{ type: string; attrs?: Record<string, any> }>,
): string {
  if (!marks || marks.length === 0) return text;

  let result = text;
  for (const mark of marks) {
    switch (mark.type) {
      case "strong":
        result = `**${result}**`;
        break;
      case "em":
        result = `*${result}*`;
        break;
      case "code":
        result = `\`${result}\``;
        break;
      case "strike":
        result = `~~${result}~~`;
        break;
      case "link": {
        const href = mark.attrs?.href as string;
        if (href) result = `[${result}](${href})`;
        break;
      }
      // underline, textColor, etc. — pass through
    }
  }
  return result;
}
