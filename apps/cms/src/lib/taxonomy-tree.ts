/**
 * Logika murni taksonomi Lane E (tanpa I/O, tanpa data contoh).
 *
 * Berkas ini hanya berisi fungsi deterministik untuk membangun pohon,
 * memvalidasi pemindahan, dan mengevaluasi hak peran. Semua data
 * berasal dari layanan runtime (Lane D) saat aplikasi berjalan; tidak
 * ada istilah bawaan di sini.
 */

export type TermKind = "category" | "region" | "tag";

export interface FlatTerm {
  id: string;
  parentId: string | null;
  name: string;
  slug: string;
  state: "active" | "archived";
  version: number;
}

export interface TermNode extends FlatTerm {
  depth: number;
  children: TermNode[];
}

export type Role = "owner" | "admin" | "staff";

export interface RoleCapabilities {
  canRead: boolean;
  canSuggest: boolean;
  canManage: boolean;
  canMergePropose: boolean;
  readOnly: boolean;
  manageDisabledReason: string | null;
  suggestDisabledReason: string | null;
}

/** Batas kedalaman: kategori ≤ 2 tingkat + akar; wilayah ≤ 4 tingkat. */
export const MAX_DEPTH: Record<Exclude<TermKind, "tag">, number> = {
  category: 2,
  region: 4,
};

/**
 * Kemampuan peran sesuai matriks RBAC:
 * Admin mengelola; Staf membaca + mengusulkan; Owner hanya membaca.
 */
export function roleCapabilities(role: Role): RoleCapabilities {
  if (role === "admin") {
    return {
      canRead: true,
      canSuggest: true,
      canManage: true,
      canMergePropose: true,
      readOnly: false,
      manageDisabledReason: null,
      suggestDisabledReason: null,
    };
  }
  if (role === "staff") {
    return {
      canRead: true,
      canSuggest: true,
      canManage: false,
      canMergePropose: false,
      readOnly: false,
      manageDisabledReason:
        "Peran Staf hanya dapat membaca dan mengusulkan. Perubahan dilakukan Admin.",
      suggestDisabledReason: null,
    };
  }
  return {
    canRead: true,
    canSuggest: false,
    canManage: false,
    canMergePropose: false,
    readOnly: true,
    manageDisabledReason:
      "Peran Owner hanya membaca pada modul ini. Perubahan dilakukan Admin.",
    suggestDisabledReason:
      "Peran Owner hanya membaca pada modul ini. Usulan dibuat oleh Staf atau Admin.",
  };
}

const collator = new Intl.Collator("id-ID", { sensitivity: "base" });

/** Bangun pohon dari daftar datar; yatim dianggap akar; urut abjad id-ID. */
export function buildTree(terms: FlatTerm[]): TermNode[] {
  const byId = new Map<string, TermNode>();
  for (const term of terms) {
    byId.set(term.id, { ...term, depth: 0, children: [] });
  }
  const roots: TermNode[] = [];
  for (const node of byId.values()) {
    const parent =
      node.parentId === null ? undefined : byId.get(node.parentId);
    if (parent && parent.id !== node.id) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }
  const sortRecursive = (nodes: TermNode[], depth: number): void => {
    nodes.sort((a, b) => collator.compare(a.name, b.name));
    for (const node of nodes) {
      node.depth = depth;
      sortRecursive(node.children, depth + 1);
    }
  };
  sortRecursive(roots, 0);
  return roots;
}

/** Ratakan pohon menjadi opsi pilihan berlabel jalur (untuk <select>). */
export function flattenTree(roots: TermNode[]): {
  id: string;
  label: string;
  depth: number;
  state: FlatTerm["state"];
  version: number;
}[] {
  const out: {
    id: string;
    label: string;
    depth: number;
    state: FlatTerm["state"];
    version: number;
  }[] = [];
  const walk = (nodes: TermNode[], trail: string[]): void => {
    for (const node of nodes) {
      const path = [...trail, node.name].join(" / ");
      out.push({
        id: node.id,
        label: path,
        depth: node.depth,
        state: node.state,
        version: node.version,
      });
      walk(node.children, [...trail, node.name]);
    }
  };
  walk(roots, []);
  return out;
}

/** Kedalaman maksimum subtree (akar = 0). */
export function subtreeHeight(node: TermNode): number {
  if (node.children.length === 0) return 0;
  return 1 + Math.max(...node.children.map(subtreeHeight));
}

/** Cari node dalam pohon. */
export function findNode(
  roots: TermNode[],
  id: string,
): TermNode | undefined {
  for (const node of roots) {
    if (node.id === id) return node;
    const found = findNode(node.children, id);
    if (found) return found;
  }
  return undefined;
}

/** Apakah `candidateId` berada di dalam subtree `ancestorId`? */
export function isDescendantOf(
  roots: TermNode[],
  ancestorId: string,
  candidateId: string,
): boolean {
  const ancestor = findNode(roots, ancestorId);
  if (!ancestor) return false;
  return findNode(ancestor.children, candidateId) !== undefined;
}

export interface MoveCheck {
  ok: boolean;
  reason: string | null;
}

/**
 * Validasi lokal sebelum memindahkan istilah ke induk baru.
 * Penolakan akhir tetap oleh layanan (kunci baris + If-Match).
 */
