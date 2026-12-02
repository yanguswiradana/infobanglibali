import { actors, type ActorId, type Role } from "./fixtures";

export type Block =
  | { type: "paragraph" | "heading" | "quote"; text: string }
  | { type: "list"; items: string[] }
  | {
      type: "image";
      fixture: "kintamani" | "bangli" | "susut";
      caption: string;
    }
  | { type: "link"; label: string; url: string }
  | { type: "related"; storyId: string };

export type Revision = {
  version: number;
  title: string;
  deck: string;
  blocks: Block[];
  actorId: ActorId;
  at: string;
};

export type DemoArticle = {
  version: number;
  title: string;
  deck: string;
  category: string;
  region: string;
  tags: string;
  seo: string;
  credit: string;
  blocks: Block[];
  contributorId: ActorId;
  workflow: "DRAFT" | "IN_REVIEW" | "CHANGES_REQUESTED" | "APPROVED";
  publication: "NEVER_PUBLISHED" | "PUBLISHED" | "WITHDRAWN";
  editorApproval: { actorId: ActorId; version: number } | null;
  chiefApproval: { actorId: ActorId; version: number } | null;
  publishedVersion: number | null;
  risk: "standard" | "high" | "breaking";
  breakingFactsChecked: boolean;
  breakingFollowUp: string;
  sponsored: boolean;
  commercialBrief: boolean;
  frozen: boolean;
  freezeActorId: ActorId | null;
  feedback: string;
  revisions: Revision[];
  lastSavedAt: string;
  correction: string;
};

export const initialArticle: DemoArticle = {
  version: 1,
  title: "Catatan dari kebun kopi Kintamani",
  deck: "Naskah fiksi untuk latihan alur redaksi.",
  category: "Komunitas",
  region: "Kintamani",
  tags: "Kintamani, Kebun",
  seo: "Contoh ringkasan pencarian untuk naskah simulasi.",
  credit: "Ilustrasi lokal untuk demo",
  blocks: [
    {
      type: "paragraph",
      text: "Pagi yang sejuk menjadi latar cerita rekaan tentang warga yang merawat jalur kebun bersama.",
    },
    {
      type: "quote",
      text: "Cerita ini hanya data simulasi, bukan liputan peristiwa nyata.",
    },
  ],
  contributorId: "maya",
  workflow: "DRAFT",
  publication: "NEVER_PUBLISHED",
  editorApproval: null,
  chiefApproval: null,
  publishedVersion: null,
  risk: "standard",
  breakingFactsChecked: false,
  breakingFollowUp: "",
  sponsored: false,
  commercialBrief: false,
  frozen: false,
  freezeActorId: null,
  feedback: "",
  revisions: [],
  lastSavedAt: "27 Nov 2026, 10.00 WITA",
  correction: "",
};

export type WorkflowAction =
  | "submit"
  | "requestChanges"
  | "approve"
  | "approveHigh"
  | "publish"
  | "withdraw"
  | "freeze"
  | "unfreeze"
  | "commercialBrief";

export type WorkflowResult = {
  article: DemoArticle;
  message: string;
  ok: boolean;
};

function denied(article: DemoArticle, message: string): WorkflowResult {
  return { article, message, ok: false };
}

export function isSafeUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname === "example.org" &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

export function canUseRole(actorId: ActorId, role: Role): boolean {
  return actors.some(
    (actor) =>
      actor.id === actorId &&
      (actor.grants as readonly string[]).includes(role),
  );
}

