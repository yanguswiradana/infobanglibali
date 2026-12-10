import { describe, expect, it } from "vitest";
import {
  canonicalToTiptap,
  tiptapToCanonical,
} from "../apps/cms/src/lib/article-content";
import { ARTICLE_LIMITS } from "../packages/domain/src/articles.js";
import { canonicalDocSchema } from "../packages/validation/src/articles.js";

describe("Tiptap canonical mapping", () => {
  it("maps allowed blocks and preserves marks", () => {
    const doc = tiptapToCanonical({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Hello ", marks: [{ type: "bold" }] },
            {
              type: "text",
              text: "world",
              marks: [
                { type: "link", attrs: { href: "https://bangli.go.id/x" } },
              ],
            },
          ],
        },
        {
          type: "heading",
          attrs: { level: 2 },
          content: [{ type: "text", text: "Sub" }],
        },
      ],
    });
    expect(doc.version).toBe(1);
    expect(doc.blocks).toHaveLength(2);
    expect(doc.blocks[0]).toEqual({
      type: "paragraph",
      text: [
        { text: "Hello ", marks: [{ type: "bold" }] },
        {
          text: "world",
          marks: [{ type: "link", href: "https://bangli.go.id/x" }],
        },
      ],
    });
  });

  it("clamps heading levels and drops unsafe links", () => {
    const doc = tiptapToCanonical({
      type: "doc",
      content: [
        {
          type: "heading",
          attrs: { level: 9 },
          content: [{ type: "text", text: "Big" }],
        },
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "evil",
              marks: [{ type: "link", attrs: { href: "javascript:alert(1)" } }],
            },
            {
              type: "text",
              text: "ok",
              marks: [{ type: "link", attrs: { href: "https://a.test/" } }],
            },
          ],
        },
      ],
    });
    expect(doc.blocks[0]).toMatchObject({ type: "heading", level: 1 });
    const paragraph = doc.blocks[1];
    expect(paragraph?.type).toBe("paragraph");
    if (paragraph?.type === "paragraph") {
      expect(paragraph.text[0]?.marks).toEqual([]);
      expect(paragraph.text[1]?.marks).toEqual([
        { type: "link", href: "https://a.test/" },
      ]);
    }
  });

  it("drops unknown nodes, scripts and iframes with their subtrees", () => {
    const doc = tiptapToCanonical({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Keep" }] },
        { type: "image", attrs: { src: "https://evil.test/x.png" } },
        { type: "iframe", attrs: { src: "https://evil.test/" } },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "x", marks: [{ type: "underline" }] },
          ],
        },
      ],
    });
    expect(doc.blocks).toHaveLength(2);
    expect(doc.blocks[1]).toEqual({
      type: "paragraph",
      text: [{ text: "x", marks: [] }],
    });
  });

  it("round-trips canonical content through Tiptap JSON", () => {
    const canonical = {
      version: 1 as const,
      blocks: [
        {
          type: "paragraph" as const,
          text: [{ text: "Intro", marks: [] as never[] }],
        },
        {
          type: "bulletList" as const,
          items: [
            { text: [{ text: "One", marks: [{ type: "bold" as const }] }] },
            { text: [{ text: "Two", marks: [] as never[] }] },
          ],
        },
        {
          type: "blockquote" as const,
          blocks: [
            {
              type: "paragraph" as const,
              text: [{ text: "Quote", marks: [] as never[] }],
            },
          ],
        },
      ],
    };
    const tiptap = canonicalToTiptap(canonical);
    expect(tiptap.type).toBe("doc");
    const back = tiptapToCanonical(tiptap);
    expect(back).toEqual(canonical);
  });

  it("converts hard breaks to newline runs and back", () => {
    const doc = tiptapToCanonical({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "a" },
            { type: "hardBreak" },
            { type: "text", text: "b" },
          ],
        },
      ],
    });
    expect(doc.blocks[0]).toEqual({
      type: "paragraph",
      text: [
        { text: "a", marks: [] },
        { text: "\n", marks: [] },
        { text: "b", marks: [] },
      ],
    });
    const tiptap = canonicalToTiptap(doc);
    const paragraph = tiptap.content?.[0];
    expect(paragraph?.content?.some((node) => node.type === "hardBreak")).toBe(
      true,
    );
  });
});

