"use client";

import { useState, type FormEvent } from "react";
import { authMessage, CmsRequestError, postCms } from "@/lib/client-auth";

type Stage = "login" | "invite" | "challenge" | "enroll";
export function SignIn({ initialMessage }: { initialMessage: string }) {
  const [stage, setStage] = useState<Stage>("login");
  const [message, setMessage] = useState(initialMessage);
  const [busy, setBusy] = useState(false);
  const [enrollment, setEnrollment] = useState<{
    key: string;
    codes: string[];
  } | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const password = fields.get("password");
    setBusy(true);
    setMessage("");
    try {
      if (stage === "invite") {
        await postCms("/api/v1/users/invitations/accept", {
          token: fields.get("token"),
          password,
        });
        form.reset();
        setStage("login");
        setMessage(
          "Undangan diterima. Masuk dengan email undangan dan kata sandi yang Anda buat.",
        );
      } else if (stage === "login") {
        const result = await postCms("/api/auth/sign-in/email", {
          email: fields.get("email"),
          password,
        });
        form.reset();
        if (result?.twoFactorRedirect) {
          setStage("challenge");
          return;
        }
        const session = await fetch("/api/v1/me", { cache: "no-store" });
        if (session.ok) {
          location.replace("/");
          return;
        }
        const failure = await session.json();
        if (failure.error?.code !== "MFA_REQUIRED")
          throw new CmsRequestError(failure.error?.code ?? "", session.status);
        const setup = await postCms("/api/auth/two-factor/enable", {
          password,
        });
        setEnrollment({
          key: new URL(setup.totpURI).searchParams.get("secret") ?? "",
          codes: setup.backupCodes,
        });
        setStage("enroll");
      } else {
        const method =
          stage === "challenge" && fields.get("backup")
            ? "verify-backup-code"
            : "verify-totp";
        await postCms("/api/auth/two-factor/" + method, {
          code: fields.get("code"),
        });
        form.reset();
        setEnrollment(null);
        location.replace("/");
      }
    } catch (error) {
      setMessage(
        authMessage(
          error,
          stage === "invite"
            ? "Undangan tidak berlaku atau telah kedaluwarsa. Periksa juga aturan kata sandi."
            : stage === "login"
              ? "Email atau kata sandi salah, atau akun tidak aktif."
              : "Kode verifikasi tidak valid atau sudah digunakan.",
        ),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {enrollment && (
        <section className="panel">
          <h2>Siapkan aplikasi autentikasi</h2>
          <p>Tambahkan akun baru di aplikasi autentikasi dengan kunci ini.</p>
          <code>{enrollment.key}</code>
          <h3>Kode cadangan</h3>
          <p>Simpan secara aman sebelum melanjutkan.</p>
          <ul>
            {enrollment.codes.map((code) => (
              <li key={code}>
                <code>{code}</code>
              </li>
            ))}
          </ul>
        </section>
      )}
      <form method="post" key={stage} onSubmit={submit}>
        {stage === "login" && (
          <label>
            Email
            <input name="email" type="email" autoComplete="username" required />
          </label>
        )}
        {stage === "invite" && (
          <label>
            Kode undangan
            <input
              name="token"
              autoComplete="off"
              spellCheck={false}
              required
            />
          </label>
        )}
        {(stage === "login" || stage === "invite") && (
          <label>
            Kata sandi
            <input
              name="password"
              type="password"
              autoComplete={
                stage === "login" ? "current-password" : "new-password"
              }
              required
            />
          </label>
        )}
        {(stage === "challenge" || stage === "enroll") && (
          <label>
            Kode verifikasi
            <input name="code" autoComplete="one-time-code" required />
          </label>
        )}
        {stage === "challenge" && (
          <label className="row">
            <input type="checkbox" name="backup" /> Gunakan kode cadangan
          </label>
        )}
        {message && <p role="status">{message}</p>}
        <button disabled={busy}>
          {busy
            ? "Memproses…"
            : stage === "login"
              ? "Masuk"
              : stage === "invite"
                ? "Terima undangan"
                : "Verifikasi"}
        </button>
      </form>
      {(stage === "login" || stage === "invite") && (
        <button
          className="secondary"
          disabled={busy}
          onClick={() => {
            setMessage("");
            setStage(stage === "login" ? "invite" : "login");
          }}
        >
          {stage === "login" ? "Saya punya undangan" : "Kembali ke masuk"}
        </button>
      )}
    </>
  );
}
