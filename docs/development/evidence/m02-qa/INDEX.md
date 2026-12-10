# Indeks bukti screenshot QA browser M02 — 2026-12-10
# Cabang: feature/m02-cms-workspace. Akun sintetis lokal saja.
# Ditinjau: tanpa kata sandi, token undangan, session identifier,
# TOTP seed, QR MFA, atau kode cadangan di semua gambar.

- owner-1440-dashboard.png — dashboard owner "Tata kelola" 1440px, sidebar penuh
- staff-1440-dashboard.png — dashboard staff "Ruang kerja pribadi" 1440px, sidebar penuh
- staff-1440-board.png — papan penugasan staff (Terbuka/Dikerjakan/Selesai + "Layanan penugasan belum tersedia")
- staff-390-dashboard.png — dashboard staff 390px, mode drawer ("Menu")
- admin-1440-audit.png — audit admin ("Belum ada aktivitas…" = filter scope org-admin, by design)
- owner-390-palette.png — dashboard owner 390px setelah dismiss palette via Escape (fokus kembali ke pemicu; perilaku dibuktikan via snapshot/eval)

Alur yang dibuktikan: login TOTP 3 peran, kode cadangan, undangan→enrolmen UI,
palette Ctrl+K, daftar/papan/kalender, notifikasi unavailable, denial tanpa disclosure,
logout, kembali-setelah-logout, revokasi sesi, redirect /masuk terautentikasi → /.
Lebar tanpa overflow: 320/390/768/1024/1280/1440 (375/430 tercakup mode drawer).
Konsol browser: tanpa error aplikasi. Header: / → 307, /masuk 200 + DENY + no-store + nonce CSP.
