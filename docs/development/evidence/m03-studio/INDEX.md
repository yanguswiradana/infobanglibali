# Indeks bukti screenshot QA browser M03 — 2026-12-10
# Cabang: feature/m03-article-studio. Akun sintetis lokal saja.
# Ditinjau: tanpa kata sandi, token undangan, session identifier,
# TOTP seed, QR MFA, atau kode cadangan di semua gambar.

- staff-1440-list.png — daftar draf staff 1440px ("Draf Anda", revisi + versi)
- staff-1440-studio.png — studio penulisan 1440px (toolbar, editor, metadata, tombol Simpan)
- staff-1440-preview.png — pratinjau terlindungi (judul + isi inert, tanpa script/img)
- staff-1440-history.png — riwayat revisi 1–7 dengan tombol pratinjau per revisi
- staff-1440-diff.png — banding terstruktur 1→8 ("Diubah: blocks[0]", label teks bukan warna saja)
- staff-1440-conflict.png — konflik 409 dua sesi (versi server 8 vs basis 6, draf lokal utuh, dua aksi resolusi)
- staff-390-studio.png — studio 390px mode drawer, area tulis dapat dipakai
- owner-1440-denied.png — owner membuka draf staff → "Halaman tidak tersedia" generik

Alur yang dibuktikan: login TOTP, buat draf via formulir, edit Tiptap (format, daftar, tautan valid/invalid),
autosave 2 dtk + simpan eksplisit, no-op save, pratinjau per revisi, riwayat + banding, konflik dua sesi
(409 tanpa kehilangan draf, muat ulang vs terapkan ulang), penolakan lintas-deskripsi (desk:gianyar),
penolakan lintas-pemilik-implisit via desk, penolakan owner (nav + URL langsung), logout → login,
slot tautan javascript: ditolak di UI dan server, HTML berbahaya dirender inert (0 script/img, no fetch).
Lebar tanpa overflow: 320/768/1024/1280/1440 (375/430 tercakup mode drawer).
Konsol: hanya peringatan framework jinak (Tiptap immediatelyRender, ProseMirror white-space — keduanya
sudah ditangani), tanpa error aplikasi. Header: API privat no-store; preview no-store + X-Robots-Tag.
