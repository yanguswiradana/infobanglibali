import { notFound } from "next/navigation";
import { destinations } from "@/lib/navigation";
import { workspaceAudit, workspaceSession } from "@/lib/workspace";
import { Assignments } from "./assignments";

export default async function Section({
  params,
}: {
  params: Promise<{ section: string }>;
}) {
  const { activeGrant } = await workspaceSession();
  const { section } = await params;
  const item = destinations(activeGrant.role).find(
    (entry) => entry.id === section,
  );
  if (!item) notFound();
  return (
    <>
      <p>
        <a href="/">Beranda</a> / {item.label}
      </p>
      <h1>{item.label}</h1>
      {section === "audit" ? (
        <Audit />
      ) : section === "penugasan" ? (
        <Assignments />
      ) : (
        <section className="panel">
          <h2>Layanan belum tersedia</h2>
          <p>
            {section === "notifikasi"
              ? "Notifikasi akan muncul setelah layanan notifikasi tersedia."
              : "Modul ini belum dapat digunakan."}
          </p>
        </section>
      )}
    </>
  );
}

async function Audit() {
  const events = await workspaceAudit().catch(() => null);
  return (
    <section className="panel">
      <h2>Aktivitas terbaru</h2>
      {events === null ? (
        <p>Aktivitas tidak dapat dimuat. Muat ulang halaman.</p>
      ) : events.length === 0 ? (
        <p>Belum ada aktivitas yang dapat ditampilkan.</p>
      ) : (
        <ul>
          {events.map((event) => (
            <li key={event.id}>
              <time dateTime={event.createdAt}>
                {new Intl.DateTimeFormat("id-ID", {
                  timeZone: "Asia/Makassar",
                  dateStyle: "medium",
                  timeStyle: "short",
                }).format(new Date(event.createdAt))}{" "}
                WITA
              </time>
              {" · "}
              {event.action}
              {" · "}
              {event.outcome === "allowed" ? "Diizinkan" : "Ditolak"}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
