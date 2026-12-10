import { destinations } from "@/lib/navigation";
import { workspaceSession } from "@/lib/workspace";

export default async function Dashboard() {
  const { activeGrant, actor } = await workspaceSession();
  const title = {
    owner: "Tata kelola",
    admin: "Ruang redaksi",
    staff: "Ruang kerja pribadi",
  }[activeGrant.role];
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
                <a href={"/" + item.id}>{item.label}</a>
              </li>
            ))}
        </ul>
      </section>
    </>
  );
}
