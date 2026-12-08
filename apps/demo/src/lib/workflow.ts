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
  firstApproval: { actorId: ActorId; version: number } | null;
  secondApproval: { actorId: ActorId; version: number } | null;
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
  deck: "Berita fiksi untuk latihan alur redaksi.",
  category: "Komunitas",
  region: "Kintamani",
  tags: "Kintamani, Kebun",
  seo: "Contoh ringkasan pencarian untuk berita simulasi.",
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
  firstApproval: null,
  secondApproval: null,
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
  | "approveSecond"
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
      "Versi berita sudah berubah. Muat versi terbaru sebelum menyimpan.",
    );
  if (article.risk === "high" && patch.risk && patch.risk !== "high")
    return denied(
      article,
      "Untuk menurunkan risiko tinggi, minta pemeriksaan Admin. Demo belum menyediakan alur ini.",
    );
  if (!canUseRole(actorId, role) || !["Staff", "Admin"].includes(role))
    return denied(article, "Peran yang dipakai tidak dapat menyunting berita.");
  if (article.frozen)
    return denied(
      article,
      "Alur redaksi sedang dijeda. Berita tidak dapat disunting.",
    );
  if (article.workflow === "IN_REVIEW")
    return denied(article, "Berita sedang diperiksa. Minta perbaikan dahulu.");
  if (article.contributorId !== actorId && role === "Staff")
    return denied(article, "Staff hanya dapat mengubah berita yang dibuatnya.");
  if (
    patch.blocks?.some(
      (block) => block.type === "link" && !isSafeUrl(block.url),
    )
  )
    return denied(
      article,
      "Gunakan hanya alamat tautan contoh yang disetujui: https://example.org.",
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
    message: `Versi ${nextVersion} tersimpan di browser ini. Persetujuan untuk versi sebelumnya tidak berlaku.`,
    article: {
      ...article,
      ...patch,
      version: nextVersion,
      contributorId: actorId,
      workflow: "DRAFT",
      firstApproval: null,
      secondApproval: null,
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
    return denied(
      article,
      "Pengguna contoh ini tidak memiliki peran tersebut.",
    );
  if (action === "freeze") {
    if (!["Owner", "Admin"].includes(role))
      return denied(
        article,
        "Hanya Owner atau Admin yang dapat menjeda ruang redaksi.",
      );
    if (article.frozen) return denied(article, "Ruang redaksi sudah dijeda.");
    return {
      ok: true,
      message: "Ruang redaksi demo dijeda.",
      article: { ...article, frozen: true, freezeActorId: actorId },
    };
  }
  if (action === "unfreeze") {
    if (
      !article.frozen ||
      !["Owner", "Admin"].includes(role) ||
      actorId === article.contributorId ||
      actorId === article.freezeActorId
    )
      return denied(
        article,
        "Untuk melanjutkan, gunakan Owner atau Admin selain pembuat berita dan orang yang menjeda alur.",
      );
    return {
      ok: true,
      message: "Ruang redaksi demo dilanjutkan.",
      article: { ...article, frozen: false, freezeActorId: null },
    };
  }
  if (article.frozen)
    return denied(
      article,
      "Ruang redaksi sedang dijeda. Tindakan ini tidak dapat dilakukan.",
    );
  if (action === "commercialBrief") {
    if (role !== "Staff")
      return denied(
        article,
        "Hanya Staff yang dapat menyimpan permintaan sponsor.",
      );
    return {
      ok: true,
      message:
        "Permintaan sponsor contoh tersimpan. Berita tetap perlu diperiksa dan disetujui redaksi.",
      article: { ...article, commercialBrief: true },
    };
  }
  if (action === "submit") {
    if (!["Staff", "Admin"].includes(role) || actorId !== article.contributorId)
      return denied(
        article,
        "Hanya pembuat berita yang dapat mengirimnya untuk diperiksa.",
      );
    if (article.workflow !== "DRAFT")
      return denied(article, "Draf ini belum siap dikirim untuk diperiksa.");
    if (
      !article.title.trim() ||
      !article.deck.trim() ||
      article.blocks.length === 0
    )
      return denied(article, "Isi judul, ringkasan, dan teks berita.");
    return {
      ok: true,
      message: "Draf dikirim untuk diperiksa oleh orang lain.",
      article: { ...article, workflow: "IN_REVIEW", feedback: "" },
    };
  }
  if (action === "requestChanges") {
    if (role !== "Admin" || article.workflow !== "IN_REVIEW")
      return denied(article, "Berita ini tidak sedang menunggu pemeriksaan.");
    if (actorId === article.contributorId)
      return denied(
        article,
        "Pembuat berita tidak dapat memeriksa beritanya sendiri.",
      );
    return {
      ok: true,
      message: "Perbaikan diminta. Versi berikutnya perlu diperiksa lagi.",
      article: {
        ...article,
        workflow: "CHANGES_REQUESTED",
        feedback:
          feedback.trim() || "Mohon periksa kembali sumber dan konteks.",
        firstApproval: null,
        secondApproval: null,
      },
    };
  }
  if (action === "approve") {
    if (role !== "Admin" || article.workflow !== "IN_REVIEW")
      return denied(article, "Berita ini belum siap disetujui.");
    if (actorId === article.contributorId)
      return denied(
        article,
        "Pembuat berita tidak dapat menyetujui beritanya sendiri.",
      );
    if (article.sponsored && !article.commercialBrief)
      return denied(
        article,
        "Simpan permintaan sponsor sebelum memeriksa berita sponsor.",
      );
    if (
      article.risk === "breaking" &&
      (!article.breakingFactsChecked || !article.breakingFollowUp.trim())
    )
      return denied(
        article,
        "Berita mendesak perlu dicek faktanya dan memiliki rencana pembaruan.",
      );
    const firstApproval = { actorId, version: article.version };
    return {
      ok: true,
      message:
        article.risk === "high"
          ? "Persetujuan Admin pertama tersimpan. Menunggu Admin lain."
          : "Berita disetujui untuk ditampilkan di demo.",
      article: {
        ...article,
        firstApproval,
        workflow: article.risk === "high" ? "IN_REVIEW" : "APPROVED",
      },
    };
  }
  if (action === "approveSecond") {
    if (
      role !== "Admin" ||
      article.risk !== "high" ||
      article.workflow !== "IN_REVIEW"
    )
      return denied(
        article,
        "Persetujuan Admin kedua hanya diperlukan untuk berita berisiko tinggi.",
      );
    if (
      !article.firstApproval ||
      article.firstApproval.version !== article.version
    )
      return denied(
        article,
        "Persetujuan Admin pertama untuk versi ini belum ada.",
      );
    if (
      actorId === article.contributorId ||
      actorId === article.firstApproval.actorId
    )
      return denied(
        article,
        "Admin kedua harus berbeda dari pembuat berita dan Admin pertama.",
      );
    return {
      ok: true,
      message: "Berita berisiko tinggi disetujui oleh dua Admin yang berbeda.",
      article: {
        ...article,
        secondApproval: { actorId, version: article.version },
        workflow: "APPROVED",
      },
    };
  }
  if (action === "publish") {
    if (role !== "Admin" || article.workflow !== "APPROVED")
      return denied(
        article,
        "Hanya Admin yang dapat menampilkan berita yang sudah disetujui di demo.",
      );
    if (
      !article.firstApproval ||
      article.firstApproval.version !== article.version
    )
      return denied(
        article,
        "Persetujuan versi sebelumnya tidak berlaku untuk versi ini.",
      );
    if (
      article.risk === "high" &&
      (!article.secondApproval ||
        article.secondApproval.version !== article.version)
    )
      return denied(
        article,
        "Persetujuan Admin kedua untuk versi ini belum ada.",
      );
    if (actorId === article.contributorId)
      return denied(
        article,
        "Pembuat berita tidak dapat menampilkan beritanya sendiri di demo.",
      );
    return {
      ok: true,
      message: "Berita ditampilkan di demo lokal.",
      article: {
        ...article,
        publication: "PUBLISHED",
        publishedVersion: article.version,
      },
    };
  }
  if (action === "withdraw") {
    if (
      !["Owner", "Admin"].includes(role) ||
      article.publication !== "PUBLISHED"
    )
      return denied(
        article,
        "Hanya Owner atau Admin yang dapat menarik berita dari demo.",
      );
    return {
      ok: true,
      message: "Berita ditarik dari tampilan demo.",
      article: { ...article, publication: "WITHDRAWN" },
    };
  }
  return denied(article, "Tindakan ini belum tersedia di demo.");
}
