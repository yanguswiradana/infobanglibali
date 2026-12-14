import { createCurationService, type CurationService } from "@ibb/auth";
import { parseIfMatch, parseUuid } from "../taxonomy/_shared";
import type { CmsRuntime } from "@/lib/runtime";

export { parseIfMatch, parseUuid };

export function curationService(runtime: CmsRuntime): CurationService {
  return createCurationService({ db: runtime.db });
}
