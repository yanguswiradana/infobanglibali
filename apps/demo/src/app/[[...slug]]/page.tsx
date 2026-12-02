import { DemoApp } from "../../components/demo-app";

export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ slug?: string[] }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ slug }, query] = await Promise.all([params, searchParams]);
  return <DemoApp route={slug?.join("/") ?? ""} query={query} />;
}
