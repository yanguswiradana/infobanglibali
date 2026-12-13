import {
  AuthHttpError,
  createTaxonomyService,
  type MergeProposalDto,
  type TaxonomyKind,
  type TaxonomyService,
} from "@ibb/auth";
import { uuidParamSchema, taxonomyKindSchema } from "@ibb/validation";
import type { CmsRuntime } from "@/lib/runtime";

export function parseTaxonomyKind(raw: string): TaxonomyKind {
  const alias: Record<string, TaxonomyKind> = {
    categories: "category",
    regions: "region",
    tags: "tag",
  };
  const normalized = alias[raw] ?? raw;
  const parsed = taxonomyKindSchema.safeParse(normalized);
  if (!parsed.success) {
    throw new AuthHttpError(
      404,
      "TAXONOMY_KIND_NOT_FOUND",
      "Taxonomy kind is not available.",
    );
  }
  return parsed.data;
}

export function parseUuid(raw: string, label: string): string {
  const parsed = uuidParamSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AuthHttpError(400, "INVALID_ID", `Invalid ${label} UUID.`);
  }
  return parsed.data;
}

export function taxonomyService(runtime: CmsRuntime): TaxonomyService {
  return createTaxonomyService({ db: runtime.db });
}

export function mapMergeProposal(proposal: MergeProposalDto) {
  return {
    id: proposal.id,
    kind: proposal.kind,
    sourceId: proposal.source.id,
    targetId: proposal.target.id,
    impact: {
      affectedRevisions: proposal.impact.revisions,
      affectedRedirects: proposal.impact.redirects,
      ...(proposal.source.name ? { sourceName: proposal.source.name } : {}),
      ...(proposal.target.name ? { targetName: proposal.target.name } : {}),
    },
    state:
      proposal.state === "pending"
        ? ("proposed" as const)
        : proposal.state === "applied"
          ? ("published" as const)
          : ("rejected" as const),
    version: Math.max(proposal.source.version, proposal.target.version),
    proposalHash: proposal.proposalHash,
  };
}

export function parseIfMatch(request: Request): number {
  const raw = request.headers.get("if-match")?.trim();
  if (!raw) {
    throw new AuthHttpError(
      400,
      "IF_MATCH_REQUIRED",
      "If-Match version header is required for mutable updates.",
    );
  }
  const normalized = raw.replace(/^W\//i, "").replace(/^"(.*)"$/, "$1");
  if (!/^\d+$/.test(normalized)) {
    throw new AuthHttpError(
      400,
      "INVALID_IF_MATCH",
      "If-Match header must contain a positive integer version.",
    );
  }
  const version = Number.parseInt(normalized, 10);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new AuthHttpError(400, "INVALID_IF_MATCH", "If-Match must be >= 1.");
  }
  return version;
}