export function validateMoveLocal(
  roots: TermNode[],
  kind: Exclude<TermKind, "tag">,
  termId: string,
  newParentId: string | null,
): MoveCheck {
  const node = findNode(roots, termId);
  if (!node) {
    return { ok: false, reason: "Istilah tidak ditemukan. Muat ulang data." };
  }
  if (newParentId === termId) {
    return {
      ok: false,
      reason: "Istilah tidak dapat menjadi induk bagi dirinya sendiri.",
    };
  }
  if (newParentId !== null) {
    const parent = findNode(roots, newParentId);
    if (!parent) {
      return { ok: false, reason: "Induk baru tidak ditemukan." };
    }
    if (parent.state === "archived") {
      return {
        ok: false,
        reason: "Induk yang diarsipkan tidak dapat menampung istilah aktif.",
      };
    }
    if (isDescendantOf(roots, termId, newParentId)) {
      return {
        ok: false,
        reason:
          "Pemindahan ditolak: induk baru adalah turunan istilah ini (siklus).",
      };
    }
    const limit = MAX_DEPTH[kind];
    const nextDepth = parent.depth + 1;
    if (nextDepth + subtreeHeight(node) > limit) {
      return {
        ok: false,
        reason: `Pemindahan ditolak: melampaui kedalaman maksimum (${limit} tingkat di bawah akar untuk ${
          kind === "category" ? "kategori" : "wilayah"
        }).`,
      };
    }
  } else if (subtreeHeight(node) > MAX_DEPTH[kind]) {
    return {
      ok: false,
      reason: "Struktur saat ini melampaui batas kedalaman.",
    };
  }
  return { ok: true, reason: null };
}

/** Normalisasi slug: huruf kecil, spasi menjadi strip, tanpa karakter liar. */
export function normalizeSlugPreview(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
}

export interface ClassificationValue {
  primaryCategoryId: string | null;
  secondaryCategoryIds: string[];
  primaryRegionId: string | null;
  tagIds: string[];
}

export interface ClassificationIssue {
  field: string;
  message: string;
}

/**
 * Aturan kelengkapan klasifikasi (cerminan taxonomyGate kontrak Batch 2):
 * tepat 1 kategori utama, ≤3 sekunder, wilayah utama bila wajib, ≤10 tagar.
 */
export function validateClassification(
  value: ClassificationValue,
  options?: { regionRequired?: boolean },
): ClassificationIssue[] {
  const issues: ClassificationIssue[] = [];
  if (!value.primaryCategoryId) {
    issues.push({
      field: "primaryCategoryId",
      message: "Pilih tepat satu kategori utama.",
    });
  }
  const uniqueSecondary = [...new Set(value.secondaryCategoryIds)].filter(
    (id) => id !== value.primaryCategoryId,
  );
  if (uniqueSecondary.length !== value.secondaryCategoryIds.length) {
    issues.push({
      field: "secondaryCategoryIds",
      message: "Kategori sekunder tidak boleh duplikat atau sama dengan utama.",
    });
  }
  if (uniqueSecondary.length > 3) {
    issues.push({
      field: "secondaryCategoryIds",
      message: "Kategori sekunder maksimal 3.",
    });
  }
  if (options?.regionRequired && !value.primaryRegionId) {
    issues.push({
      field: "primaryRegionId",
      message: "Wilayah utama wajib diisi untuk berita ini.",
    });
  }
  const uniqueTags = new Set(value.tagIds);
  if (uniqueTags.size !== value.tagIds.length) {
    issues.push({
      field: "tagIds",
      message: "Tagar tidak boleh duplikat.",
    });
  }
  if (uniqueTags.size > 10) {
    issues.push({
      field: "tagIds",
      message: "Tagar maksimal 10.",
    });
  }
  return issues;
}

export type ErrorTone = "denied" | "unavailable" | "validation" | "conflict";

/** Pesan Bahasa Indonesia untuk kegagalan runtime (tanpa data contoh). */
export function describeTaxonomyError(input: {
  status: number;
  code?: string;
}): { tone: ErrorTone; message: string } {
  const { status, code } = input;
  if (status === 0) {
    return {
      tone: "unavailable",
      message: "Layanan tidak dapat dihubungi. Periksa koneksi lalu muat ulang.",
    };
  }
  if (status === 401) {
    return { tone: "denied", message: "Sesi tidak valid. Masuk kembali." };
  }
  if (status === 403) {
    return {
      tone: "denied",
      message: "Akses ditolak untuk peran ini pada tindakan tersebut.",
    };
  }
  if (status === 404) {
    return {
      tone: "unavailable",
      message:
        "Titik layanan taksonomi belum tersedia (menunggu layanan Lane D). Data tidak diubah.",
    };
  }
  if (status === 409) {
    return {
      tone: "conflict",
      message:
        "Versi server lebih baru (konflik versi). Muat ulang data sebelum menyimpan.",
    };
  }
  if (status === 422 || status === 400) {
    return {
      tone: "validation",
      message:
        code && code !== "VALIDATION_ERROR"
          ? `Validasi ditolak: ${code}.`
          : "Masukan tidak valid. Periksa nama, slug, dan induk.",
    };
  }
  if (status === 429) {
    return {
      tone: "unavailable",
      message: "Terlalu banyak permintaan. Tunggu sejenak lalu coba lagi.",
    };
  }
  if (status === 503 || status >= 500) {
    return {
      tone: "unavailable",
      message: "Layanan taksonomi tidak tersedia. Coba lagi nanti.",
    };
  }
  return { tone: "unavailable", message: "Permintaan gagal. Coba lagi." };
}
