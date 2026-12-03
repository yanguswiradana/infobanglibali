import { describe, expect, it } from "vitest";
import {
  applyWorkflow,
  initialArticle,
  isSafeUrl,
  saveDraft,
} from "../src/lib/workflow";

describe("synthetic editorial workflow", () => {
  it("requires a distinct actor for approval even after role switching", () => {
    const submitted = applyWorkflow(
      initialArticle,
      "maya",
      "Reporter",
      "submit",
    ).article;
    expect(applyWorkflow(submitted, "maya", "Editor", "approve").ok).toBe(
      false,
    );
    expect(applyWorkflow(submitted, "maya", "Reporter", "approve").ok).toBe(
      false,
    );
    expect(applyWorkflow(submitted, "surya", "Editor", "approve").ok).toBe(
      true,
    );
  });

  it("invalidates an approval when a new revision is saved", () => {
    const submitted = applyWorkflow(
      initialArticle,
      "maya",
      "Reporter",
      "submit",
    ).article;
    const approved = applyWorkflow(
      submitted,
      "surya",
      "Editor",
      "approve",
    ).article;
    const edited = saveDraft(approved, "maya", "Reporter", {
      title: "Judul revisi",
    }).article;
    expect(edited.version).toBe(2);
    expect(edited.editorApproval).toBeNull();
    expect(applyWorkflow(edited, "surya", "Editor", "publish").ok).toBe(false);
  });

  it("rejects a stale editor version", () => {
    const newer = saveDraft(initialArticle, "maya", "Reporter", {
      title: "Versi baru",
    }).article;
    const stale = saveDraft(
      newer,
      "maya",
      "Reporter",
      { title: "Tertinggal" },
      1,
    );
    expect(stale.ok).toBe(false);
    expect(stale.article.title).toBe("Versi baru");
    expect(stale.message).toContain("Versi naskah sudah berubah");
  });

  it("keeps approval and publication as separate states", () => {
    const submitted = applyWorkflow(
      initialArticle,
      "maya",
      "Reporter",
      "submit",
    ).article;
    const approved = applyWorkflow(
      submitted,
      "surya",
      "Editor",
      "approve",
    ).article;
    expect(approved.workflow).toBe("APPROVED");
    expect(approved.publication).toBe("NEVER_PUBLISHED");
    const published = applyWorkflow(
      approved,
      "surya",
      "Editor",
      "publish",
    ).article;
    expect(published.publication).toBe("PUBLISHED");
    expect(published.publishedVersion).toBe(approved.version);
  });

  it("requires a distinct Chief for high-risk approval", () => {
    const high = saveDraft(initialArticle, "maya", "Reporter", {
      risk: "high",
    }).article;
    const submitted = applyWorkflow(high, "maya", "Reporter", "submit").article;
    const reviewed = applyWorkflow(
      submitted,
      "surya",
      "Editor",
      "approve",
    ).article;
    expect(applyWorkflow(reviewed, "surya", "Editor", "approveHigh").ok).toBe(
      false,
    );
    expect(applyWorkflow(reviewed, "wira", "Chief", "approveHigh").ok).toBe(
      true,
    );
  });

  it("requires a new revision after changes are requested", () => {
    const submitted = applyWorkflow(
      initialArticle,
      "maya",
      "Reporter",
      "submit",
    ).article;
    const changes = applyWorkflow(
      submitted,
      "surya",
      "Editor",
      "requestChanges",
    ).article;
    expect(applyWorkflow(changes, "maya", "Reporter", "submit").ok).toBe(false);
    const revised = saveDraft(changes, "maya", "Reporter", {
      deck: "Ringkasan revisi",
    }).article;
    expect(revised.workflow).toBe("DRAFT");
    expect(applyWorkflow(revised, "maya", "Reporter", "submit").ok).toBe(true);
  });

  it("holds breaking review until facts and follow-up are recorded", () => {
    const urgent = saveDraft(initialArticle, "maya", "Reporter", {
      risk: "breaking",
    }).article;
    const submitted = applyWorkflow(
      urgent,
      "maya",
      "Reporter",
      "submit",
    ).article;
    expect(applyWorkflow(submitted, "surya", "Editor", "approve").ok).toBe(
      false,
    );
    const revised = saveDraft(
      applyWorkflow(submitted, "surya", "Editor", "requestChanges").article,
      "maya",
      "Reporter",
      {
        breakingFactsChecked: true,
        breakingFollowUp: "Periksa sumber lanjutan pukul 13.00 WITA",
      },
    ).article;
    const resubmitted = applyWorkflow(
      revised,
      "maya",
      "Reporter",
      "submit",
    ).article;
    expect(applyWorkflow(resubmitted, "surya", "Editor", "approve").ok).toBe(
      true,
    );
  });

  it("does not allow a silent high-risk downgrade", () => {
    const high = saveDraft(initialArticle, "maya", "Reporter", {
      risk: "high",
    }).article;
    expect(saveDraft(high, "maya", "Reporter", { risk: "standard" }).ok).toBe(
      false,
    );
    expect(saveDraft(high, "maya", "Reporter", { risk: "breaking" }).ok).toBe(
      false,
    );
  });

  it("blocks all editorial actions while frozen", () => {
    const frozen = applyWorkflow(
      initialArticle,
      "wira",
      "Chief",
      "freeze",
    ).article;
    expect(applyWorkflow(frozen, "maya", "Reporter", "submit").ok).toBe(false);
    expect(
      saveDraft(frozen, "maya", "Reporter", { title: "Tidak boleh" }).ok,
    ).toBe(false);
    expect(frozen.freezeActorId).toBe("wira");
    expect(applyWorkflow(frozen, "wira", "Chief", "unfreeze").ok).toBe(false);
    expect(applyWorkflow(frozen, "darma", "Owner", "unfreeze").ok).toBe(false);
    const unfrozen = applyWorkflow(frozen, "darma", "Chief", "unfreeze");
    expect(unfrozen.ok).toBe(true);
    expect(unfrozen.article.freezeActorId).toBeNull();
  });

  it("keeps Marketing out of editorial editing", () => {
    expect(
      saveDraft(initialArticle, "ayu", "Marketing", { title: "Iklan" }).ok,
    ).toBe(false);
    expect(
      applyWorkflow(initialArticle, "ayu", "Marketing", "approve").ok,
    ).toBe(false);
  });

  it("requires a commercial brief for sponsored review", () => {
    const sponsored = saveDraft(initialArticle, "maya", "Reporter", {
      sponsored: true,
    }).article;
    const submitted = applyWorkflow(
      sponsored,
      "maya",
      "Reporter",
      "submit",
    ).article;
    expect(applyWorkflow(submitted, "surya", "Editor", "approve").ok).toBe(
      false,
    );
    const briefed = applyWorkflow(
      submitted,
      "ayu",
      "Marketing",
      "commercialBrief",
    ).article;
    expect(applyWorkflow(briefed, "surya", "Editor", "approve").ok).toBe(true);
  });

  it("allows only http and https links", () => {
    expect(isSafeUrl("https://example.org/a")).toBe(true);
    expect(isSafeUrl("https://malicious.example/a")).toBe(false);
    expect(isSafeUrl("http://example.org/a")).toBe(false);
    expect(isSafeUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeUrl("data:text/html,evil")).toBe(false);
    expect(
      saveDraft(initialArticle, "maya", "Reporter", {
        blocks: [{ type: "link", label: "bad", url: "javascript:alert(1)" }],
      }).ok,
    ).toBe(false);
  });
});
