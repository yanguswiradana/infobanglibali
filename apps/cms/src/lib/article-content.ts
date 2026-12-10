import {
  isAllowedArticleUrl,
  type CanonicalBlock,
  type CanonicalDoc,
  type InlineText,
} from "@ibb/domain";

export type { CanonicalBlock, CanonicalDoc };

export interface TiptapNode {
  type?: string;
  attrs?: Record<string, unknown>;
  marks?: { type?: string; attrs?: Record<string, unknown> }[];
  text?: string;
  content?: TiptapNode[];
}

function toInlineText(nodes: TiptapNode[] | undefined): InlineText[] {
  const runs: InlineText[] = [];
  for (const node of nodes ?? []) {
    if (node.type === "text") {
      const marks: InlineText["marks"] = [];
      for (const mark of node.marks ?? []) {
        if (mark.type === "bold") marks.push({ type: "bold" });
        else if (mark.type === "italic") marks.push({ type: "italic" });
        else if (mark.type === "link") {
          const href =
            typeof mark.attrs?.href === "string" ? mark.attrs.href : "";
          if (isAllowedArticleUrl(href)) marks.push({ type: "link", href });
        }
      }
      const text = typeof node.text === "string" ? node.text : "";
      if (text.length > 0 || marks.length > 0) {
        runs.push({ text, marks });
      }
    } else if (node.type === "hardBreak") {
      runs.push({ text: "\n", marks: [] });
    }
  }
  return runs;
}

function toBlock(node: TiptapNode, depth: number): CanonicalBlock | null {
  if (depth > 4) return null;
  switch (node.type) {
    case "paragraph":
      return { type: "paragraph", text: toInlineText(node.content) };
    case "heading": {
      const level = node.attrs?.level;
      const clamped = level === 1 || level === 2 || level === 3 ? level : 1;
      return {
        type: "heading",
        level: clamped,
        text: toInlineText(node.content),
      };
    }
    case "bulletList":
    case "orderedList": {
      const items = (node.content ?? [])
        .filter((child) => child.type === "listItem")
        .map((child) => {
          const textSources = (child.content ?? []).flatMap((grand) =>
            grand.type === "paragraph" ? (grand.content ?? []) : [grand],
          );
          const text = toInlineText(
            textSources.filter(
              (grand) =>
                grand.type !== "bulletList" && grand.type !== "orderedList",
            ),
          );
          const children = (child.content ?? [])
            .filter(
              (grand) =>
                grand.type === "bulletList" || grand.type === "orderedList",
            )
            .map((grand) => toBlock(grand, depth + 1))
            .filter((block): block is CanonicalBlock => block !== null);
          return { text, ...(children.length > 0 ? { children } : {}) };
        });
      return { type: node.type, items };
    }
    case "blockquote": {
      const paragraphs = (node.content ?? [])
        .filter((child) => child.type === "paragraph")
        .map((child) => ({
          type: "paragraph" as const,
          text: toInlineText(child.content),
        }));
      if (paragraphs.length === 0) return null;
      return { type: "blockquote", blocks: paragraphs };
    }
    default:
      return null;
  }
}

export function tiptapToCanonical(root: unknown): CanonicalDoc {
  if (root === null || typeof root !== "object")
    return { version: 1, blocks: [] };
  const node = root as TiptapNode;
  const content = node.type === "doc" ? (node.content ?? []) : [node];
  const blocks = content
    .map((child) => toBlock(child, 0))
    .filter((block): block is CanonicalBlock => block !== null);
  return { version: 1, blocks };
}

function inlineToTiptap(runs: InlineText[]): TiptapNode[] {
  const out: TiptapNode[] = [];
  for (const run of runs) {
    const parts = run.text.split("\n");
    parts.forEach((part, index) => {
      if (index > 0) out.push({ type: "hardBreak" });
      if (part.length === 0) return;
      const marks = run.marks.map((mark) =>
        mark.type === "link"
          ? { type: "link", attrs: { href: mark.href } }
          : { type: mark.type },
      );
      out.push({
        type: "text",
        text: part,
        ...(marks.length > 0 ? { marks } : {}),
      });
    });
  }
  return out;
}

function blockToTiptap(block: CanonicalBlock): TiptapNode | null {
  switch (block.type) {
    case "paragraph":
      return { type: "paragraph", content: inlineToTiptap(block.text) };
    case "heading":
      return {
        type: "heading",
        attrs: { level: block.level },
        content: inlineToTiptap(block.text),
      };
    case "bulletList":
    case "orderedList":
      return {
        type: block.type,
        content: block.items.map((item) => ({
          type: "listItem",
          content: [
            { type: "paragraph", content: inlineToTiptap(item.text) },
            ...(item.children ?? [])
              .map((child) => blockToTiptap(child))
              .filter((node): node is TiptapNode => node !== null),
          ],
        })),
      };
    case "blockquote":
      return {
        type: "blockquote",
        content: block.blocks.map((paragraph) => ({
          type: "paragraph",
          content: inlineToTiptap(paragraph.text),
        })),
      };
    default:
      return null;
  }
}

export function canonicalToTiptap(doc: unknown): TiptapNode {
  if (
    doc === null ||
    typeof doc !== "object" ||
    (doc as { version?: unknown }).version !== 1 ||
    !Array.isArray((doc as { blocks?: unknown }).blocks)
  ) {
    return { type: "doc", content: [] };
  }
  const canonical = doc as CanonicalDoc;
  return {
    type: "doc",
    content: canonical.blocks
      .map((block) => blockToTiptap(block))
      .filter((node): node is TiptapNode => node !== null),
  };
}
