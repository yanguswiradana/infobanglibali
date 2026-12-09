import { SignIn } from "./sign-in";

export default async function Login({
  searchParams,
}: {
  searchParams: Promise<{ status?: string }>;
}) {
  const { status } = await searchParams;
  const message =
    status === "sesi"
      ? "Masuk untuk melanjutkan. Sesi sebelumnya mungkin telah berakhir."
      : status === "mfa"
        ? "Masuk kembali untuk menyelesaikan verifikasi dua langkah."
        : status === "akses"
          ? "Akun atau izin Anda tidak dapat digunakan."
          : status === "layanan"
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
