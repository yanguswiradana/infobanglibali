import type { ReactNode } from "react";
import { workspaceSession } from "@/lib/workspace";
import { destinations } from "@/lib/navigation";
import { WorkspaceControls } from "./controls";

export const dynamic = "force-dynamic";

export default async function WorkspaceLayout({
  children,
}: {
  children: ReactNode;
}) {
  const { actor, activeGrant, allowedTargetGrants } = await workspaceSession();
  return (
    <>
      <a className="skip" href="#utama">
        Lompat ke konten
      </a>
      <WorkspaceControls
        name={actor.name}
        role={activeGrant.role}
        items={destinations(activeGrant.role)}
        grants={
          actor.accountTier === "owner" && actor.switchEligible
            ? allowedTargetGrants
                .filter((grant) => grant.id !== activeGrant.id)
                .map(({ id, role, scopeType, scopeKey }) => ({
                  id,
                  role,
                  scope: scopeKey ? scopeType + ":" + scopeKey : scopeType,
                }))
            : []
        }
      >
        {children}
      </WorkspaceControls>
    </>
  );
}
