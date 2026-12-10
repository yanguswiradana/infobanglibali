# Handoff Info Bangli Bali — M02

- Repo: `yanguswiradana/infobanglibali`
- Branch: `feature/m02-cms-workspace`
- HEAD terverifikasi: `0be80af1ae812b004cfcfe0c9b56b3a5407b00fb`
- Baseline main: `7fb2e5c92ef8eb9257bc5d9b356a450d287d5730`
- [Draft PR #10](https://github.com/yanguswiradana/infobanglibali/pull/10) terbuka dan belum digabung.

Di perangkat baru, jalankan `git fetch origin` dan checkout branch yang sama. Jika belum ada lokal, gunakan `git switch --track origin/feature/m02-cms-workspace`. Cek `git status -sb` dan `git rev-parse HEAD`. Baca komit baru jika remote sudah maju.

## Status

**M02 NO-GO — REMAINING BLOCKERS.** Ketiga workflow lulus pada SHA di atas: [demo](https://github.com/yanguswiradana/infobanglibali/actions/runs/48268904198), [foundation](https://github.com/yanguswiradana/infobanglibali/actions/runs/48268904038), dan [M01 Auth/RBAC](https://github.com/yanguswiradana/infobanglibali/actions/runs/48268904065). QA browser terautentikasi, screenshot, aksesibilitas dan review independen masih terbuka.

- M02-00 menyelaraskan closeout M01 dan otorisasi M02. Kontrak D024 tetap berlaku: satu Owner, role owner/admin/staff, peralihan hanya dengan grant eksplisit Owner, Admin dan Staff tetap.
- CMS-01 menyediakan shell terlindungi di server, login, undangan, MFA, logout dan peralihan peran melalui API M01.
- CMS-02 menyediakan dashboard sesuai role, command palette, akses cepat dan audit sesuai scope.
- CMS-03 menyediakan daftar, papan, kalender dan notifikasi dengan status layanan belum tersedia.
- Verifikasi lokal: foundation 86, M01 20, DB 12, demo 25, navigasi M02 2. Typecheck checkout bersih, empat build, isolasi demo, audit ambang tinggi, Gitleaks dan Semgrep lulus.

Baca `AGENTS.md`, [otorisasi M02](docs/decisions/M02_AUTHORIZATION.md), [milestone M02](docs/milestones/M02_CMS_WORKSPACE.md), [laporan implementasi](docs/development/M02_IMPLEMENTATION_REPORT.md) dan [laporan keamanan](docs/development/M02_SECURITY_REVIEW.md).

## Lanjutkan QA

1. Gunakan Node 26.14.0, pnpm 12.25.1, dan PostgreSQL 18.7 disposable. Ikuti laporan implementasi untuk instalasi frozen, build paket, migrasi, dan provisioning sintetis M01. Buat konfigurasi lokal baru.
2. Jalankan `node scripts/with-local-env.mjs cms pnpm --filter @ibb/cms dev --port 3002` dan buka `http://127.0.0.1:3002/masuk`.
3. Uji undangan, enrolmen MFA, TOTP dan kode cadangan, Owner → Admin → Staff → Owner, akses URL langsung, sesi habis atau dicabut, tab lama, kembali setelah logout, serta isolasi HTML/RSC dan cache.
4. Uji drawer, command palette, fokus, Escape, reduced motion, dan overflow pada 320, 375, 390, 430, 768, 1024, 1280, dan 1440 px. Simpan screenshot dan indeks tanpa data autentikasi.
5. Perbaiki temuan dalam scope M02, perbarui laporan dan draft PR #10, dan verifikasi CI pada SHA terbaru jika push. M03–M14, merge, dan deployment membutuhkan otorisasi terpisah.