export function saveDraft(
  article: DemoArticle,
  actorId: ActorId,
  role: Role,
  patch: Partial<
    Pick<
      DemoArticle,
      | "title"
      | "deck"
      | "category"
      | "region"
      | "tags"
      | "seo"
      | "credit"
      | "blocks"
      | "risk"
      | "breakingFactsChecked"
      | "breakingFollowUp"
      | "sponsored"
      | "correction"
    >
  >,
  expectedVersion = article.version,
): WorkflowResult {
  if (expectedVersion !== article.version)
    return denied(
      article,
      "Konflik versi: muat revisi terbaru sebelum menyimpan.",
    );
  if (article.risk === "high" && patch.risk && patch.risk !== "high")
    return denied(
      article,
      "Penurunan risiko tinggi memerlukan tinjauan Chief; tidak disimulasikan di sini.",
    );
  if (
    !canUseRole(actorId, role) ||
    !["Reporter", "Editor", "Chief"].includes(role)
  )
    return denied(article, "Peran aktif ini tidak dapat menyunting naskah.");
  if (article.frozen)
    return denied(article, "Redaksi dibekukan. Penyuntingan ditahan.");
  if (article.workflow === "IN_REVIEW")
    return denied(article, "Naskah sedang ditinjau. Minta perubahan dahulu.");
  if (article.contributorId !== actorId && role === "Reporter")
    return denied(article, "Reporter hanya dapat mengubah naskahnya sendiri.");
  if (
    patch.blocks?.some(
      (block) => block.type === "link" && !isSafeUrl(block.url),
    )
  )
    return denied(
      article,
      "Tautan demo hanya boleh menuju https://example.org.",
    );
  const nextVersion = article.version + 1;
  const previous: Revision = {
    version: article.version,
    title: article.title,
    deck: article.deck,
    blocks: article.blocks,
    actorId: article.contributorId,
    at: article.lastSavedAt,
  };
  return {
    ok: true,
    message: `Versi ${nextVersion} tersimpan secara lokal. Persetujuan lama dibatalkan.`,
    article: {
      ...article,
      ...patch,
      version: nextVersion,
      contributorId: actorId,
      workflow: "DRAFT",
      editorApproval: null,
      chiefApproval: null,
      commercialBrief: false,
      revisions: [...article.revisions, previous],
      lastSavedAt: "27 Nov 2026, 10.05 WITA",
    },
  };
}

