import { describe, expect, it } from "vitest";
import {
  applyWorkflow,
  initialArticle,
  isSafeUrl,
  saveDraft,
} from "../src/lib/workflow";

describe("synthetic editorial workflow", () => {
  it("allows Admin to approve a Staff submission", () => {
    const submitted = applyWorkflow(
      initialArticle,
      "maya",
      "Staff",
      "submit",
    ).article;
    expect(applyWorkflow(submitted, "maya", "Staff", "approve").ok).toBe(false);
    expect(applyWorkflow(submitted, "ayu", "Staff", "approve").ok).toBe(false);
    expect(applyWorkflow(submitted, "surya", "Admin", "approve").ok).toBe(true);
  });

  it("prevents self-approval after switching an assigned role", () => {
    const adminDraft = saveDraft(initialArticle, "surya", "Admin", {
      title: "Naskah dari Admin",
    }).article;
    const submitted = applyWorkflow(
      adminDraft,
      "surya",
      "Staff",
      "submit",
    ).article;
    expect(applyWorkflow(submitted, "surya", "Admin", "approve").ok).toBe(
      false,
    );
    expect(applyWorkflow(submitted, "wira", "Admin", "approve").ok).toBe(true);
  });

  it("reserves article review and approval for Admin", () => {
    expect(
      saveDraft(initialArticle, "darma", "Owner", {
        title: "Owner tidak menyunting berita",
      }).ok,
    ).toBe(false);
    const adminDraft = saveDraft(initialArticle, "surya", "Admin", {
      title: "Naskah dari Admin",
    }).article;
    const adminSubmission = applyWorkflow(
      adminDraft,
      "surya",
      "Admin",
      "submit",
    ).article;
    expect(applyWorkflow(adminSubmission, "surya", "Admin", "approve").ok).toBe(
      false,
    );
    expect(applyWorkflow(adminSubmission, "darma", "Owner", "approve").ok).toBe(
      false,
    );
    expect(
      applyWorkflow(adminSubmission, "darma", "Owner", "requestChanges").ok,
    ).toBe(false);
    const adminApproved = applyWorkflow(
      adminSubmission,
      "wira",
      "Admin",
      "approve",
    ).article;
    expect(applyWorkflow(adminApproved, "surya", "Admin", "publish").ok).toBe(
      false,
    );
    expect(applyWorkflow(adminApproved, "wira", "Admin", "publish").ok).toBe(
      true,
    );

    const staffSubmission = applyWorkflow(
      initialArticle,
      "maya",
      "Staff",
      "submit",
    ).article;
    expect(applyWorkflow(staffSubmission, "darma", "Owner", "approve").ok).toBe(
      false,
    );
  });

  it("invalidates an approval when a new revision is saved", () => {
    const submitted = applyWorkflow(
      initialArticle,
      "maya",
      "Staff",
      "submit",
    ).article;
    const approved = applyWorkflow(
      submitted,
      "surya",
      "Admin",
      "approve",
    ).article;
    const edited = saveDraft(approved, "maya", "Staff", {
      title: "Judul revisi",
    }).article;
    expect(edited.version).toBe(2);
    expect(edited.firstApproval).toBeNull();
    expect(applyWorkflow(edited, "surya", "Admin", "publish").ok).toBe(false);
  });

  it("rejects a stale editor version", () => {
    const newer = saveDraft(initialArticle, "maya", "Staff", {
      title: "Versi baru",
    }).article;
    const stale = saveDraft(newer, "maya", "Staff", { title: "Tertinggal" }, 1);
    expect(stale.ok).toBe(false);
    expect(stale.article.title).toBe("Versi baru");
    expect(stale.message).toContain("Versi naskah sudah berubah");
  });

  it("keeps approval and publication as separate states", () => {
    const submitted = applyWorkflow(
      initialArticle,
      "maya",
      "Staff",
      "submit",
    ).article;
    const approved = applyWorkflow(
      submitted,
      "surya",
      "Admin",
      "approve",
    ).article;
    expect(approved.workflow).toBe("APPROVED");
    expect(approved.publication).toBe("NEVER_PUBLISHED");
    const published = applyWorkflow(
      approved,
      "surya",
      "Admin",
      "publish",
    ).article;
    expect(published.publication).toBe("PUBLISHED");
    expect(published.publishedVersion).toBe(approved.version);
  });

  it("requires two distinct Admins for high-risk approval", () => {
    const high = saveDraft(initialArticle, "maya", "Staff", {
      risk: "high",
    }).article;
    const submitted = applyWorkflow(high, "maya", "Staff", "submit").article;
    expect(applyWorkflow(submitted, "darma", "Owner", "approve").ok).toBe(
      false,
    );
    const reviewed = applyWorkflow(
      submitted,
      "surya",
      "Admin",
      "approve",
    ).article;
    expect(applyWorkflow(reviewed, "wira", "Admin", "publish").ok).toBe(false);
    expect(applyWorkflow(reviewed, "darma", "Owner", "approveSecond").ok).toBe(
      false,
    );
    expect(applyWorkflow(reviewed, "surya", "Admin", "approveSecond").ok).toBe(
      false,
    );
    expect(applyWorkflow(reviewed, "wira", "Admin", "approveSecond").ok).toBe(
      true,
    );
  });

  it("requires a new revision after changes are requested", () => {
    const submitted = applyWorkflow(
      initialArticle,
      "maya",
      "Staff",
      "submit",
    ).article;
    const changes = applyWorkflow(
      submitted,
      "surya",
      "Admin",
      "requestChanges",
    ).article;
    expect(applyWorkflow(changes, "maya", "Staff", "submit").ok).toBe(false);
    const revised = saveDraft(changes, "maya", "Staff", {
      deck: "Ringkasan revisi",
    }).article;
    expect(revised.workflow).toBe("DRAFT");
    expect(applyWorkflow(revised, "maya", "Staff", "submit").ok).toBe(true);
  });

  it("holds breaking review until facts and follow-up are recorded", () => {
    const urgent = saveDraft(initialArticle, "maya", "Staff", {
      risk: "breaking",
    }).article;
    const submitted = applyWorkflow(urgent, "maya", "Staff", "submit").article;
    expect(applyWorkflow(submitted, "surya", "Admin", "approve").ok).toBe(
      false,
    );
    const revised = saveDraft(
      applyWorkflow(submitted, "surya", "Admin", "requestChanges").article,
      "maya",
      "Staff",
      {
        breakingFactsChecked: true,
        breakingFollowUp: "Periksa sumber lanjutan pukul 13.00 WITA",
      },
    ).article;
    const resubmitted = applyWorkflow(
      revised,
      "maya",
      "Staff",
      "submit",
    ).article;
    expect(applyWorkflow(resubmitted, "surya", "Admin", "approve").ok).toBe(
      true,
    );
  });

  it("does not allow a silent high-risk downgrade", () => {
    const high = saveDraft(initialArticle, "maya", "Staff", {
      risk: "high",
    }).article;
    expect(saveDraft(high, "maya", "Staff", { risk: "standard" }).ok).toBe(
      false,
    );
    expect(saveDraft(high, "maya", "Staff", { risk: "breaking" }).ok).toBe(
      false,
    );
  });

  it("blocks all editorial actions while frozen", () => {
    const frozen = applyWorkflow(
      initialArticle,
      "wira",
      "Admin",
      "freeze",
    ).article;
    expect(applyWorkflow(frozen, "maya", "Staff", "submit").ok).toBe(false);
    expect(
      saveDraft(frozen, "maya", "Staff", { title: "Tidak boleh" }).ok,
    ).toBe(false);
    expect(frozen.freezeActorId).toBe("wira");
    expect(applyWorkflow(frozen, "wira", "Admin", "unfreeze").ok).toBe(false);
    const unfrozen = applyWorkflow(frozen, "darma", "Owner", "unfreeze");
    expect(unfrozen.ok).toBe(true);
    expect(unfrozen.article.freezeActorId).toBeNull();
  });

  it("keeps Staff from editing another Staff member’s draft", () => {
    expect(
      saveDraft(initialArticle, "ayu", "Staff", { title: "Iklan" }).ok,
    ).toBe(false);
    expect(applyWorkflow(initialArticle, "ayu", "Staff", "approve").ok).toBe(
      false,
    );
  });

  it("requires a commercial brief for sponsored review", () => {
    const sponsored = saveDraft(initialArticle, "maya", "Staff", {
      sponsored: true,
    }).article;
    const submitted = applyWorkflow(
      sponsored,
      "maya",
      "Staff",
      "submit",
    ).article;
    expect(applyWorkflow(submitted, "surya", "Admin", "approve").ok).toBe(
      false,
    );
    const briefed = applyWorkflow(
      submitted,
      "ayu",
      "Staff",
      "commercialBrief",
    ).article;
    expect(applyWorkflow(briefed, "surya", "Admin", "approve").ok).toBe(true);
  });

  it("allows only http and https links", () => {
    expect(isSafeUrl("https://example.org/a")).toBe(true);
    expect(isSafeUrl("https://malicious.example/a")).toBe(false);
    expect(isSafeUrl("http://example.org/a")).toBe(false);
    expect(isSafeUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeUrl("data:text/html,evil")).toBe(false);
    expect(
      saveDraft(initialArticle, "maya", "Staff", {
        blocks: [{ type: "link", label: "bad", url: "javascript:alert(1)" }],
      }).ok,
    ).toBe(false);
  });
});
