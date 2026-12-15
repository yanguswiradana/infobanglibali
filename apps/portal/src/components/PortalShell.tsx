"use client";

import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";

const DIRECTORY_CATEGORIES = [
  { slug: "lingkungan", label: "Lingkungan" },
  { slug: "ekonomi", label: "Ekonomi" },
  { slug: "budaya", label: "Budaya" },
  { slug: "komunitas", label: "Komunitas" },
  { slug: "pariwisata", label: "Pariwisata" },
  { slug: "pemerintahan", label: "Pemerintahan" },
];

const REGIONS = [
  { slug: "bangli", label: "Bangli" },
  { slug: "kintamani", label: "Kintamani" },
  { slug: "susut", label: "Susut" },
  { slug: "tembuku", label: "Tembuku" },
];

const LEGAL_LINKS = [
  { href: "/legal/tentang-kami", label: "Tentang Kami" },
  { href: "/legal/redaksi", label: "Redaksi" },
  { href: "/legal/pedoman-media-siber", label: "Pedoman Media Siber" },
  { href: "/legal/privasi", label: "Privasi" },
  { href: "/pengaduan", label: "Pengaduan & Hak Jawab" },
];

export function PortalShell({ children }: { children: ReactNode }) {
  const pathname = usePathname() || "/";
  const [openDropdown, setOpenDropdown] = useState<
    "directory" | "articles" | null
  >(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const mobileCloseRef = useRef<HTMLButtonElement | null>(null);
  const mobileTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpenDropdown(null);
        if (menuOpen) {
          setMenuOpen(false);
          mobileTriggerRef.current?.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [menuOpen]);

  useEffect(() => {
    if (menuOpen) {
      mobileCloseRef.current?.focus();
    }
  }, [menuOpen]);

  const closeAll = () => {
    setOpenDropdown(null);
    setMenuOpen(false);
  };

  return (
    <>
      <a className="skip-link" href="#main-content">
        Langsung ke konten utama
      </a>

      <div className="demo-strip">
        <span>INFO BANGLI BALI · EDISI LOKAL</span>
        <span>Portal berita daerah Kabupaten Bangli terverifikasi</span>
        <Link href="/pengaduan">Pengaduan &amp; Hak Jawab</Link>
      </div>

      <header className="portal-header">
        <div className="shell header-main">
          <Link className="brand" href="/" onClick={closeAll}>
            <Image
              src="/logo-demo.png"
              alt="Logo Info Bangli Bali"
              width={80}
              height={80}
              priority
            />
            <span>
              <strong>INFO BANGLI</strong>
              <small>BALI</small>
            </span>
          </Link>

          <div className="header-context">
            <span>Kabupaten Bangli · WITA</span>
            <strong>Cerita dekat, dilihat lebih jelas.</strong>
          </div>

          <div className="header-search">
            <form action="/cari" method="GET" role="search">
              <input
                type="search"
                name="q"
                placeholder="Cari berita"
                aria-label="Cari berita"
              />
              <span className="search-icon" aria-hidden="true">
                ⌕
              </span>
            </form>
          </div>

          <button
            ref={mobileTriggerRef}
            type="button"
            className="mobile-menu-button"
            aria-label="Buka menu navigasi"
            aria-expanded={menuOpen}
            aria-controls="portal-mobile-drawer"
            onClick={() => setMenuOpen((open) => !open)}
          >
            Menu
          </button>
        </div>

        <nav className="portal-nav" aria-label="Navigasi utama">
          <div className="shell nav-inner">
            <Link
              href="/"
              aria-current={pathname === "/" ? "page" : undefined}
              onClick={closeAll}
            >
              Beranda
            </Link>
            <Link
              href="/cari"
              aria-current={pathname === "/cari" ? "page" : undefined}
              onClick={closeAll}
            >
              Bali Terkini
            </Link>

            <div className="nav-dropdown">
              <button
                type="button"
                className="nav-trigger"
                aria-expanded={openDropdown === "directory"}
                aria-controls="directory-panel"
                onClick={() =>
                  setOpenDropdown((prev) =>
                    prev === "directory" ? null : "directory",
                  )
                }
              >
                Direktori Berita{" "}
                <svg
                  className="nav-chevron"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <polyline points="6 9 12 15 18 9" />
                </svg>
              </button>
              <div
                id="directory-panel"
                className="nav-dropdown-panel"
                hidden={openDropdown !== "directory"}
              >
                <section aria-labelledby="dir-cat-heading">
                  <h2 id="dir-cat-heading">Kategori berita</h2>
                  <ul className="directory-grid">
                    {DIRECTORY_CATEGORIES.map((cat) => (
                      <li key={cat.slug}>
                        <Link href={`/kategori/${cat.slug}`} onClick={closeAll}>
                          <span>{cat.label}</span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                </section>
                <section
                  className="directory-regions"
                  aria-labelledby="dir-reg-heading"
                >
                  <h2 id="dir-reg-heading">Jelajah wilayah Bangli</h2>
                  <ul>
                    {REGIONS.map((reg) => (
                      <li key={reg.slug}>
                        <Link href={`/daerah/${reg.slug}`} onClick={closeAll}>
                          {reg.label}
                        </Link>
                      </li>
                    ))}
                  </ul>
                </section>
              </div>
            </div>

            <div className="nav-dropdown">
              <button
                type="button"
                className="nav-trigger"
                aria-expanded={openDropdown === "articles"}
                aria-controls="articles-panel"
                onClick={() =>
                  setOpenDropdown((prev) =>
                    prev === "articles" ? null : "articles",
                  )
                }
              >
                Artikel{" "}
                <svg
                  className="nav-chevron"
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <polyline points="6 9 12 15 18 9" />
                </svg>
              </button>
              <div
                id="articles-panel"
                className="nav-dropdown-panel article-types-panel"
                hidden={openDropdown !== "articles"}
              >
                <ul>
                  <li>
                    <Link href="/cari" onClick={closeAll}>
                      Semua Berita Terbit
                    </Link>
                  </li>
                  <li>
                    <Link href="/kategori/lingkungan" onClick={closeAll}>
                      Laporan Lingkungan
                    </Link>
                  </li>
                  <li>
                    <Link href="/kategori/ekonomi" onClick={closeAll}>
                      Ekonomi &amp; Pasar Lokal
                    </Link>
                  </li>
                  <li>
                    <Link href="/kategori/budaya" onClick={closeAll}>
                      Budaya &amp; Komunitas
                    </Link>
                  </li>
                </ul>
              </div>
            </div>

            <Link
              href="/legal/tentang-kami"
              aria-current={pathname.startsWith("/legal") ? "page" : undefined}
              onClick={closeAll}
            >
              Penerbit
            </Link>
          </div>
        </nav>
      </header>

      <div
        id="portal-mobile-drawer"
        className="mobile-drawer-layer"
        hidden={!menuOpen}
        onClick={(e) => {
          if (e.target === e.currentTarget) {
            setMenuOpen(false);
            mobileTriggerRef.current?.focus();
          }
        }}
      >
        <div
          className="mobile-drawer"
          role="dialog"
          aria-modal="true"
          aria-label="Navigasi seluler"
        >
          <div className="mobile-drawer-head">
            <strong>Info Bangli Bali</strong>
            <button
              ref={mobileCloseRef}
              type="button"
              className="mobile-menu-button"
              onClick={() => {
                setMenuOpen(false);
                mobileTriggerRef.current?.focus();
              }}
            >
              Tutup
            </button>
          </div>
          <nav aria-label="Navigasi seluler utama">
            <ul className="mobile-drawer-list">
              <li>
                <Link
                  href="/"
                  className="mobile-drawer-link"
                  onClick={closeAll}
                >
                  Beranda
                </Link>
              </li>
              <li>
                <Link
                  href="/cari"
                  className="mobile-drawer-link"
                  onClick={closeAll}
                >
                  Bali Terkini
                </Link>
              </li>
              {REGIONS.map((reg) => (
                <li key={reg.slug}>
                  <Link
                    href={`/daerah/${reg.slug}`}
                    className="mobile-drawer-link"
                    onClick={closeAll}
                  >
                    Wilayah {reg.label}
                  </Link>
                </li>
              ))}
              <li>
                <Link
                  href="/legal/tentang-kami"
                  className="mobile-drawer-link"
                  onClick={closeAll}
                >
                  Penerbit
                </Link>
              </li>
              <li>
                <Link
                  href="/pengaduan"
                  className="mobile-drawer-link"
                  onClick={closeAll}
                >
                  Pengaduan &amp; Hak Jawab
                </Link>
              </li>
            </ul>
          </nav>
        </div>
      </div>

      <div id="main-content">{children}</div>

      <footer className="portal-footer">
        <div className="shell footer-grid">
          <div>
            <div className="footer-title">Info Bangli Bali</div>
            <p>
              Jurnalisme lokal terverifikasi untuk Kabupaten Bangli: Bangli,
              Kintamani, Susut, dan Tembuku.
            </p>
          </div>
          <div>
            <strong>Jelajahi</strong>
            <Link href="/cari">Indeks berita</Link>
            <Link href="/daerah/bangli">Wilayah Bangli</Link>
            <Link href="/daerah/kintamani">Wilayah Kintamani</Link>
          </div>
          <div>
            <strong>Informasi redaksi</strong>
            {LEGAL_LINKS.map((item) => (
              <Link key={item.href} href={item.href}>
                {item.label}
              </Link>
            ))}
          </div>
        </div>
        <div className="shell footer-bottom">
          © 2026 Info Bangli Bali · Hak cipta dilindungi
        </div>
      </footer>
    </>
  );
}
