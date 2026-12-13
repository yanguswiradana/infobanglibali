import { workspaceSession } from "@/lib/workspace";
import { TaksonomiClient } from "./taksonomi-client";

export const dynamic = "force-dynamic";

export default async function TaksonomiPage() {
  const { activeGrant } = await workspaceSession();
  const role = activeGrant.role;
  return <TaksonomiClient role={role} />;
}
