import { categories, stories, type ArticleType, type Story } from "./fixtures";

const referenceCategories = [
  "Nasional",
  "Ekonomi",
  "Hukum",
  "Kesehatan",
  "Kolaborasi",
  "Literasi",
  "Olahraga",
  "Pariwisata",
  "Pemerintahan",
];

const categoryAliases: Record<string, readonly string[]> = {
  Kolaborasi: ["Komunitas"],
  Pariwisata: ["Jelajah Bangli"],
};

export const directoryCategories = [
  ...new Set([
    ...referenceCategories,
    ...categories.filter((category) => category !== "Semua"),
  ]),
];

export function storiesForDirectoryCategory(
  category: string,
  source: readonly Story[] = stories,
) {
  if (categories.includes(category)) {
    return source.filter((story) => story.category === category);
  }

  const terms = [category, ...(categoryAliases[category] ?? [])].map((term) =>
    term.toLocaleLowerCase("id"),
  );

  return source.filter((story) =>
    [story.category, ...story.tags].some((term) =>
      terms.includes(term.toLocaleLowerCase("id")),
    ),
  );
}

export function storiesForArticleType(
  type: ArticleType,
  source: readonly Story[] = stories,
) {
  return source.filter((story) => story.articleType === type);
}

export function searchStories(
  query: string,
  source: readonly Story[] = stories,
) {
  const term = query.trim().toLocaleLowerCase("id");
  if (!term) return [];

  return source.filter((story) =>
    [story.title, story.category, ...story.tags, story.deck, story.excerpt]
      .join(" ")
      .toLocaleLowerCase("id")
      .includes(term),
  );
}
