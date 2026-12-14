# Pull request checklist (CI cost-optimized, Dec 2026)

> Quota hosted: 2.000 menit/bulan per akun, $0 tambahan. Jalankan verifikasi
> lokal dulu (`pnpm verify:fast`, lalu `pnpm verify:local` bila menyentuh
> kontrak keamanan/skema/CI). CI hosted hanya untuk acceptance final.

## Lingkup

- [ ] Ringkasan perubahan (1–3 kalimat) dan alasan.
- [ ] Hanya file yang relevan berubah (`git status` bersih dari artefak).
- [ ] Milestone/task ID bila ada (mis. `M07`, `PUB-01`).

## Verifikasi lokal (wajib sebelum meminta review)

- [ ] `pnpm verify:fast` hijau (format, lint, typecheck, boundaries, unit).
- [ ] `pnpm verify:local` hijau bila menyentuh: kontrak keamanan, skema DB,
      otorisasi/auth, lockfile/dependensi, skrip CI, publikasi/proyeksi,
      atau E2E (catat SHA + ringkasan hitungan tes di bawah).
- [ ] Secret tidak bocor (kredensial sintetis lokal saja).

## CI hosted dan kuota

- Lanjutkan verifikasi lokal sampai owner menyetujui SHA, base, jenis event,
  dan anggaran hosted. Untuk bootstrap, buka satu PR siap review setelah
  persetujuan. Hindari draft terlebih dahulu, penambahan label atau event
  lain yang bisa memicu run ganda.
- Filter path PR mencakup `docs/**` dan `**/*.md`. Periksa diff sebelum
  menggolongkan perubahan sebagai dokumentasi. Push ke `main` akibat merge
  tetap dapat menjalankan M00 dan gate.
- Acceptance final memerlukan tujuh job penuh dan tujuh gate sukses.
  Catat workflow, run ID, attempt, nama job, serta checkout commit, parents
  dan tree yang sesuai dengan bukti lokal. Hasil hilang, dilewati, gagal,
  dibatalkan, netral, atau kedaluwarsa memblokir acceptance.
- Catat hitungan tes dan hasil audit, Gitleaks, serta Semgrep dari run
  tersebut. Minta persetujuan merge terpisah setelah review independen.

## Bukti (diisi saat final acceptance)

- Head SHA:
- CI run link:
- Hasil lokal (`verify:local`):
