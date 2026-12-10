import { describe, expect, it } from "vitest";
import {
  canonicalToTiptap,
  tiptapToCanonical,
} from "../apps/cms/src/lib/article-content";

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
