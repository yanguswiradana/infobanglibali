import { describe, expect, it } from "vitest";
import {
  ArticleBody,
  articlePlainText,
} from "../packages/content-renderer/src/render.js";
import type { CanonicalDoc } from "../packages/domain/src/articles.js";

type El = { type: unknown; props: Record<string, unknown> };

function childrenOf(el: El | null): unknown[] {
  if (!el || typeof el !== "object") return [];
  const children = (el.props as { children?: unknown }).children;
  return Array.isArray(children)
    ? children
    : children === undefined
      ? []
      : [children];
}

const doc: CanonicalDoc = {
  version: 1,
  blocks: [
    { type: "heading", level: 2, text: [{ text: "Judul", marks: [] }] },
    {
      type: "paragraph",
      text: [
        { text: "Aman ", marks: [] },
        { text: "tebal", marks: [{ type: "bold" }] },
        {
          text: "tautan",
          marks: [{ type: "link", href: "https://bangli.go.id/x" }],
        },
        {
          text: "jahat",
          marks: [{ type: "link", href: "javascript:alert(1)" }],
        },
      ],
    },
    {
      type: "bulletList",
      items: [{ text: [{ text: "Satu", marks: [{ type: "italic" }] }] }],
    },
    {
      type: "blockquote",
      blocks: [{ type: "paragraph", text: [{ text: "Kutipan", marks: [] }] }],
    },
  ],
};

describe("M03 safe renderer", () => {
  it("renders allowlisted structure without raw HTML", () => {
    const tree = ArticleBody({ doc }) as unknown as El;
    expect(tree.type).toBe("div");
    const [h2, p, ul, quote] = childrenOf(tree) as El[];
    expect((h2 as El).type).toBe("h2");
    expect((p as El).type).toBe("p");
    expect((ul as El).type).toBe("ul");
    expect((quote as El).type).toBe("blockquote");
    const runs = childrenOf(p as El);
    expect(runs[1]).toMatchObject({ type: "strong" });
    const goodLink = runs[2] as El;
    expect(goodLink.type).toBe("a");
    expect(goodLink.props).toMatchObject({
      href: "https://bangli.go.id/x",
      rel: "noopener noreferrer",
    });
    const badLink = runs[3];
    expect(typeof badLink === "object" && (badLink as El).type).not.toBe("a");
  });

  it("fails safe on unknown blocks and versions", () => {
    const unknown = ArticleBody({
      doc: { version: 1, blocks: [{ type: "image" }] },
    } as unknown as CanonicalDoc) as unknown as El;
    expect(childrenOf(unknown).every((child) => child === null)).toBe(true);
    expect(
      ArticleBody({
        doc: { version: 99, blocks: [] },
      } as unknown as CanonicalDoc),
    ).toBeNull();
  });

  it("extracts plain text without markup", () => {
    const text = articlePlainText(doc);
    expect(text).toContain("Judul");
    expect(text).toContain("Kutipan");
    expect(text).not.toContain("<");
  });
});
