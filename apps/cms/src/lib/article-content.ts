import {
  ARTICLE_LIMITS,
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

/**
 * Structural caps mirrored from `canonicalDocSchema`. Keep in sync with
 * packages/validation/src/articles.ts; the server revalidates every save, these
 * caps only prevent the client from emitting obviously oversized documents.
 */
const MAX_PARAGRAPH_RUNS = 64;
const MAX_HEADING_RUNS = 16;
const MAX_LIST_ITEM_RUNS = 32;
const MAX_LIST_ITEMS = 32;
const MAX_LIST_ITEM_CHILDREN = 8;
const MAX_BLOCKQUOTE_PARAGRAPHS = 16;
const MAX_MARKS = 32;

/**
 * Nested list blocks are the only user-controlled block nesting, so the
 * canonical maximum depth maps directly onto list nesting.
 */
const MAX_LIST_NESTING = ARTICLE_LIMITS.maxDepth;

interface Budget {
  text: number;
  nodes: number;
}

function takeText(budget: Budget, text: string): string {
  const limit = Math.min(ARTICLE_LIMITS.maxBlockTextLength, budget.text);
  if (limit <= 0) return "";
  const clipped = text.length > limit ? text.slice(0, limit) : text;
  budget.text -= clipped.length;
  return clipped;
}

function toInlineText(
  nodes: TiptapNode[] | undefined,
  maxRuns: number,
  budget: Budget,
): InlineText[] {
  const runs: InlineText[] = [];
  for (const node of nodes ?? []) {
    if (runs.length >= maxRuns || budget.nodes <= 0 || budget.text <= 0) {
      break;
    }
    if (node.type === "text") {
      const marks: InlineText["marks"] = [];
      for (const mark of node.marks ?? []) {
        if (marks.length >= MAX_MARKS) break;
        if (mark.type === "bold") marks.push({ type: "bold" });
        else if (mark.type === "italic") marks.push({ type: "italic" });
        else if (mark.type === "link") {
          const href =
            typeof mark.attrs?.href === "string" ? mark.attrs.href : "";
          if (isAllowedArticleUrl(href)) marks.push({ type: "link", href });
        }
      }
      const text = takeText(
        budget,
        typeof node.text === "string" ? node.text : "",
      );
      if (text.length > 0 || marks.length > 0) {
        budget.nodes -= 1;
        runs.push({ text, marks });
      }
    } else if (node.type === "hardBreak") {
      const text = takeText(budget, "\n");
      if (text.length === 0) break;
      budget.nodes -= 1;
      runs.push({ text, marks: [] });
    }
  }
  return runs;
}

function toBlock(
  node: TiptapNode,
  depth: number,
  budget: Budget,
): CanonicalBlock | null {
  if (budget.nodes <= 0) return null;
  const block = buildBlock(node, depth, budget);
  if (block !== null) budget.nodes -= 1;
  return block;
}

function buildBlock(
  node: TiptapNode,
  depth: number,
  budget: Budget,
): CanonicalBlock | null {
  switch (node.type) {
    case "paragraph":
      return {
        type: "paragraph",
        text: toInlineText(node.content, MAX_PARAGRAPH_RUNS, budget),
      };
    case "heading": {
      const level = node.attrs?.level;
      const clamped = level === 1 || level === 2 || level === 3 ? level : 1;
      return {
        type: "heading",
        level: clamped,
        text: toInlineText(node.content, MAX_HEADING_RUNS, budget),
      };
    }
    case "bulletList":
    case "orderedList": {
      if (depth > MAX_LIST_NESTING || budget.nodes <= 0) return null;
      const items: { text: InlineText[]; children?: CanonicalBlock[] }[] = [];
      for (const child of node.content ?? []) {
        if (items.length >= MAX_LIST_ITEMS || budget.nodes <= 0) break;
        if (child.type !== "listItem") continue;
        const textSources = (child.content ?? []).flatMap((grand) =>
          grand.type === "paragraph" ? (grand.content ?? []) : [grand],
        );
        const itemText = toInlineText(
          textSources.filter(
            (grand) =>
              grand.type !== "bulletList" && grand.type !== "orderedList",
          ),
          MAX_LIST_ITEM_RUNS,
          budget,
        );
        const children: CanonicalBlock[] = [];
        for (const grand of (child.content ?? []).filter(
          (candidate) =>
            candidate.type === "bulletList" || candidate.type === "orderedList",
        )) {
          if (children.length >= MAX_LIST_ITEM_CHILDREN) break;
          const block = toBlock(grand, depth + 1, budget);
          if (block !== null) children.push(block);
        }
        budget.nodes -= 1;
        items.push({
          text: itemText,
          ...(children.length > 0 ? { children } : {}),
        });
      }
      return { type: node.type, items };
    }
    case "blockquote": {
      const paragraphs: { type: "paragraph"; text: InlineText[] }[] = [];
      for (const child of node.content ?? []) {
        if (paragraphs.length >= MAX_BLOCKQUOTE_PARAGRAPHS) break;
        if (budget.nodes <= 0) break;
        if (child.type !== "paragraph") continue;
        budget.nodes -= 1;
        paragraphs.push({
          type: "paragraph",
          text: toInlineText(child.content, MAX_PARAGRAPH_RUNS, budget),
        });
      }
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
  const budget: Budget = {
    text: ARTICLE_LIMITS.maxTextLength,
    nodes: ARTICLE_LIMITS.maxNodes,
  };
  const blocks: CanonicalBlock[] = [];
  for (const child of content) {
    if (blocks.length >= ARTICLE_LIMITS.maxBlocks || budget.nodes <= 0) break;
    const block = toBlock(child, 0, budget);
    if (block === null) continue;
    blocks.push(block);
  }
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
