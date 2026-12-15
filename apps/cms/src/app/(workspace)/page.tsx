import Link from "next/link";
import { destinations } from "@/lib/navigation";
import { workspaceSession } from "@/lib/workspace";

export default async function Dashboard() {
  const { activeGrant, actor } = await workspaceSession();
  const title = {
    owner: "Tata kelola",
    admin: "Ruang redaksi",
    staff: "Ruang kerja pribadi",
  }[activeGrant.role];
  const canAccessOperasional =
    activeGrant.role === "owner" ||
    activeGrant.role === "admin" ||
    (activeGrant.role === "staff" && activeGrant.scopeType === "commercial");

  return (
    <>
      <h1>{title}</h1>
      <p>Selamat datang, {actor.name}.</p>
      <section className="panel">
        <h2>Akses cepat</h2>
        <ul className="actions">
          {destinations(activeGrant.role)
            .filter((item) => item.available)
            .map((item) => (
              <li key={item.id}>
                <Link href={`/${item.id}`}>{item.label}</Link>
              </li>
            ))}
          {canAccessOperasional ? (
            <li>
              <Link href="/operasional">
                Operasional, Iklan &amp; Integritas
              </Link>
            </li>
          ) : null}
        </ul>
      </section>
    </>
  );
}
