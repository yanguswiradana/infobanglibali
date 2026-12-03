import { describe, expect, it } from "vitest";
import { articleTypes, categories, stories } from "../src/lib/fixtures";
import {
  directoryCategories,
  searchStories,
  storiesForArticleType,
  storiesForDirectoryCategory,
} from "../src/lib/portal-discovery";

describe("public portal discovery", () => {
  it("keeps the reference categories and merges existing taxonomy without duplicates", () => {
    expect(directoryCategories).toEqual([
      "Nasional",
      "Ekonomi",
      "Hukum",
      "Kesehatan",
      "Kolaborasi",
      "Literasi",
      "Olahraga",
      "Pariwisata",
      "Pemerintahan",
      ...categories.filter(
        (category) => category !== "Semua" && category !== "Ekonomi",
      ),
    ]);
    expect(new Set(directoryCategories).size).toBe(directoryCategories.length);
    expect(storiesForDirectoryCategory("Hukum")).toEqual([]);
  });

  it("keeps local category, tag, and regional discovery useful", () => {
    expect(
      storiesForDirectoryCategory("Komunitas").map((story) => story.id),
    ).toEqual(["ruang-baca-bangli"]);
    expect(
      storiesForDirectoryCategory("Literasi").map((story) => story.id),
    ).toEqual(["ruang-baca-bangli"]);
    expect(
      storiesForDirectoryCategory("Kolaborasi").map((story) => story.id),
    ).toContain("ruang-baca-bangli");
  });

  it("gives every proposed article type a filtered synthetic story", () => {
    for (const type of articleTypes) {
      expect(storiesForArticleType(type.label)).not.toHaveLength(0);
    }
    expect(storiesForArticleType("Budaya").map((story) => story.id)).toEqual([
      "panggung-sore-bangli",
    ]);
  });

  it("searches title, category, tags, and both summary fields without results for an empty query", () => {
    expect(searchStories("kebun").map((story) => story.id)).toEqual([
      "pagi-di-kintamani",
      "pasar-pagi-susut",
      "kopi-dan-kebun",
    ]);
    expect(searchStories("lingkungan").map((story) => story.id)).toEqual([
      "pagi-di-kintamani",
      "jalur-air-tembuku",
    ]);
    expect(searchStories("Literasi").map((story) => story.id)).toEqual([
      "ruang-baca-bangli",
    ]);
    expect(
      searchStories("Catatan ilustratif").map((story) => story.id),
    ).toEqual(["pagi-di-kintamani"]);
    expect(searchStories("   ")).toEqual([]);
    expect(searchStories("tidak-ada-cerita")).toEqual([]);
    expect(searchStories("kebun", stories)).toHaveLength(3);
  });
});
