import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { probeLoginSession, resolveLoginTarget } from "@/lib/login";
import { SignIn } from "./sign-in";

export default async function Login({
  searchParams,
}: {
  searchParams: Promise<{ status?: string }>;
}) {
  const { status } = await searchParams;
  const probe = await probeLoginSession(await headers());
  const target = resolveLoginTarget(probe);
  if (target) redirect(target);
  const effectiveStatus =
    status ?? (probe === "unavailable" ? "layanan" : undefined);
  const message =
    effectiveStatus === "sesi"
      ? "Masuk untuk melanjutkan. Sesi sebelumnya mungkin telah berakhir."
      : effectiveStatus === "mfa"
        ? "Masuk kembali untuk menyelesaikan verifikasi dua langkah."
        : effectiveStatus === "akses"
          ? "Akun atau izin Anda tidak dapat digunakan."
          : effectiveStatus === "layanan"
            ? "Layanan CMS sementara tidak tersedia."
            : "";
  return (
    <main className="login">
      <img
        src="/logo-demo.png"
        width={112}
        height={112}
        alt="Info Bangli Bali"
      />
      <h1>Masuk ke ruang redaksi</h1>
      <SignIn initialMessage={message} />
    </main>
  );
}
