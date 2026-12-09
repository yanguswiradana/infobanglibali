export class CmsRequestError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(code);
  }
}

export async function postCms(path: string, body: object) {
  const response = await fetch(path, {
    method: "POST",
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok)
    throw new CmsRequestError(
      payload?.error?.code ?? payload?.code ?? "",
      response.status,
    );
  return payload;
}

export function authMessage(error: unknown, fallback: string) {
  if (!(error instanceof CmsRequestError) || error.status >= 500)
    return "Layanan CMS tidak tersedia. Coba lagi.";
  if (error.status === 429)
    return "Terlalu banyak percobaan. Tunggu sebelum mencoba lagi.";
  if (error.code === "STEP_UP_REQUIRED")
    return "Verifikasi ulang kode autentikasi untuk melanjutkan.";
  if (error.code === "SESSION_REVOKED" || error.status === 409)
    return "Sesi atau izin telah berubah. Muat ulang halaman.";
  return fallback;
}
