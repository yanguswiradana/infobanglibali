import { describe, expect, it } from "vitest";
import { destinations } from "../apps/cms/src/lib/navigation";

describe("CMS navigation under D024", () => {
  it("keeps governance separate from editorial work", () => {
    const ids = (role: "owner" | "admin" | "staff") =>
      destinations(role).map((item) => item.id);
    expect(ids("owner")).toContain("akun");
    expect(ids("owner")).not.toContain("berita");
    expect(ids("admin")).toContain("konfirmasi");
    expect(ids("admin")).not.toContain("akun");
    expect(ids("staff")).toContain("penugasan");
    expect(ids("staff")).not.toContain("konfirmasi");
    expect(ids("staff")).not.toContain("tinjauan");
  });

  it("keeps future mutations unavailable", () => {
    // M03 activates the Berita studio; remaining mutations stay unavailable.
    for (const role of ["owner", "admin", "staff"] as const) {
      expect(
        destinations(role)
          .filter((item) => item.available)
          .map((item) => item.id),
      ).toEqual(
        role === "owner"
          ? ["audit", "notifikasi"]
          : ["berita", "penugasan", "audit", "notifikasi"],
      );
    }
    expect(destinations("owner").map((item) => item.id)).not.toContain(
      "berita",
    );
    expect(destinations("admin").map((item) => item.id)).toContain("berita");
    expect(destinations("staff").map((item) => item.id)).toContain("berita");
  });
});