export function applyWorkflow(
  article: DemoArticle,
  actorId: ActorId,
  role: Role,
  action: WorkflowAction,
  feedback = "",
): WorkflowResult {
  if (!canUseRole(actorId, role))
    return denied(article, "Peran ini tidak diberikan kepada aktor simulasi.");
  if (action === "freeze") {
    if (!["Chief", "Owner", "Admin"].includes(role))
      return denied(article, "Hanya peran pengawas yang dapat membekukan.");
    if (article.frozen) return denied(article, "Redaksi sudah dibekukan.");
    return {
      ok: true,
      message: "Redaksi demo dibekukan.",
      article: { ...article, frozen: true, freezeActorId: actorId },
    };
  }
  if (action === "unfreeze") {
    if (
      !article.frozen ||
      !["Chief", "Owner"].includes(role) ||
      actorId === article.contributorId ||
      actorId === article.freezeActorId
    )
      return denied(
        article,
        "Pelepasan pembekuan memerlukan pengawas berbeda.",
      );
    return {
      ok: true,
      message: "Pembekuan demo dilepas.",
      article: { ...article, frozen: false, freezeActorId: null },
    };
  }
  if (article.frozen)
    return denied(article, "Redaksi dibekukan. Aksi ditahan.");
  if (action === "commercialBrief") {
    if (role !== "Marketing")
      return denied(article, "Brief komersial hanya untuk Marketing.");
    return {
      ok: true,
      message:
        "Brief sponsor simulasi dicatat; persetujuan redaksi tetap diperlukan.",
      article: { ...article, commercialBrief: true },
    };
  }
  if (action === "submit") {
    if (
      !["Reporter", "Editor", "Chief"].includes(role) ||
      actorId !== article.contributorId
    )
      return denied(
        article,
        "Hanya kontributor yang dapat mengirim revisinya.",
      );
    if (article.workflow !== "DRAFT")
      return denied(article, "Revisi ini tidak siap dikirim.");
    if (
      !article.title.trim() ||
      !article.deck.trim() ||
      article.blocks.length === 0
    )
      return denied(article, "Judul, ringkasan, dan blok isi wajib diisi.");
    return {
      ok: true,
      message: "Revisi dikirim untuk tinjauan independen.",
      article: { ...article, workflow: "IN_REVIEW", feedback: "" },
    };
  }
  if (action === "requestChanges") {
    if (!["Editor", "Chief"].includes(role) || article.workflow !== "IN_REVIEW")
      return denied(article, "Tinjauan perubahan tidak tersedia.");
    if (actorId === article.contributorId)
      return denied(
        article,
        "Kontributor tidak dapat meninjau revisinya sendiri.",
      );
    return {
      ok: true,
      message: "Perubahan diminta; revisi berikutnya perlu persetujuan baru.",
      article: {
        ...article,
        workflow: "CHANGES_REQUESTED",
        feedback:
          feedback.trim() || "Mohon periksa kembali sumber dan konteks.",
        editorApproval: null,
        chiefApproval: null,
      },
    };
  }
  if (action === "approve") {
    if (!["Editor", "Chief"].includes(role) || article.workflow !== "IN_REVIEW")
      return denied(article, "Revisi belum siap disetujui.");
    if (actorId === article.contributorId)
      return denied(
        article,
        "Kontributor tidak dapat menyetujui revisinya sendiri.",
      );
    if (article.sponsored && !article.commercialBrief)
      return denied(
        article,
        "Brief komersial diperlukan sebelum tinjauan sponsor.",
      );
    if (
      article.risk === "breaking" &&
      (!article.breakingFactsChecked || !article.breakingFollowUp.trim())
    )
      return denied(
        article,
        "Berita mendesak memerlukan fakta minimum dan rencana tindak lanjut.",
      );
    const editorApproval = { actorId, version: article.version };
    return {
      ok: true,
      message:
        article.risk === "high"
          ? "Tinjauan Editor dicatat. Menunggu Chief yang berbeda."
          : "Revisi disetujui untuk simulasi publikasi.",
      article: {
        ...article,
        editorApproval,
        workflow: article.risk === "high" ? "IN_REVIEW" : "APPROVED",
      },
    };
  }
  if (action === "approveHigh") {
    if (
      role !== "Chief" ||
      article.risk !== "high" ||
      article.workflow !== "IN_REVIEW"
    )
      return denied(
        article,
        "Persetujuan Chief hanya berlaku untuk revisi risiko tinggi.",
      );
    if (
      !article.editorApproval ||
      article.editorApproval.version !== article.version
    )
      return denied(article, "Persetujuan Editor untuk revisi ini belum ada.");
    if (
      actorId === article.contributorId ||
      actorId === article.editorApproval.actorId
    )
      return denied(
        article,
        "Chief harus berbeda dari kontributor dan Editor.",
      );
    return {
      ok: true,
      message: "Revisi risiko tinggi disetujui dua aktor independen.",
      article: {
        ...article,
        chiefApproval: { actorId, version: article.version },
        workflow: "APPROVED",
      },
    };
  }
  if (action === "publish") {
    if (!["Editor", "Chief"].includes(role) || article.workflow !== "APPROVED")
      return denied(
        article,
        "Hanya revisi yang disetujui dapat disimulasikan terbit.",
      );
    if (
      !article.editorApproval ||
      article.editorApproval.version !== article.version
    )
      return denied(
        article,
        "Persetujuan lama tidak berlaku untuk revisi ini.",
      );
    if (
      article.risk === "high" &&
      (!article.chiefApproval ||
        article.chiefApproval.version !== article.version)
    )
      return denied(article, "Persetujuan Chief untuk revisi ini belum ada.");
    if (actorId === article.contributorId)
      return denied(
        article,
        "Kontributor tidak dapat menerbitkan revisinya sendiri.",
      );
    return {
      ok: true,
      message: "Terbit hanya di proyeksi demo lokal.",
      article: {
        ...article,
        publication: "PUBLISHED",
        publishedVersion: article.version,
      },
    };
  }
  if (action === "withdraw") {
    if (role !== "Chief" || article.publication !== "PUBLISHED")
      return denied(
        article,
        "Penarikan simulasi memerlukan Chief dan artikel terbit.",
      );
    return {
      ok: true,
      message: "Artikel ditarik dari proyeksi demo.",
      article: { ...article, publication: "WITHDRAWN" },
    };
  }
  return denied(article, "Aksi tidak dikenal.");
}