function nestedList(
  levels: number,
  leaf: string,
): {
  type: string;
  content: unknown[];
} {
  let node: { type: string; content: unknown[] } = {
    type: "paragraph",
    content: [{ type: "text", text: leaf }],
  };
  for (let level = 0; level < levels; level += 1) {
    node = {
      type: "bulletList",
      content: [
        {
          type: "listItem",
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: `L${level}` }],
            },
            node,
          ],
        },
      ],
    };
  }
  return node;
}

interface NestableBlock {
  type: string;
  items?: { children?: NestableBlock[] }[];
}

function maxListNesting(blocks: NestableBlock[]): number {
  let max = 0;
  for (const block of blocks) {
    if (block.type !== "bulletList" && block.type !== "orderedList") continue;
    for (const item of block.items ?? []) {
      max = Math.max(max, 1 + maxListNesting(item.children ?? []));
    }
  }
  return max;
}

describe("Tiptap mapping bounds", () => {
  it("clips oversized text runs and keeps the document valid", () => {
    const doc = tiptapToCanonical({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "x".repeat(60_000) }],
        },
      ],
    });
    expect(canonicalDocSchema.safeParse(doc).success).toBe(true);
    const block = doc.blocks[0];
    expect(block?.type).toBe("paragraph");
    if (block?.type === "paragraph") {
      expect(block.text[0]?.text.length).toBeLessThanOrEqual(
        ARTICLE_LIMITS.maxBlockTextLength,
      );
    }
  });

  it("bounds total document text and block count", () => {
    const bigDoc = tiptapToCanonical({
      type: "doc",
      content: Array.from({ length: 150 }, (_, i) => ({
        type: "paragraph",
        content: [{ type: "text", text: "y".repeat(5_000) + i }],
      })),
    });
    expect(canonicalDocSchema.safeParse(bigDoc).success).toBe(true);
    expect(bigDoc.blocks.length).toBeLessThanOrEqual(ARTICLE_LIMITS.maxBlocks);
    let textLength = 0;
    for (const block of bigDoc.blocks) {
      if (block.type === "paragraph" || block.type === "heading") {
        for (const run of block.text) textLength += run.text.length;
      } else if (block.type === "blockquote") {
        for (const paragraph of block.blocks) {
          for (const run of paragraph.text) textLength += run.text.length;
        }
      }
    }
    expect(textLength).toBeLessThanOrEqual(ARTICLE_LIMITS.maxTextLength);
  });

  it("caps runs and marks per block", () => {
    const manyRuns = tiptapToCanonical({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: Array.from({ length: 100 }, () => ({
            type: "text",
            text: "a",
          })),
        },
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "b",
              marks: Array.from({ length: 40 }, () => ({ type: "bold" })),
            },
          ],
        },
      ],
    });
    expect(canonicalDocSchema.safeParse(manyRuns).success).toBe(true);
    const first = manyRuns.blocks[0];
    if (first?.type === "paragraph") {
      expect(first.text.length).toBeLessThanOrEqual(64);
    }
    const second = manyRuns.blocks[1];
    if (second?.type === "paragraph") {
      expect(second.text[0]?.marks.length).toBeLessThanOrEqual(32);
    }
  });

  it("keeps one level of nested lists and truncates deeper nesting", () => {
    const oneLevel = tiptapToCanonical({
      type: "doc",
      content: [nestedList(2, "child paragraph")],
    });
    expect(canonicalDocSchema.safeParse(oneLevel).success).toBe(true);
    const outer = oneLevel.blocks[0];
    expect(outer?.type).toBe("bulletList");
    if (outer?.type === "bulletList") {
      expect(outer.items[0]?.children).toHaveLength(1);
    }

    const deep = tiptapToCanonical({
      type: "doc",
      content: [nestedList(6, "deep text")],
    });
    expect(canonicalDocSchema.safeParse(deep).success).toBe(true);
    expect(maxListNesting(deep.blocks as NestableBlock[])).toBeLessThanOrEqual(
      ARTICLE_LIMITS.maxDepth + 1,
    );
  });

  it("drops disallowed wrappers but keeps inline text", () => {
    const doc = tiptapToCanonical({
      type: "doc",
      content: [
        {
          type: "section",
          content: [
            { type: "paragraph", content: [{ type: "text", text: "wrapped" }] },
          ],
        },
        {
          type: "paragraph",
          content: [
            { type: "image", attrs: { src: "https://evil.test/x.png" } },
            { type: "text", text: "kept" },
          ],
        },
      ],
    });
    expect(doc.blocks).toHaveLength(1);
    expect(doc.blocks[0]).toEqual({
      type: "paragraph",
      text: [{ text: "kept", marks: [] }],
    });
  });
});
