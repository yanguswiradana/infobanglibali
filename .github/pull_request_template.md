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

- Draft PR + tanpa label `ci:full` = full suite **tidak jalan** (gate merah
  = fail-closed, bukan kegagalan kode). Untuk menjalankan full suite:
  tandai PR **ready for review** atau tambah label **`ci:full`**.
  Satu event draft yang menjalankan ketujuh gate memakai setidaknya 7 menit
  kuota. Label `ci:full` tetap berlaku untuk event berikutnya selama terpasang.
- Perubahan **hanya-docs** (`docs/**`, `*.md`) melewatkan CI otomatis;
  merge berdasar review.
- Jangan merge dengan gate merah. Final acceptance wajib mencantumkan:
  - [ ] Link seluruh workflow yang diwajibkan dengan gate hijau pada **exact-SHA** head.
  - [ ] Hitungan tes dan hasil audit, Gitleaks, serta Semgrep dari run tersebut.
- `workflow_dispatch` menjalankan satu workflow bila tersedia pada default
  branch. Gunakan event PR untuk validasi penuh pertama yang disetujui.

## Bukti (diisi saat final acceptance)

- Head SHA:
- CI run link:
- Hasil lokal (`verify:local`):
