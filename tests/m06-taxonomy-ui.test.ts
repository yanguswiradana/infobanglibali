import { describe, expect, it } from "vitest";
import {
  buildTree,
  describeTaxonomyError,
  flattenTree,
  isDescendantOf,
  normalizeSlugPreview,
  roleCapabilities,
  validateClassification,
  validateMoveLocal,
  type FlatTerm,
} from "../apps/cms/src/lib/taxonomy-tree";

function term(
  id: string,
  parentId: string | null,
  name = id,
  version = 1,
): FlatTerm {
  return {
    id,
    parentId,
    name,
    slug: normalizeSlugPreview(name) || id,
    state: "active",
    version,
  };
}

describe("taxonomy tree (Lane E, pure, no fixtures)", () => {
  it("builds sorted roots and keeps orphans at root", () => {
    const roots = buildTree([
      term("c2", "missing", "Kintamani"),
      term("c1", null, "Bangli"),
      term("c3", "c1", "Susut"),
    ]);
    expect(roots.map((r) => r.id)).toEqual(["c1", "c2"]);
    expect(roots[0]?.children.map((c) => c.id)).toEqual(["c3"]);
    expect(roots[0]?.children[0]?.depth).toBe(1);
  });

  it("flattens with path labels", () => {
    const roots = buildTree([
      term("a", null, "Bangli"),
      term("b", "a", "Susut"),
    ]);
    const flat = flattenTree(roots);
    expect(flat.map((f) => f.label)).toEqual([
      "Bangli",
      "Bangli / Susut",
    ]);
  });

  it("detects descendants for cycle rejection", () => {
    const roots = buildTree([
      term("a", null, "A"),
      term("b", "a", "B"),
      term("c", "b", "C"),
    ]);
    expect(isDescendantOf(roots, "a", "c")).toBe(true);
    expect(isDescendantOf(roots, "c", "a")).toBe(false);
  });

  it("rejects self-parent moves", () => {
    const roots = buildTree([term("a", null, "A")]);
    const check = validateMoveLocal(roots, "category", "a", "a");
    expect(check.ok).toBe(false);
    expect(check.reason).toMatch(/sendiri/);
  });

  it("rejects cyclic moves", () => {
    const roots = buildTree([
      term("a", null, "A"),
      term("b", "a", "B"),
    ]);
    const check = validateMoveLocal(roots, "category", "a", "b");
    expect(check.ok).toBe(false);
    expect(check.reason).toMatch(/siklus/);
  });

  it("rejects category moves beyond depth 2", () => {
    const roots = buildTree([
      term("a", null, "A"),
      term("b", "a", "B"),
      term("c", "b", "C"),
      term("d", null, "D"),
    ]);
    // c is already at depth 2; moving d under c would place d at depth 3.
    const check = validateMoveLocal(roots, "category", "d", "c");
    expect(check.ok).toBe(false);
    expect(check.reason).toMatch(/kedalaman/);
  });

  it("allows valid moves to root", () => {
    const roots = buildTree([
      term("a", null, "A"),
      term("b", "a", "B"),
    ]);
    expect(validateMoveLocal(roots, "region", "b", null).ok).toBe(true);
  });
});

describe("role capabilities (owner read-only, staff suggest, admin manage)", () => {
  it("gives admin full management", () => {
    const caps = roleCapabilities("admin");
    expect(caps.canManage).toBe(true);
    expect(caps.canSuggest).toBe(true);
    expect(caps.readOnly).toBe(false);
  });

  it("limits staff to read + suggest", () => {
    const caps = roleCapabilities("staff");
    expect(caps.canRead).toBe(true);
    expect(caps.canSuggest).toBe(true);
    expect(caps.canManage).toBe(false);
    expect(caps.manageDisabledReason).toMatch(/Staf/);
  });

  it("keeps owner read-only", () => {
    const caps = roleCapabilities("owner");
    expect(caps.canRead).toBe(true);
    expect(caps.canSuggest).toBe(false);
    expect(caps.canManage).toBe(false);
    expect(caps.readOnly).toBe(true);
  });
});

describe("classification rules (mirror taxonomyGate)", () => {
  it("requires exactly one primary category", () => {
    const issues = validateClassification({
      primaryCategoryId: null,
      secondaryCategoryIds: [],
      primaryRegionId: null,
      tagIds: [],
    });
    expect(issues.some((i) => i.field === "primaryCategoryId")).toBe(true);
  });

  it("caps secondary categories at 3 and tags at 10", () => {
    const issues = validateClassification({
      primaryCategoryId: "p",
      secondaryCategoryIds: ["s1", "s2", "s3", "s4"],
      primaryRegionId: "r",
      tagIds: Array.from({ length: 11 }, (_, i) => `t${i}`),
    });
    expect(issues.some((i) => i.field === "secondaryCategoryIds")).toBe(true);
    expect(issues.some((i) => i.field === "tagIds")).toBe(true);
  });

  it("rejects duplicates and primary/secondary overlap", () => {
    const issues = validateClassification({
      primaryCategoryId: "p",
      secondaryCategoryIds: ["p", "s1", "s1"],
      primaryRegionId: null,
      tagIds: ["t1", "t1"],
    });
    expect(issues.length).toBeGreaterThan(0);
  });

  it("accepts a complete valid classification", () => {
    const issues = validateClassification(
      {
        primaryCategoryId: "p",
        secondaryCategoryIds: ["s1", "s2"],
        primaryRegionId: "r",
        tagIds: ["t1", "t2"],
      },
      { regionRequired: true },
    );
    expect(issues).toEqual([]);
  });
});

describe("taxonomy error copy (Bahasa Indonesia, honest states)", () => {
  it("marks missing Lane D seams as unavailable", () => {
    const described = describeTaxonomyError({ status: 404 });
    expect(described.tone).toBe("unavailable");
  });

  it("marks conflicts for reload", () => {
    const described = describeTaxonomyError({ status: 409 });
    expect(described.tone).toBe("conflict");
    expect(described.message).toMatch(/Muat ulang/);
  });

  it("marks denials distinctly", () => {
    expect(describeTaxonomyError({ status: 403 }).tone).toBe("denied");
    expect(describeTaxonomyError({ status: 401 }).tone).toBe("denied");
  });
});

describe("slug normalization preview", () => {
  it("lowercases and hyphenates", () => {
    expect(normalizeSlugPreview("  Jelajah Bangli!  ")).toBe("jelajah-bangli");
  });
});
