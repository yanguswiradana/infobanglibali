"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";

const NAV_LINKS = [
  { href: "/", label: "Beranda" },
  { href: "/daerah/bangli", label: "Bangli" },
  { href: "/daerah/kintamani", label: "Kintamani" },
  { href: "/daerah/susut", label: "Susut" },
  { href: "/daerah/tembuku", label: "Tembuku" },
  { href: "/cari", label: "Cari" },
  { href: "/legal/redaksi", label: "Redaksi" },
];

const LEGAL_LINKS = [
  { href: "/legal/tentang-kami", label: "Tentang Kami" },
  { href: "/legal/redaksi", label: "Redaksi" },
  { href: "/legal/pedoman-media-siber", label: "Pedoman Media Siber" },
  { href: "/legal/privasi", label: "Privasi" },
  { href: "/legal/syarat-ketentuan", label: "Syarat & Ketentuan" },
  { href: "/legal/hak-cipta", label: "Hak Cipta" },
  { href: "/legal/iklan", label: "Iklan" },
  { href: "/legal/kontak", label: "Kontak" },
  { href: "/pengaduan", label: "Pengaduan & Hak Jawab" },
];

export function PortalShell({ children }: { children: ReactNode }) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!drawerOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setDrawerOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [drawerOpen]);

  const closeDrawer = () => {
    setDrawerOpen(false);
    triggerRef.current?.focus();
  };

  return (
    <>
      <a className="ibb-skip-link" href="#main-content">
        Langsung ke konten utama
      </a>
      <header className="ibb-header">
        <div className="ibb-header-inner">
          <Link className="ibb-brand" href="/">
            <span className="ibb-brand-mark" aria-hidden="true" />
            <span>Info Bangli Bali</span>
          </Link>

          <nav className="ibb-nav-desktop" aria-label="Navigasi utama">
            {NAV_LINKS.map((item) => (
              <Link key={item.href} href={item.href}>
                {item.label}
              </Link>
            ))}
          </nav>

          <button
            ref={triggerRef}
            type="button"
            className="ibb-menu-btn"
            aria-expanded={drawerOpen}
            aria-controls="mobile-nav-drawer"
            onClick={() => setDrawerOpen(true)}
          >
            Menu
          </button>
        </div>
      </header>

      {drawerOpen && (
        <div
          className="ibb-drawer-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Menu navigasi"
          id="mobile-nav-drawer"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeDrawer();
          }}
        >
          <nav className="ibb-drawer-panel" aria-label="Navigasi seluler">
            <button
              ref={closeRef}
              type="button"
              className="ibb-menu-btn"
              onClick={closeDrawer}
            >
              Tutup Menu
            </button>
            {NAV_LINKS.map((item) => (
              <Link
                key={item.href}
                href={item.href}
                onClick={() => setDrawerOpen(false)}
              >
                {item.label}
              </Link>
            ))}
          </nav>
        </div>
      )}

      <main id="main-content" className="ibb-main">
        {children}
      </main>

      <footer className="ibb-footer">
        <div className="ibb-footer-inner">
          <span>
            Info Bangli Bali — Portal Berita & Informasi Daerah Bangli
          </span>
          <nav
            aria-label="Tautan legal dan transparansi"
            style={{ display: "flex", flexWrap: "wrap", gap: "0.75rem" }}
          >
            {LEGAL_LINKS.map((item) => (
              <Link key={item.href} href={item.href}>
                {item.label}
              </Link>
            ))}
          </nav>
        </div>
      </footer>
    </>
  );
}
