"use client";

import Image from "next/image";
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

      <div className="ibb-utility-bar">
        <div className="ibb-utility-inner">
          <span>Portal Berita Daerah · Kabupaten Bangli, Bali</span>
          <Link href="/pengaduan">Pengaduan &amp; Hak Jawab</Link>
        </div>
      </div>

      <header className="ibb-header">
        <div className="ibb-header-inner">
          <Link className="ibb-brand" href="/">
            <Image
              src="/logo-demo.png"
              alt="Logo Info Bangli Bali"
              width={52}
              height={52}
              priority
            />
            <span className="ibb-brand-text">
              <strong>INFO BANGLI</strong>
              <small>BALI</small>
            </span>
          </Link>

          <div className="ibb-masthead-right">
            <p className="ibb-masthead-tagline">
              Cerita dekat, dilihat lebih jelas.
            </p>
            <form
              action="/cari"
              method="GET"
              className="ibb-masthead-search"
              role="search"
            >
              <input
                type="search"
                name="q"
                placeholder="Cari berita..."
                aria-label="Cari berita"
              />
              <button type="submit">Cari</button>
            </form>
          </div>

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

        <nav className="ibb-nav-bar" aria-label="Navigasi utama">
          <div className="ibb-nav-desktop">
            {NAV_LINKS.map((item) => (
              <Link key={item.href} href={item.href}>
                {item.label}
              </Link>
            ))}
          </div>
        </nav>
      </header>

      {drawerOpen && (
        <div
          className="ibb-drawer-backdrop"
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeDrawer();
          }}
        >
          <div
            id="mobile-nav-drawer"
            className="ibb-drawer-panel"
            role="dialog"
            aria-modal="true"
            aria-label="Navigasi mobile"
          >
            <button
              ref={closeRef}
              type="button"
              className="ibb-menu-btn"
              onClick={closeDrawer}
            >
              Tutup
            </button>
            {NAV_LINKS.map((item) => (
              <Link key={item.href} href={item.href} onClick={closeDrawer}>
                {item.label}
              </Link>
            ))}
            <hr />
            {LEGAL_LINKS.map((item) => (
              <Link key={item.href} href={item.href} onClick={closeDrawer}>
                {item.label}
              </Link>
            ))}
          </div>
        </div>
      )}

      <div id="main-content" className="ibb-main">
        {children}
      </div>

      <footer className="ibb-footer">
        <div className="ibb-footer-inner">
          <div className="ibb-footer-col">
            <h3>Info Bangli Bali</h3>
            <p>
              Jurnalisme lokal terverifikasi untuk masyarakat Bangli, Kintamani,
              Susut, dan Tembuku.
            </p>
          </div>
          <div className="ibb-footer-col">
            <h3>Jelajahi</h3>
            <ul>
              <li>
                <Link href="/">Beranda</Link>
              </li>
              <li>
                <Link href="/daerah/bangli">Bangli</Link>
              </li>
              <li>
                <Link href="/daerah/kintamani">Kintamani</Link>
              </li>
              <li>
                <Link href="/daerah/susut">Susut</Link>
              </li>
              <li>
                <Link href="/daerah/tembuku">Tembuku</Link>
              </li>
              <li>
                <Link href="/cari">Indeks &amp; Pencarian</Link>
              </li>
            </ul>
          </div>
          <div className="ibb-footer-col">
            <h3>Informasi &amp; Redaksi</h3>
            <ul>
              {LEGAL_LINKS.map((item) => (
                <li key={item.href}>
                  <Link href={item.href}>{item.label}</Link>
                </li>
              ))}
            </ul>
          </div>
        </div>
        <div className="ibb-footer-bottom">
          <span>© 2026 Info Bangli Bali · Hak cipta dilindungi</span>
        </div>
      </footer>
    </>
  );
}
