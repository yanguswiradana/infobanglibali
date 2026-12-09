"use client";

import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  articleTypes,
  actors,
  categories,
  regions,
  stories,
  type ActorId,
  type Role,
  type Story,
} from "../lib/fixtures";
import {
  directoryCategories,
  searchStories,
  storiesForArticleType,
  storiesForDirectoryCategory,
} from "../lib/portal-discovery";
import {
  applyWorkflow,
  canUseRole,
  initialArticle,
  isSafeUrl,
  saveDraft,
  type Block,
  type DemoArticle,
  type WorkflowAction,
} from "../lib/workflow";

type Query = Record<string, string | string[] | undefined>;
type Props = { route: string; query: Query };

const storyPath = (story: Story) => `/artikel/${story.id}`;
const queryValue = (query: Query, key: string) => {
  const value = query[key];
  return typeof value === "string" ? value : "";
};
const actorName = (id: ActorId) =>
  actors.find((actor) => actor.id === id)?.name ?? id;
const roleLabels: Record<Role, string> = {
  Owner: "Owner",
  Admin: "Admin",
  Staff: "Staff",
};
const roleDescriptions: Record<Role, string> = {
  Owner: "Mengelola akun Admin dan pengaturan utama.",
  Admin: "Memeriksa, meminta perbaikan, dan menyetujui berita.",
  Staff: "Menulis berita dan mengirimnya untuk diperiksa.",
};
const workflowLabels: Record<DemoArticle["workflow"], string> = {
  DRAFT: "Draf",
  IN_REVIEW: "Menunggu pemeriksaan",
  CHANGES_REQUESTED: "Perlu perbaikan",
  APPROVED: "Disetujui",
};
const publicationLabels: Record<DemoArticle["publication"], string> = {
  NEVER_PUBLISHED: "Belum ditampilkan",
  PUBLISHED: "Tampil di demo",
  WITHDRAWN: "Ditarik dari demo",
};
const blockLabels: Record<Block["type"], string> = {
  paragraph: "Paragraf",
  heading: "Subjudul",
  list: "Daftar",
  image: "Gambar",
  quote: "Kutipan",
  link: "Tautan",
  related: "Berita terkait",
};

function Badge({
  children,
  tone = "neutral",
}: {
  children: React.ReactNode;
  tone?: "neutral" | "green" | "warn" | "dark";
}) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

function LogoMark() {
  return (
    <span className="logo-mark" aria-hidden="true">
      <Image src="/logo-demo.png" alt="" width={130} height={130} priority />
    </span>
  );
}

function StoryImage({
  story,
  priority = false,
}: {
  story: Story;
  priority?: boolean;
}) {
  return (
    <Image
      className="story-image"
      src={story.image}
      alt={story.imageAlt}
      width={900}
      height={560}
      priority={priority}
      unoptimized
    />
  );
}

function StoryCard({
  story,
  compact = false,
}: {
  story: Story;
  compact?: boolean;
}) {
  return (
    <article className={`story-card ${compact ? "story-card-compact" : ""}`}>
      <a
        className="story-thumb"
        href={storyPath(story)}
        aria-label={`Baca: ${story.title}`}
      >
        <StoryImage story={story} />
      </a>
      <div className="story-card-body">
        <div className="meta-line">
          <span>{story.category}</span>
          <span>{story.region}</span>
        </div>
        <h3>
          <a href={storyPath(story)}>{story.title}</a>
        </h3>
        {!compact && <p>{story.excerpt}</p>}
        <div className="fine-line">
          {story.date} · {story.minutes} menit baca
        </div>
      </div>
    </article>
  );
}

function PortalHeader({ route }: { route: string }) {
  const router = useRouter();
  const headerRef = useRef<HTMLElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const suppressSearchOpenOnFocus = useRef(false);
  const mobileMenuButtonRef = useRef<HTMLButtonElement>(null);
  const mobileDrawerRef = useRef<HTMLDivElement>(null);
  const mobileCloseButtonRef = useRef<HTMLButtonElement>(null);
  const directoryButtonRef = useRef<HTMLButtonElement>(null);
  const articlesButtonRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [mobileSection, setMobileSection] = useState<
    "directory" | "articles" | null
  >(null);
  const [openDropdown, setOpenDropdown] = useState<
    "directory" | "articles" | null
  >(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [activeSearchIndex, setActiveSearchIndex] = useState(-1);
  const searchResults = useMemo(
    () => searchStories(searchQuery).slice(0, 5),
    [searchQuery],
  );
  const currentPath = route ? `/${route}` : "/";
  const directoryActive =
    route === "jelajah" ||
    route.startsWith("kategori/") ||
    route.startsWith("wilayah/");
  const articlesActive = route.startsWith("jenis-artikel/");
  const closeNavigation = useCallback(() => {
    setMenuOpen(false);
    setMobileSection(null);
    setOpenDropdown(null);
    setSearchOpen(false);
  }, []);
  const closeMobileDrawer = useCallback((restoreFocus = false) => {
    setMenuOpen(false);
    setMobileSection(null);
    if (restoreFocus) {
      mobileMenuButtonRef.current?.focus();
    }
  }, []);

  useEffect(() => {
    setMenuOpen(false);
    setMobileSection(null);
    setOpenDropdown(null);
    setSearchOpen(false);
  }, [route]);

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mql = window.matchMedia("(min-width: 851px)");
    const handleMediaChange = (event: MediaQueryListEvent) => {
      if (event.matches) {
        setMenuOpen(false);
        setMobileSection(null);
        setOpenDropdown(null);
      }
    };
    mql.addEventListener("change", handleMediaChange);
    return () => mql.removeEventListener("change", handleMediaChange);
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    const prevBodyOverflow = document.body.style.overflow;
    const prevHtmlOverflow = document.documentElement.style.overflow;
    document.body.style.overflow = "hidden";
    document.documentElement.style.overflow = "hidden";
    const rafId = requestAnimationFrame(() => {
      mobileCloseButtonRef.current?.focus();
    });
    return () => {
      cancelAnimationFrame(rafId);
      document.body.style.overflow = prevBodyOverflow;
      document.documentElement.style.overflow = prevHtmlOverflow;
    };
  }, [menuOpen]);

  useEffect(() => {
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (menuOpen) return;
      if (!headerRef.current?.contains(event.target as Node)) closeNavigation();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Tab" && menuOpen) {
        const container = mobileDrawerRef.current;
        if (!container) return;
        const focusables = Array.from(
          container.querySelectorAll<HTMLElement>(
            'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter(
          (el) => !el.closest("[hidden]") && el.getClientRects().length > 0,
        );
        if (focusables.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement as HTMLElement | null;
        if (!active || !container.contains(active)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        } else if (event.shiftKey && active === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && active === last) {
          event.preventDefault();
          first.focus();
        }
        return;
      }
      if (event.key !== "Escape") return;
      if (searchOpen) {
        event.preventDefault();
        setSearchOpen(false);
        setActiveSearchIndex(-1);
        if (document.activeElement !== searchInputRef.current) {
          suppressSearchOpenOnFocus.current = true;
          searchInputRef.current?.focus();
        }
      } else if (openDropdown) {
        event.preventDefault();
        setOpenDropdown(null);
        (openDropdown === "directory"
          ? directoryButtonRef
          : articlesButtonRef
        ).current?.focus();
      } else if (menuOpen) {
        event.preventDefault();
        closeMobileDrawer(true);
      }
    };
    document.addEventListener("pointerdown", closeOnOutsideClick);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsideClick);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [closeMobileDrawer, closeNavigation, menuOpen, openDropdown, searchOpen]);

  const toggleDropdown = (name: "directory" | "articles") => {
    setOpenDropdown((current) => (current === name ? null : name));
    setSearchOpen(false);
  };
  const selectStory = (index: number) => {
    const story = searchResults[index];
    if (!story) return;
    closeNavigation();
    router.push(storyPath(story));
  };
  const submitSearch = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    selectStory(activeSearchIndex < 0 ? 0 : activeSearchIndex);
  };

  return (
    <>
      <div className="demo-strip">
        <span>DEMO · Data simulasi</span>
        <span>Seluruh cerita dan tokoh di halaman ini fiktif.</span>
        <a href="/cms">Buka ruang redaksi</a>
      </div>
      <header className="portal-header" ref={headerRef}>
        <div className="shell header-main">
          <Link
            className="brand"
            href="/"
            aria-label="Info Bangli Bali, beranda demo"
          >
            <LogoMark />
            <span>
              <strong>INFO BANGLI</strong>
              <small>BALI</small>
            </span>
          </Link>
          <div className="header-context">
            <span>Jumat, 27 November 2026 · WITA</span>
            <strong>Cerita dekat, dilihat lebih jelas.</strong>
          </div>
          <div className="header-search">
            <form role="search" onSubmit={submitSearch}>
              <label className="sr-only" htmlFor="portal-search">
                Cari berita
              </label>
              <input
                ref={searchInputRef}
                id="portal-search"
                type="search"
                role="combobox"
                autoComplete="off"
                aria-autocomplete="list"
                aria-controls={
                  searchOpen && searchResults.length
                    ? "portal-search-options"
                    : undefined
                }
                aria-expanded={searchOpen}
                aria-activedescendant={
                  activeSearchIndex >= 0 && searchResults[activeSearchIndex]
                    ? `portal-search-option-${searchResults[activeSearchIndex]!.id}`
                    : undefined
                }
                placeholder="Cari berita"
                value={searchQuery}
                onFocus={() => {
                  if (suppressSearchOpenOnFocus.current) {
                    suppressSearchOpenOnFocus.current = false;
                    return;
                  }
                  setOpenDropdown(null);
                  setSearchOpen(true);
                }}
                onChange={(event) => {
                  setSearchQuery(event.currentTarget.value);
                  setActiveSearchIndex(-1);
                  setSearchOpen(true);
                }}
                onKeyDown={(event) => {
                  if (!searchResults.length) return;
                  if (event.key === "Enter") {
                    event.preventDefault();
                    selectStory(activeSearchIndex < 0 ? 0 : activeSearchIndex);
                  } else if (event.key === "ArrowDown") {
                    event.preventDefault();
                    setSearchOpen(true);
                    setActiveSearchIndex((index) =>
                      index < 0 ? 0 : (index + 1) % searchResults.length,
                    );
                  } else if (event.key === "ArrowUp") {
                    event.preventDefault();
                    setSearchOpen(true);
                    setActiveSearchIndex((index) =>
                      index < 0
                        ? searchResults.length - 1
                        : (index - 1 + searchResults.length) %
                          searchResults.length,
                    );
                  }
                }}
              />
              {!searchQuery && (
                <span className="search-icon" aria-hidden="true">
                  ⌕
                </span>
              )}
              {searchQuery && (
                <button
                  type="button"
                  className="search-clear"
                  aria-label="Hapus pencarian"
                  onClick={() => {
                    setSearchQuery("");
                    setActiveSearchIndex(-1);
                    setSearchOpen(true);
                    searchInputRef.current?.focus();
                  }}
                >
                  <span aria-hidden="true">×</span>
                </button>
              )}
              <div
                id="portal-search-results"
                className="search-results"
                hidden={!searchOpen}
              >
                {!searchQuery.trim() ? (
                  <p className="search-status" role="status">
                    Ketik judul, kategori, wilayah, atau topik.
                  </p>
                ) : searchResults.length ? (
                  <>
                    <ul
                      id="portal-search-options"
                      role="listbox"
                      aria-label="Hasil pencarian"
                    >
                      {searchResults.map((story, index) => (
                        <li key={story.id}>
                          <Link
                            id={`portal-search-option-${story.id}`}
                            role="option"
                            aria-selected={index === activeSearchIndex}
                            href={storyPath(story)}
                            onMouseEnter={() => setActiveSearchIndex(index)}
                            onClick={closeNavigation}
                          >
                            <Image
                              src={story.image}
                              alt=""
                              width={80}
                              height={60}
                              unoptimized
                            />
                            <span className="search-result-copy">
                              <small>{story.category}</small>
                              <strong>{story.title}</strong>
                            </span>
                          </Link>
                        </li>
                      ))}
                    </ul>
                    <p className="search-hint" aria-hidden="true">
                      ↑↓ pilih · Enter buka
                    </p>
                  </>
                ) : (
                  <p className="search-status" role="status">
                    Tidak ada cerita yang cocok. Coba kata lain.
                  </p>
                )}
              </div>
            </form>
          </div>
          <button
            ref={mobileMenuButtonRef}
            className="mobile-menu-button"
            type="button"
            aria-label={menuOpen ? "Tutup menu navigasi" : "Buka menu navigasi"}
            aria-expanded={menuOpen}
            aria-controls="portal-mobile-drawer"
            aria-haspopup="dialog"
            onClick={() => {
              setSearchOpen(false);
              setOpenDropdown(null);
              setMenuOpen((open) => !open);
            }}
          >
            <svg
              className="hamburger-icon"
              width="22"
              height="22"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <line x1="4" y1="6" x2="20" y2="6" />
              <line x1="4" y1="12" x2="20" y2="12" />
              <line x1="4" y1="18" x2="20" y2="18" />
            </svg>
          </button>
        </div>
        <nav
          id="portal-menu"
          aria-label="Navigasi utama"
          className="portal-nav"
        >
          <div className="shell nav-inner">
            <Link
              href="/"
              aria-current={currentPath === "/" ? "page" : undefined}
              onClick={closeNavigation}
            >
              Beranda
            </Link>
            <Link
              href="/indeks"
              aria-current={currentPath === "/indeks" ? "page" : undefined}
              onClick={closeNavigation}
            >
              Bali Terkini
            </Link>
            <div
              className={`nav-dropdown ${directoryActive ? "is-current" : ""}`}
            >
              <button
                ref={directoryButtonRef}
                id="directory-trigger"
                type="button"
                className="nav-trigger"
                aria-expanded={openDropdown === "directory"}
                aria-controls="directory-panel"
                onClick={() => toggleDropdown("directory")}
              >
                Direktori Berita <span aria-hidden="true">⌄</span>
              </button>
              <div
                id="directory-panel"
                className="nav-dropdown-panel directory-panel"
                hidden={openDropdown !== "directory"}
              >
                <section aria-labelledby="directory-categories-heading">
                  <h2 id="directory-categories-heading">Kategori berita</h2>
                  <ul className="directory-grid">
                    {directoryCategories.map((category) => (
                      <li key={category}>
                        <Link
                          href={`/kategori/${encodeURIComponent(category)}`}
                          aria-current={
                            route === `kategori/${category}`
                              ? "page"
                              : undefined
                          }
                          onClick={closeNavigation}
                        >
                          <span>{category}</span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                </section>
                <section
                  className="directory-regions"
                  aria-labelledby="directory-regions-heading"
                >
                  <h2 id="directory-regions-heading">Jelajah wilayah Bangli</h2>
                  <ul>
                    {regions.map((region) => (
                      <li key={region}>
                        <Link
                          href={`/wilayah/${encodeURIComponent(region)}`}
                          aria-current={
                            route === `wilayah/${region}` ? "page" : undefined
                          }
                          onClick={closeNavigation}
                        >
                          {region}
                        </Link>
                      </li>
                    ))}
                  </ul>
                </section>
              </div>
            </div>
            <div
              className={`nav-dropdown ${articlesActive ? "is-current" : ""}`}
            >
              <button
                ref={articlesButtonRef}
                id="articles-trigger"
                type="button"
                className="nav-trigger"
                aria-expanded={openDropdown === "articles"}
                aria-controls="articles-panel"
                onClick={() => toggleDropdown("articles")}
              >
                Artikel <span aria-hidden="true">⌄</span>
              </button>
              <div
                id="articles-panel"
                className="nav-dropdown-panel article-types-panel"
                hidden={openDropdown !== "articles"}
              >
                <section aria-labelledby="article-types-heading">
                  <h2 id="article-types-heading">Jenis artikel · simulasi</h2>
                  <ul>
                    {articleTypes.map((type) => (
                      <li key={type.slug}>
                        <Link
                          href={`/jenis-artikel/${type.slug}`}
                          aria-current={
                            route === `jenis-artikel/${type.slug}`
                              ? "page"
                              : undefined
                          }
                          onClick={closeNavigation}
                        >
                          <span>{type.label}</span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                </section>
              </div>
            </div>
            <Link
              href="/tentang"
              aria-current={currentPath === "/tentang" ? "page" : undefined}
              onClick={closeNavigation}
            >
              Penerbit
            </Link>
          </div>
        </nav>
      </header>
      <div
        id="portal-mobile-drawer"
        className={`mobile-drawer-layer ${menuOpen ? "is-open" : ""}`}
        aria-hidden={!menuOpen}
        inert={!menuOpen ? true : undefined}
      >
        <div
          className="mobile-drawer-backdrop"
          aria-hidden="true"
          onClick={() => closeMobileDrawer(true)}
        />
        <div
          ref={mobileDrawerRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="mobile-drawer-title"
          className="mobile-drawer-panel"
        >
          <div className="mobile-drawer-brand">
            <Link
              href="/"
              className="mobile-drawer-brand-link"
              onClick={() => closeMobileDrawer(false)}
            >
              <Image
                src="/logo-demo.png"
                alt="Logo Info Bangli Bali"
                width={86}
                height={86}
                priority
                className="mobile-drawer-logo"
              />
              <span className="mobile-drawer-brand-copy">
                <strong id="mobile-drawer-title">INFO BANGLI</strong>
                <small>BALI</small>
              </span>
            </Link>
            <button
              ref={mobileCloseButtonRef}
              type="button"
              className="mobile-drawer-close"
              aria-label="Tutup menu navigasi"
              onClick={() => closeMobileDrawer(true)}
            >
              <svg
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <line x1="6" y1="6" x2="18" y2="18" />
                <line x1="18" y1="6" x2="6" y2="18" />
              </svg>
            </button>
          </div>
          <nav
            className="mobile-drawer-scroll"
            aria-label="Navigasi seluler utama"
          >
            <ul className="mobile-drawer-list">
              <li className="mobile-drawer-item">
                <Link
                  href="/"
                  className="mobile-drawer-link"
                  aria-current={currentPath === "/" ? "page" : undefined}
                  onClick={() => closeMobileDrawer(false)}
                >
                  Beranda
                </Link>
              </li>
              <li className="mobile-drawer-item">
                <Link
                  href="/indeks"
                  className="mobile-drawer-link"
                  aria-current={currentPath === "/indeks" ? "page" : undefined}
                  onClick={() => closeMobileDrawer(false)}
                >
                  Bali Terkini
                </Link>
              </li>
              <li
                className={`mobile-drawer-item ${directoryActive ? "is-current" : ""}`}
              >
                <button
                  type="button"
                  className="mobile-drawer-accordion"
                  aria-expanded={mobileSection === "directory"}
                  aria-controls="mobile-directory-panel"
                  onClick={() =>
                    setMobileSection((current) =>
                      current === "directory" ? null : "directory",
                    )
                  }
                >
                  <span>Direktori Berita</span>
                  <svg
                    className="mobile-drawer-chevron"
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <polyline points="6 9 12 15 18 9" />
                  </svg>
                </button>
                <div
                  id="mobile-directory-panel"
                  className="mobile-submenu"
                  hidden={mobileSection !== "directory"}
                >
                  <div className="mobile-submenu-group">
                    <h3 className="mobile-submenu-heading">Kategori berita</h3>
                    <ul>
                      {directoryCategories.map((category) => (
                        <li key={category}>
                          <Link
                            href={`/kategori/${encodeURIComponent(category)}`}
                            aria-current={
                              route === `kategori/${category}`
                                ? "page"
                                : undefined
                            }
                            onClick={() => closeMobileDrawer(false)}
                          >
                            {category}
                          </Link>
                        </li>
                      ))}
                    </ul>
                  </div>
                  <div className="mobile-submenu-group">
                    <h3 className="mobile-submenu-heading">
                      Jelajah wilayah Bangli
                    </h3>
                    <ul>
                      {regions.map((region) => (
                        <li key={region}>
                          <Link
                            href={`/wilayah/${encodeURIComponent(region)}`}
                            aria-current={
                              route === `wilayah/${region}` ? "page" : undefined
                            }
                            onClick={() => closeMobileDrawer(false)}
                          >
                            {region}
                          </Link>
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
              </li>
              <li
                className={`mobile-drawer-item ${articlesActive ? "is-current" : ""}`}
              >
                <button
                  type="button"
                  className="mobile-drawer-accordion"
                  aria-expanded={mobileSection === "articles"}
                  aria-controls="mobile-articles-panel"
                  onClick={() =>
                    setMobileSection((current) =>
                      current === "articles" ? null : "articles",
                    )
                  }
                >
                  <span>Artikel</span>
                  <svg
                    className="mobile-drawer-chevron"
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <polyline points="6 9 12 15 18 9" />
                  </svg>
                </button>
                <div
                  id="mobile-articles-panel"
                  className="mobile-submenu"
                  hidden={mobileSection !== "articles"}
                >
                  <div className="mobile-submenu-group">
                    <h3 className="mobile-submenu-heading">
                      Jenis artikel · simulasi
                    </h3>
                    <ul>
                      {articleTypes.map((type) => (
                        <li key={type.slug}>
                          <Link
                            href={`/jenis-artikel/${type.slug}`}
                            aria-current={
                              route === `jenis-artikel/${type.slug}`
                                ? "page"
                                : undefined
                            }
                            onClick={() => closeMobileDrawer(false)}
                          >
                            {type.label}
                          </Link>
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
              </li>
              <li className="mobile-drawer-item">
                <Link
                  href="/tentang"
                  className="mobile-drawer-link"
                  aria-current={currentPath === "/tentang" ? "page" : undefined}
                  onClick={() => closeMobileDrawer(false)}
                >
                  Penerbit
                </Link>
              </li>
            </ul>
          </nav>
        </div>
      </div>
    </>
  );
}

function PortalFooter() {
  return (
    <footer className="portal-footer">
      <div className="shell footer-grid">
        <div>
          <div className="footer-title">Info Bangli Bali</div>
          <p>
            Prototipe editorial lokal dengan seluruh data dan interaksi
            simulasi.
          </p>
        </div>
        <div>
          <strong>Jelajahi</strong>
          <a href="/indeks">Indeks berita</a>
          <a href="/jelajah">Wilayah Bangli</a>
        </div>
        <div>
          <strong>Informasi demo</strong>
          <a href="/tentang">Tentang dan kontak</a>
          <a href="/galeri">Galeri komponen</a>
          <span>Tidak ada publikasi atau pelacakan nyata.</span>
        </div>
      </div>
      <div className="shell footer-bottom">
        © 2026 · Prototipe lokal · Data simulasi
      </div>
    </footer>
  );
}

function PortalHome({ article }: { article: DemoArticle }) {
  const lead = stories[0]!;
  return (
    <>
      <div className="ticker">
        <div className="shell">
          <strong>KABAR PILIHAN</strong>
          <span>Simulasi · Berlaku sampai 27 Nov 2026, 18.00 WITA</span>
          <a href={storyPath(lead)}>{lead.title}</a>
        </div>
      </div>
      <main id="main" className="shell portal-main">
        <div className="section-heading first-heading">
          <div>
            <span className="kicker">EDISI DEMO · 27 NOVEMBER 2026</span>
            <h1>Cerita dari Bangli, untuk dibaca dekat.</h1>
          </div>
          <p>
            Ruang contoh untuk melihat susunan berita, wilayah, dan perjalanan
            pembaca. Semua kisah di sini rekaan.
          </p>
        </div>
        <section className="lead-grid" aria-label="Berita utama">
          <article className="lead-story">
            <a
              href={storyPath(lead)}
              className="lead-image"
              aria-label={`Baca: ${lead.title}`}
            >
              <StoryImage story={lead} priority />
            </a>
            <div className="lead-copy">
              <div className="meta-line">
                <span>{lead.category}</span>
                <span>{lead.region}</span>
              </div>
              <h2>
                <a href={storyPath(lead)}>{lead.title}</a>
              </h2>
              <p>{lead.deck}</p>
              <div className="fine-line">
                Oleh {lead.author} · {lead.date}
              </div>
            </div>
          </article>
          <div className="lead-side">
            <div className="side-heading">
              Hari ini <span>01 / 03</span>
            </div>
            {stories.slice(1, 4).map((story, index) => (
              <article className="side-story" key={story.id}>
                <span className="story-number">0{index + 1}</span>
                <div>
                  <div className="meta-line">
                    <span>{story.category}</span>
                    <span>{story.region}</span>
                  </div>
                  <h3>
                    <a href={storyPath(story)}>{story.title}</a>
                  </h3>
                  <div className="fine-line">{story.date}</div>
                </div>
              </article>
            ))}
          </div>
        </section>
        <section className="section-block">
          <div className="section-heading">
            <div>
              <span className="kicker">PILIHAN REDAKSI</span>
              <h2>Untuk dibaca pelan</h2>
            </div>
            <a href="/indeks">Lihat semua berita</a>
          </div>
          <div className="card-grid">
            {stories.slice(2, 5).map((story) => (
              <StoryCard key={story.id} story={story} />
            ))}
          </div>
        </section>
        <section className="region-section">
          <div className="section-heading">
            <div>
              <span className="kicker">JELAJAH BANGLI</span>
              <h2>Empat wilayah, banyak sudut pandang</h2>
            </div>
            <a href="/jelajah">Buka jelajah</a>
          </div>
          <div className="region-grid">
            {regions.map((region, index) => (
              <a
                key={region}
                className="region-tile"
                href={`/wilayah/${region}`}
              >
                <span>0{index + 1}</span>
                <strong>{region}</strong>
                <small>
                  {stories.filter((story) => story.region === region).length}{" "}
                  cerita simulasi
                </small>
              </a>
            ))}
          </div>
        </section>
        <section className="section-block">
          <div className="section-heading">
            <div>
              <span className="kicker">TERBARU</span>
              <h2>Yang baru di meja redaksi</h2>
            </div>
            <a href="/indeks">Buka indeks</a>
          </div>
          <div className="compact-grid">
            {stories.slice(3, 6).map((story) => (
              <StoryCard compact key={story.id} story={story} />
            ))}
          </div>
        </section>
        {article.publication === "PUBLISHED" && (
          <section className="section-block demo-publication">
            <Badge tone="green">TERBIT DI DEMO</Badge>
            <h2>{article.title}</h2>
            <p>{article.deck}</p>
            <a className="text-link" href="/artikel/demo-studio">
              Baca hasil simulasi studio
            </a>
          </section>
        )}
        <section className="multimedia-placeholder">
          <div>
            <span className="kicker">MULTIMEDIA · PRATINJAU</span>
            <h2>Cerita juga punya bentuk lain.</h2>
            <p>
              Ruang ini menandai tempat galeri dan video lokal. Tidak ada embed
              atau pemutaran eksternal dalam demo.
            </p>
          </div>
          <div className="media-graphic" aria-hidden="true">
            <span>01</span>
            <span>
              VISUAL
              <br />
              STORY
            </span>
          </div>
        </section>
      </main>
    </>
  );
}

function ArticlePage({ story, demo }: { story?: Story; demo?: DemoArticle }) {
  if (!story && !demo) return <NotFound />;
  const title = story?.title ?? demo!.title;
  const deck = story?.deck ?? demo!.deck;
  const category = story?.category ?? demo!.category;
  const region = story?.region ?? demo!.region;
  return (
    <main id="main" className="shell article-layout">
      <div className="article-main">
        <nav className="breadcrumbs" aria-label="Jejak halaman">
          <Link href="/">Beranda</Link>
          <span>/</span>
          <a href={`/kategori/${category}`}>{category}</a>
          <span>/</span>
          <span>Artikel</span>
        </nav>
        <div className="meta-line large-meta">
          <span>{category}</span>
          <span>{region}</span>
          <span>{demo ? "HASIL STUDIO DEMO" : "CERITA SIMULASI"}</span>
        </div>
        <h1>{title}</h1>
        <p className="article-deck">{deck}</p>
        <div className="byline">
          <span>
            Oleh{" "}
            <a
              href={`/penulis/${encodeURIComponent(story?.author ?? "Maya Arinata")}`}
            >
              {story?.author ?? "Maya Arinata"}
            </a>
          </span>
          <span>Disunting Surya Adi</span>
          <span>
            {story?.date ?? "27 Nov 2026, 10.05 WITA"} · {story?.minutes ?? 4}{" "}
            menit baca
          </span>
        </div>
        <figure className="article-figure">
          <Image
            src={story?.image ?? "/illustrations/kintamani.svg"}
            alt={story?.imageAlt ?? "Ilustrasi lanskap Kintamani"}
            width={1200}
            height={720}
            unoptimized
          />
          <figcaption>
            Ilustrasi lokal untuk prototipe · Bukan dokumentasi peristiwa nyata
          </figcaption>
        </figure>
        <div className="article-body">
          <p className="dropcap">
            Halaman ini adalah simulasi tata baca Info Bangli Bali. Tokoh,
            kegiatan, dan kutipan disusun untuk meninjau pengalaman pembaca
            tanpa menyatakan peristiwa nyata.
          </p>
          {demo ? (
            demo.blocks.map((block, index) => (
              <BlockView key={index} block={block} />
            ))
          ) : (
            <>
              <p>
                {story!.excerpt} Dalam rancangan ini, redaksi dapat menempatkan
                konteks, latar wilayah, dan penjelasan sumber secara
                terstruktur.
              </p>
              <h2>Melihat dari dekat</h2>
              <p>
                Di kawasan {region}, contoh cerita ini mengajak pembaca
                mengikuti detail kecil sehari-hari. Tidak ada klaim faktual
                tentang acara, lembaga, atau orang sungguhan.
              </p>
              <blockquote>
                “Kisah ini disusun khusus sebagai data simulasi untuk
                prototipe.”
              </blockquote>
              <p>
                Setiap artikel sungguhan nantinya membutuhkan verifikasi,
                atribusi, dan persetujuan sesuai kontrak redaksi sebelum tampil
                di portal produksi.
              </p>
            </>
          )}
        </div>
        <div className="article-tags">
          <strong>Topik</strong>
          {(
            story?.tags ??
            demo?.tags.split(",").map((tag) => tag.trim()) ??
            []
          ).map((tag) => (
            <span key={tag}>{tag}</span>
          ))}
        </div>
        <div className="share-panel">
          <strong>Bagikan pratinjau demo</strong>
          <button
            type="button"
            onClick={() => navigator.clipboard?.writeText(window.location.href)}
          >
            Salin tautan lokal
          </button>
          <span>Berbagi nyata tidak diaktifkan.</span>
        </div>
        {demo?.correction && (
          <div className="correction-note">
            <strong>Catatan koreksi · 27 Nov 2026, 10.05 WITA</strong>
            <p>{demo.correction}</p>
          </div>
        )}
        <section className="related">
          <div className="section-heading">
            <div>
              <span className="kicker">BACA JUGA</span>
              <h2>Cerita lain dari Bangli</h2>
            </div>
          </div>
          <div className="compact-grid">
            {stories.slice(1, 3).map((item) => (
              <StoryCard key={item.id} story={item} compact />
            ))}
          </div>
        </section>
      </div>
      <aside className="article-aside">
        <div className="aside-label">DARI WILAYAH INI</div>
        {stories
          .filter((item) => item.region === region && item.id !== story?.id)
          .slice(0, 2)
          .map((item) => (
            <StoryCard key={item.id} story={item} compact />
          ))}
      </aside>
    </main>
  );
}

function BlockView({ block }: { block: Block }) {
  if (block.type === "paragraph") return <p>{block.text}</p>;
  if (block.type === "heading") return <h2>{block.text}</h2>;
  if (block.type === "quote") return <blockquote>“{block.text}”</blockquote>;
  if (block.type === "list")
    return (
      <ul>
        {block.items.map((item, index) => (
          <li key={index}>{item}</li>
        ))}
      </ul>
    );
  if (block.type === "image")
    return (
      <figure>
        <Image
          src={`/illustrations/${block.fixture}.svg`}
          alt={block.caption}
          width={900}
          height={560}
          unoptimized
        />
        <figcaption>{block.caption}</figcaption>
      </figure>
    );
  if (block.type === "link")
    return isSafeUrl(block.url) ? (
      <p>
        <a href={block.url} rel="noopener noreferrer" target="_blank">
          {block.label}
        </a>
      </p>
    ) : null;
  if (block.type !== "related") return null;
  const related = stories.find((story) => story.id === block.storyId);
  return related ? (
    <p className="related-inline">
      Baca juga: <a href={storyPath(related)}>{related.title}</a>
    </p>
  ) : null;
}

function ListingPage({
  heading,
  eyebrow,
  items,
  note,
}: {
  heading: string;
  eyebrow: string;
  items: Story[];
  note?: string;
}) {
  return (
    <main id="main" className="shell listing-page">
      <div className="page-intro">
        <span className="kicker">{eyebrow}</span>
        <h1>{heading}</h1>
        <p>
          {note ??
            "Kumpulan kisah fiksi untuk menilai susunan dan pencarian dalam prototipe."}
        </p>
      </div>
      {items.length ? (
        <div className="listing-grid">
          {items.map((story) => (
            <StoryCard key={story.id} story={story} />
          ))}
        </div>
      ) : (
        <div className="empty-state">
          <strong>Belum ada cerita simulasi di sini.</strong>
          <p>Coba wilayah atau kategori lain.</p>
          <a href="/indeks">Buka indeks</a>
        </div>
      )}
    </main>
  );
}

function SearchPage({ query }: { query: Query }) {
  const search = queryValue(query, "q").trim();
  const category = queryValue(query, "kategori");
  const region = queryValue(query, "wilayah");
  const page = Math.max(
    1,
    Number.parseInt(queryValue(query, "halaman") || "1", 10) || 1,
  );
  const filtered = stories.filter((story) => {
    const haystack =
      `${story.title} ${story.deck} ${story.category} ${story.region} ${story.tags.join(" ")}`.toLocaleLowerCase(
        "id",
      );
    return (
      (!search || haystack.includes(search.toLocaleLowerCase("id"))) &&
      (!category || category === story.category) &&
      (!region || region === story.region)
    );
  });
  const pages = Math.max(1, Math.ceil(filtered.length / 4));
  const shown = filtered.slice(
    (Math.min(page, pages) - 1) * 4,
    Math.min(page, pages) * 4,
  );
  const pageUrl = (number: number) =>
    `/cari?${new URLSearchParams({ q: search, kategori: category, wilayah: region, halaman: String(number) })}`;
  return (
    <main id="main" className="shell search-page">
      <div className="page-intro">
        <span className="kicker">PENCARIAN DEMO</span>
        <h1>Cari cerita Bangli</h1>
        <p>
          Pencarian dasar atas data fiksi; tidak mencerminkan indeks produksi.
        </p>
      </div>
      <form className="search-form" action="/cari" method="get">
        <label htmlFor="story-query">Kata kunci</label>
        <div className="search-row">
          <input
            id="story-query"
            name="q"
            type="search"
            defaultValue={search}
            placeholder="Contoh: kebun, warga, sawah"
          />
          <button type="submit">Cari cerita</button>
        </div>
        <div className="filter-row">
          <label>
            Kategori
            <select name="kategori" defaultValue={category}>
              <option value="">Semua kategori</option>
              {categories
                .filter((item) => item !== "Semua")
                .map((item) => (
                  <option key={item}>{item}</option>
                ))}
            </select>
          </label>
          <label>
            Wilayah
            <select name="wilayah" defaultValue={region}>
              <option value="">Semua wilayah</option>
              {regions.map((item) => (
                <option key={item}>{item}</option>
              ))}
            </select>
          </label>
        </div>
      </form>
      <div className="results-heading">
        <strong>{filtered.length} cerita simulasi</strong>
        <span>{search ? `Hasil untuk “${search}”` : "Semua cerita"}</span>
      </div>
      {shown.length ? (
        <div className="listing-grid">
          {shown.map((story) => (
            <StoryCard key={story.id} story={story} />
          ))}
        </div>
      ) : (
        <div className="empty-state">
          <strong>Tidak ada cerita yang cocok.</strong>
          <p>Periksa ejaan atau lepaskan salah satu filter.</p>
          <a href="/cari">Lihat semua cerita</a>
        </div>
      )}
      {pages > 1 && (
        <nav aria-label="Halaman hasil" className="pagination">
          {Array.from({ length: pages }, (_, index) => (
            <a
              key={index}
              href={pageUrl(index + 1)}
              aria-current={page === index + 1 ? "page" : undefined}
            >
              {index + 1}
            </a>
          ))}
        </nav>
      )}
    </main>
  );
}

function GalleryPage() {
  return (
    <main id="main" className="shell gallery-page">
      <div className="page-intro">
        <span className="kicker">FE-00 · SISTEM VISUAL</span>
        <h1>Galeri komponen</h1>
        <p>Warna, tipografi, dan komponen dasar pada satu halaman uji.</p>
      </div>
      <div className="gallery-grid">
        <section className="gallery-panel">
          <h2>Palet brand</h2>
          <div className="swatches">
            <div className="swatch-green">
              Bangli Green
              <br />
              #8BC53E
            </div>
            <div className="swatch-blue">
              Info Blue-Grey
              <br />
              #34505C
            </div>
            <div className="swatch-cream">
              Samoyed Cream
              <br />
              #F3E6DB
            </div>
            <div className="swatch-forest">
              Forest Green
              <br />
              #455339
            </div>
            <div className="swatch-beige">
              Soft Beige
              <br />
              #D6D1BD
            </div>
          </div>
        </section>
        <section className="gallery-panel">
          <h2>Tipografi</h2>
          <h3>Montserrat untuk judul</h3>
          <p>
            Open Sans untuk isi. Bacaan yang padat tetap lapang, jelas, dan
            dekat dengan pembaca.
          </p>
          <p className="fine-line">Keterangan, metadata, dan tanggal WITA.</p>
        </section>
        <section className="gallery-panel">
          <h2>Kontrol</h2>
          <div className="gallery-actions">
            <button type="button">Aksi utama</button>
            <button type="button" className="secondary-button">
              Aksi kedua
            </button>
            <button type="button" disabled>
              Tidak tersedia
            </button>
          </div>
          <label>
            Masukan berlabel
            <input placeholder="Contoh isian" />
          </label>
          <div className="badge-row">
            <Badge tone="green">Disetujui</Badge>
            <Badge tone="warn">Perlu tinjauan</Badge>
            <Badge>Data simulasi</Badge>
          </div>
        </section>
        <section className="gallery-panel">
          <h2>Keadaan</h2>
          <div className="empty-state">
            <strong>Belum ada hasil</strong>
            <p>Coba ubah pencarian atau filter.</p>
          </div>
          <div className="loading-demo" role="status">
            Memuat contoh…
          </div>
          <div className="error-demo" role="alert">
            Contoh kesalahan: data demo tidak tersedia.
          </div>
        </section>
      </div>
    </main>
  );
}

function NotFound() {
  return (
    <main id="main" className="shell not-found">
      <span className="kicker">HALAMAN DEMO</span>
      <h1>Halaman belum tersedia.</h1>
      <p>Alamat ini tidak termasuk perjalanan prototipe.</p>
      <Link href="/">Kembali ke beranda</Link>
    </main>
  );
}

const workspaceLinks = [
  {
    href: "/cms",
    label: "Ringkasan",
    code: "01",
    roles: ["Owner", "Admin", "Staff"],
  },
  {
    href: "/cms/artikel",
    label: "Daftar berita",
    code: "02",
    roles: ["Admin", "Staff"],
  },
  {
    href: "/cms/media",
    label: "Foto dan ilustrasi",
    code: "04",
    roles: ["Owner", "Admin", "Staff"],
  },
  {
    href: "/cms/taksonomi",
    label: "Kategori dan wilayah",
    code: "05",
    roles: ["Owner", "Admin", "Staff"],
  },
  {
    href: "/cms/beranda",
    label: "Tampilan halaman utama",
    code: "06",
    roles: ["Owner", "Admin"],
  },
  {
    href: "/cms/pengaturan",
    label: "Pengaturan",
    code: "07",
    roles: ["Owner", "Admin"],
  },
  {
    href: "/cms/studio",
    label: "Editor berita",
    code: "08",
    roles: ["Admin", "Staff"],
  },
  {
    href: "/cms/brief",
    label: "Permintaan sponsor",
    code: "09",
    roles: ["Staff"],
  },
] as const;

function WorkspaceShell({
  route,
  actorId,
  role,
  onActor,
  onRole,
  onReset,
  children,
}: {
  route: string;
  actorId: ActorId;
  role: Role;
  onActor: (id: ActorId) => void;
  onRole: (role: Role) => void;
  onReset: () => void;
  children: React.ReactNode;
}) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const actor = actors.find((item) => item.id === actorId) ?? actors[0];
  const currentPage =
    workspaceLinks.find((link) => link.href.slice(1) === route)?.label ??
    "Ringkasan";
  return (
    <div className="workspace">
      <a className="skip-link" href="#main">
        Lewati ke konten
      </a>
      <div className="workspace-demo">
        <strong>DEMO · Data simulasi</strong>
        <span>Ruang redaksi ini tidak tersambung ke sistem nyata.</span>
        <Link href="/">Lihat portal</Link>
      </div>
      <div className="workspace-frame">
        <aside
          className={`workspace-sidebar ${sidebarOpen ? "sidebar-open" : ""}`}
        >
          <a className="workspace-brand" href="/cms">
            <LogoMark />
            <span>
              <strong>INFO BANGLI</strong>
              <small>RUANG REDAKSI</small>
            </span>
          </a>
          <div className="sidebar-caption">MENU REDAKSI</div>
          <nav aria-label="Menu ruang redaksi">
            {workspaceLinks
              .filter((link) =>
                (link.roles as readonly string[]).includes(role),
              )
              .map((link) => (
                <a
                  key={link.href}
                  href={link.href}
                  aria-current={
                    route === link.href.slice(1) ? "page" : undefined
                  }
                >
                  <span>{link.code}</span>
                  {link.label}
                </a>
              ))}
          </nav>
          <div className="sidebar-bottom">
            <div className="sidebar-caption">INFO DEMO</div>
            <strong>Contoh lokal</strong>
            <p>Perubahan hanya tersimpan di browser ini.</p>
            <a href="/galeri">Lihat contoh komponen</a>
          </div>
        </aside>
        <div className="workspace-content">
          <header className="workspace-topbar">
            <button
              className="sidebar-toggle"
              type="button"
              aria-expanded={sidebarOpen}
              onClick={() => setSidebarOpen(!sidebarOpen)}
            >
              {sidebarOpen ? "Tutup navigasi" : "Buka navigasi"}
            </button>
            <div>
              <span className="topbar-label">
                Ruang redaksi / {currentPage}
              </span>
              <strong>Jumat, 27 November 2026 · WITA</strong>
            </div>
            <div className="topbar-actions">
              <span
                className="notification-mark"
                aria-label="2 pemberitahuan contoh"
              >
                2
              </span>
              <span className="avatar">
                {actor.name
                  .split(" ")
                  .map((part) => part[0])
                  .slice(0, 2)
                  .join("")}
              </span>
            </div>
          </header>
          <div className="persona-bar">
            <div>
              <label htmlFor="actor-select">Pengguna contoh</label>
              <select
                id="actor-select"
                value={actorId}
                onChange={(event) => onActor(event.target.value as ActorId)}
              >
                {actors.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name} · {roleLabels[item.tier]}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="role-select">Peran yang dipakai</label>
              <select
                id="role-select"
                value={role}
                onChange={(event) => onRole(event.target.value as Role)}
              >
                {actor.grants.map((grant) => (
                  <option key={grant} value={grant}>
                    {roleLabels[grant]}
                  </option>
                ))}
              </select>
            </div>
            <div className="persona-note">
              Pengguna: <strong>{actor.name}</strong>
              <br />
              {roleDescriptions[role]}
              <br />
              Hanya peran ini yang digunakan.
            </div>
            <button className="reset-button" type="button" onClick={onReset}>
              Ulangi demo
            </button>
          </div>
          {children}
        </div>
      </div>
    </div>
  );
}

function Dashboard({ article, role }: { article: DemoArticle; role: Role }) {
  const editorial = ["Admin", "Staff"].includes(role);
  const activeRole = roleLabels[role];
  return (
    <main id="main" className="workspace-main">
      <div className="workspace-heading">
        <div>
          <span className="kicker">RUANG REDAKSI · DEMO</span>
          <h1>Ringkasan ruang redaksi</h1>
          <p>
            Ringkasan berita untuk peran {activeRole}. Semua data di halaman ini
            hanya simulasi.
          </p>
        </div>
        <Badge tone="green">Data contoh</Badge>
      </div>
      <div className="stat-grid">
        <div>
          <span>Berita</span>
          <strong>{editorial ? "06" : "—"}</strong>
          <small>
            {editorial
              ? "Termasuk 1 berita latihan"
              : "Tidak tersedia untuk peran ini"}
          </small>
        </div>
        <div>
          <span>Menunggu pemeriksaan</span>
          <strong>
            {editorial ? (article.workflow === "IN_REVIEW" ? "01" : "00") : "—"}
          </strong>
          <small>Versi berita saat ini</small>
        </div>
        <div>
          <span>Pemberitahuan</span>
          <strong>02</strong>
          <small>Contoh pesan</small>
        </div>
      </div>
      <div className="workspace-columns">
        <section className="work-panel">
          <div className="panel-heading">
            <div>
              <span className="kicker">
                {role === "Owner" ? "AKUN" : "BERITA"}
              </span>
              <h2>
                {role === "Owner"
                  ? "Pengelolaan akun"
                  : role === "Admin"
                    ? "Berita untuk diperiksa"
                    : editorial
                      ? "Berita saya"
                      : "Aktivitas ruang redaksi"}
              </h2>
            </div>
            {editorial && <a href="/cms/artikel">Lihat daftar</a>}
          </div>
          {editorial ? (
            <div className="task-row">
              <span className="task-marker">01</span>
              <div>
                <strong>{article.title}</strong>
                <p>
                  Versi {article.version} · {workflowLabels[article.workflow]} ·{" "}
                  {article.region}
                </p>
              </div>
              <a href="/cms/studio">Buka editor berita</a>
            </div>
          ) : (
            <div className="empty-state">
              <strong>Owner mengelola akun dan pengaturan.</strong>
              <p>
                Pengaturan di demo ini hanya contoh dan tidak mengubah sistem
                nyata.
              </p>
            </div>
          )}
          <div className="task-row">
            <span className="task-marker">02</span>
            <div>
              <strong>Lihat tampilan halaman utama</strong>
              <p>Perubahan belum memengaruhi portal.</p>
            </div>
            <a href="/cms/beranda">Lihat contoh</a>
          </div>
        </section>
        <aside className="work-panel notifications">
          <div className="panel-heading">
            <div>
              <span className="kicker">PESAN</span>
              <h2>Pemberitahuan</h2>
            </div>
          </div>
          <div className="notice-item">
            <strong>Rapat redaksi contoh</strong>
            <p>Pemeriksaan susunan berita contoh · 11.00 WITA</p>
          </div>
          <div className="notice-item">
            <strong>Demo siap diperiksa</strong>
            <p>Perubahan tersimpan di browser ini.</p>
          </div>
          <div className="panel-foot">
            Demo tidak mengirim email atau pemberitahuan ke ponsel.
          </div>
        </aside>
      </div>
      <section className="workspace-bottom">
        <div>
          <span className="kicker">AKSES CEPAT</span>
          <h2>Buka halaman</h2>
        </div>
        <div className="quick-actions">
          <a
            href={
              role === "Owner"
                ? "/cms/pengaturan"
                : editorial
                  ? "/cms/studio"
                  : "/cms/media"
            }
          >
            {role === "Owner"
              ? "Buka pengaturan"
              : editorial
                ? "Buka editor berita"
                : "Lihat foto dan ilustrasi"}
          </a>
          <a href={role === "Owner" ? "/cms/beranda" : "/cms/artikel"}>
            {role === "Owner"
              ? "Lihat tampilan halaman utama"
              : "Lihat daftar berita"}
          </a>
          <Link href="/">Lihat portal</Link>
        </div>
      </section>
    </main>
  );
}

function ArticleList({ article, role }: { article: DemoArticle; role: Role }) {
  const [filter, setFilter] = useState("");
  const [status, setStatus] = useState("semua");
  const canEdit = ["Admin", "Staff"].includes(role);
  const entries = [
    {
      id: "studio",
      title: article.title,
      status: article.workflow,
      statusLabel: workflowLabels[article.workflow],
      region: article.region,
      author: actorName(article.contributorId),
    },
    ...stories.slice(0, 4).map((story) => ({
      id: story.id,
      title: story.title,
      status: "PUBLISHED",
      statusLabel: publicationLabels.PUBLISHED,
      region: story.region,
      author: story.author,
    })),
  ].filter(
    (item) =>
      item.title
        .toLocaleLowerCase("id")
        .includes(filter.toLocaleLowerCase("id")) &&
      (status === "semua" ||
        (status === "tinjauan"
          ? item.status === "IN_REVIEW"
          : item.status === "PUBLISHED")),
  );
  return (
    <main id="main" className="workspace-main">
      <div className="workspace-heading">
        <div>
          <span className="kicker">KONTEN · DEMO</span>
          <h1>Daftar berita</h1>
          <p>
            Cari berita contoh atau pilih statusnya. Pemeriksaan dan persetujuan
            tersedia di halaman Editor berita.
          </p>
        </div>
        {canEdit && (
          <a className="primary-button" href="/cms/studio">
            Buka editor berita
          </a>
        )}
      </div>
      <div className="work-panel">
        <div className="list-tools">
          <label>
            Cari judul
            <input
              type="search"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              placeholder="Masukkan judul berita"
            />
          </label>
          <label>
            Status
            <select
              value={status}
              onChange={(event) => setStatus(event.target.value)}
            >
              <option value="semua">Semua status</option>
              <option value="tinjauan">Menunggu pemeriksaan</option>
              <option value="terbit">Tampil di demo</option>
            </select>
          </label>
        </div>
        {entries.length ? (
          <div
            className="article-table"
            role="table"
            aria-label="Daftar berita contoh"
          >
            <div className="table-head" role="row">
              <span>Judul</span>
              <span>Wilayah</span>
              <span>Status</span>
              <span>Penulis</span>
              <span>Aksi</span>
            </div>
            {entries.map((item) => (
              <div className="table-row" role="row" key={item.id}>
                <strong>{item.title}</strong>
                <span>{item.region}</span>
                <span>
                  <Badge tone={item.status === "PUBLISHED" ? "green" : "warn"}>
                    {item.statusLabel}
                  </Badge>
                </span>
                <span>{item.author}</span>
                <a
                  href={
                    item.id === "studio"
                      ? "/cms/studio"
                      : storyPath(
                          stories.find((story) => story.id === item.id)!,
                        )
                  }
                >
                  {item.id === "studio" ? "Sunting" : "Lihat"}
                </a>
              </div>
            ))}
          </div>
        ) : (
          <div className="empty-state">
            <strong>Tidak ada berita yang cocok.</strong>
            <p>Ubah kata kunci atau status untuk melihat hasil lain.</p>
          </div>
        )}
      </div>
    </main>
  );
}

function WorkspaceSection({ route, role }: { route: string; role: Role }) {
  const key = route.split("/")[1] ?? "";
  const section = {
    media: [
      "Foto dan ilustrasi",
      "Gambar membantu pembaca mengenali berita dan muncul di kartu atau isi artikel. Di demo ini, semua gambar hanya ilustrasi contoh; unggah foto belum aktif.",
    ],
    taksonomi: [
      "Kategori dan wilayah",
      "Daftar kategori dan wilayah yang dipakai pada berita contoh.",
    ],
    beranda: [
      "Tampilan halaman utama",
      "Lihat urutan bagian di halaman utama. Perubahan belum memengaruhi portal.",
    ],
    pengaturan: [
      "Pengaturan",
      "Contoh pengaturan untuk dilihat. Tidak terhubung ke sistem nyata.",
    ],
  }[key] ?? ["Ruang redaksi", "Halaman contoh."];
  return (
    <main id="main" className="workspace-main">
      <div className="workspace-heading">
        <div>
          <span className="kicker">RUANG KERJA · DEMO</span>
          <h1>{section[0]}</h1>
          <p>{section[1]}</p>
        </div>
        <Badge>Contoh tampilan</Badge>
      </div>
      {key === "media" ? (
        <div className="media-grid">
          {stories.slice(0, 3).map((story) => (
            <figure className="media-card" key={story.id}>
              <StoryImage story={story} />
              <figcaption>
                <strong>{story.region} · ilustrasi</strong>
                <span>{story.imageAlt}</span>
                <small>Gambar contoh, bukan foto peristiwa nyata.</small>
              </figcaption>
            </figure>
          ))}
          <div className="media-card media-upload">
            <strong>Tambah gambar</strong>
            <p>Untuk demo ini, gunakan gambar contoh yang sudah tersedia.</p>
            <button type="button" disabled>
              Unggah belum tersedia
            </button>
          </div>
        </div>
      ) : key === "taksonomi" ? (
        <div className="work-panel">
          <div className="panel-heading">
            <h2>Kategori berita</h2>
          </div>
          <div className="taxonomy-list">
            {categories
              .filter((item) => item !== "Semua")
              .map((item) => (
                <span key={item}>{item}</span>
              ))}
          </div>
          <div className="panel-heading">
            <h2>Wilayah</h2>
          </div>
          <div className="taxonomy-list">
            {regions.map((item) => (
              <span key={item}>{item}</span>
            ))}
          </div>
        </div>
      ) : key === "beranda" ? (
        <div className="work-panel">
          <div className="panel-heading">
            <h2>Urutan bagian di halaman utama</h2>
            <Link href="/">Lihat portal</Link>
          </div>
          {[
            "Berita utama",
            "Pilihan redaksi",
            "Jelajah Bangli",
            "Terbaru",
            "Multimedia",
          ].map((item, index) => (
            <div className="task-row" key={item}>
              <span className="task-marker">0{index + 1}</span>
              <strong>{item}</strong>
              <span>Contoh tampilan</span>
            </div>
          ))}
        </div>
      ) : (
        <div className="work-panel">
          <div className="panel-heading">
            <h2>Contoh pengaturan</h2>
          </div>
          <div className="settings-row">
            <span>Zona waktu</span>
            <strong>WITA · Asia/Makassar</strong>
          </div>
          <div className="settings-row">
            <span>Sumber data</span>
            <strong>Browser ini</strong>
          </div>
          <div className="settings-row">
            <span>Peran yang dipakai</span>
            <strong>{roleLabels[role]}</strong>
          </div>
          <div className="error-demo" role="note">
            Demo ini tidak terhubung ke sistem atau akun nyata.
          </div>
        </div>
      )}
    </main>
  );
}

function CommercialBrief({
  article,
  onAction,
}: {
  article: DemoArticle;
  onAction: (action: WorkflowAction) => void;
}) {
  return (
    <main id="main" className="workspace-main">
      <div className="workspace-heading">
        <div>
          <span className="kicker">SPONSOR · DEMO</span>
          <h1>Permintaan sponsor</h1>
          <p>
            Staff dapat mengirim permintaan sponsor. Admin tetap memeriksa dan
            menyetujui berita secara terpisah.
          </p>
        </div>
      </div>
      <div className="work-panel">
        <h2>Permintaan untuk berita contoh</h2>
        <p>{article.title}</p>
        <p>
          Status permintaan:{" "}
          <strong>
            {article.commercialBrief ? "Dicatat" : "Belum dicatat"}
          </strong>
        </p>
        <button
          type="button"
          disabled={!article.sponsored || article.commercialBrief}
          onClick={() => onAction("commercialBrief")}
        >
          Simpan permintaan contoh
        </button>
        {!article.sponsored && (
          <p className="fine-line">
            Tandai berita sebagai sponsor di Editor berita sebelum permintaan
            dapat disimpan.
          </p>
        )}
      </div>
    </main>
  );
}

function Studio({
  article,
  role,
  actorId,
  onSave,
  onAction,
}: {
  article: DemoArticle;
  role: Role;
  actorId: ActorId;
  onSave: (
    patch: Parameters<typeof saveDraft>[3],
    expectedVersion: number,
  ) => void;
  onAction: (action: WorkflowAction, feedback?: string) => void;
}) {
  const [title, setTitle] = useState(article.title);
  const [deck, setDeck] = useState(article.deck);
  const [category, setCategory] = useState(article.category);
  const [region, setRegion] = useState(article.region);
  const [tags, setTags] = useState(article.tags);
  const [seo, setSeo] = useState(article.seo);
  const [credit, setCredit] = useState(article.credit);
  const [blocks, setBlocks] = useState<Block[]>(article.blocks);
  const [risk, setRisk] = useState(article.risk);
  const [breakingFactsChecked, setBreakingFactsChecked] = useState(
    article.breakingFactsChecked,
  );
  const [breakingFollowUp, setBreakingFollowUp] = useState(
    article.breakingFollowUp,
  );
  const [sponsored, setSponsored] = useState(article.sponsored);
  const [correction, setCorrection] = useState(article.correction);
  const [feedback, setFeedback] = useState("");
  const [tab, setTab] = useState<"edit" | "preview" | "history">("edit");
  const [compare, setCompare] = useState(0);
  const [autosaveStatus, setAutosaveStatus] = useState("Draf contoh siap.");
  const [conflict, setConflict] = useState(false);
  const canEdit = ["Staff", "Admin"].includes(role);
  const isAuthor = actorId === article.contributorId;
  const canReview = role === "Admin" && !isAuthor;
  const contentDirty =
    title !== article.title ||
    deck !== article.deck ||
    category !== article.category ||
    region !== article.region ||
    tags !== article.tags ||
    seo !== article.seo ||
    credit !== article.credit ||
    JSON.stringify(blocks) !== JSON.stringify(article.blocks) ||
    risk !== article.risk ||
    breakingFactsChecked !== article.breakingFactsChecked ||
    breakingFollowUp !== article.breakingFollowUp ||
    sponsored !== article.sponsored ||
    correction !== article.correction;
  const canSubmit =
    canEdit && isAuthor && article.workflow === "DRAFT" && !article.frozen;
  const canRequestChanges =
    canReview &&
    article.workflow === "IN_REVIEW" &&
    !contentDirty &&
    !article.frozen;
  const canApproveFirst =
    canReview &&
    article.workflow === "IN_REVIEW" &&
    !article.firstApproval &&
    !contentDirty &&
    !article.frozen;
  const canApproveSecond =
    canReview &&
    risk === "high" &&
    article.workflow === "IN_REVIEW" &&
    article.firstApproval?.version === article.version &&
    article.firstApproval.actorId !== actorId &&
    !contentDirty &&
    !article.frozen;
  const canPublish =
    role === "Admin" &&
    !isAuthor &&
    article.workflow === "APPROVED" &&
    article.firstApproval?.version === article.version &&
    (risk !== "high" || article.secondApproval?.version === article.version) &&
    !contentDirty &&
    !article.frozen;
  useEffect(() => {
    try {
      const pending = window.sessionStorage.getItem("ibb-studio-pending-v1");
      if (!pending) return;
      const draft = JSON.parse(pending) as Pick<
        DemoArticle,
        | "title"
        | "deck"
        | "category"
        | "region"
        | "tags"
        | "seo"
        | "credit"
        | "blocks"
        | "risk"
        | "breakingFactsChecked"
        | "breakingFollowUp"
        | "sponsored"
        | "correction"
      > & { baseVersion: number };
      if (draft.baseVersion !== article.version) {
        setConflict(true);
        setAutosaveStatus(
          "Versi berita berubah. Buang draf lama untuk memuat versi terbaru.",
        );
        return;
      }
      setTitle(draft.title);
      setDeck(draft.deck);
      setCategory(draft.category);
      setRegion(draft.region);
      setTags(draft.tags);
      setSeo(draft.seo);
      setCredit(draft.credit);
      setBlocks(draft.blocks);
      setRisk(draft.risk);
      setBreakingFactsChecked(draft.breakingFactsChecked);
      setBreakingFollowUp(draft.breakingFollowUp);
      setSponsored(draft.sponsored);
      setCorrection(draft.correction);
      setAutosaveStatus("Draf terakhir dipulihkan dari browser.");
    } catch {
      window.sessionStorage.removeItem("ibb-studio-pending-v1");
    }
  }, [article.version]);
  useEffect(() => {
    if (!contentDirty || conflict) return;
    setAutosaveStatus("Menyimpan perubahan…");
    const timer = window.setTimeout(() => {
      window.sessionStorage.setItem(
        "ibb-studio-pending-v1",
        JSON.stringify({
          baseVersion: article.version,
          title,
          deck,
          category,
          region,
          tags,
          seo,
          credit,
          blocks,
          risk,
          breakingFactsChecked,
          breakingFollowUp,
          sponsored,
          correction,
        }),
      );
      setAutosaveStatus(
        "Perubahan tersimpan di browser ini. Draf belum dikirim untuk diperiksa.",
      );
    }, 700);
    return () => window.clearTimeout(timer);
  }, [
    article.version,
    title,
    deck,
    category,
    region,
    tags,
    seo,
    credit,
    blocks,
    risk,
    breakingFactsChecked,
    breakingFollowUp,
    sponsored,
    correction,
    contentDirty,
    conflict,
  ]);
  const save = () => {
    if (conflict) return;
    window.sessionStorage.removeItem("ibb-studio-pending-v1");
    onSave(
      {
        title,
        deck,
        category,
        region,
        tags,
        seo,
        credit,
        blocks,
        risk,
        breakingFactsChecked,
        breakingFollowUp,
        sponsored,
        correction,
      },
      article.version,
    );
  };
  const discardConflict = () => {
    window.sessionStorage.removeItem("ibb-studio-pending-v1");
    setConflict(false);
    setTitle(article.title);
    setDeck(article.deck);
    setCategory(article.category);
    setRegion(article.region);
    setTags(article.tags);
    setSeo(article.seo);
    setCredit(article.credit);
    setBlocks(article.blocks);
    setRisk(article.risk);
    setBreakingFactsChecked(article.breakingFactsChecked);
    setBreakingFollowUp(article.breakingFollowUp);
    setSponsored(article.sponsored);
    setCorrection(article.correction);
    setAutosaveStatus("Draf lama dibuang. Versi terbaru siap disunting.");
  };
  const addBlock = (type: Block["type"]) => {
    const block: Block =
      type === "list"
        ? { type, items: ["Poin baru"] }
        : type === "image"
          ? { type, fixture: "kintamani", caption: "Ilustrasi Kintamani" }
          : type === "related"
            ? { type, storyId: stories[0]!.id }
            : type === "link"
              ? { type, label: "Tautan rujukan", url: "https://example.org" }
              : { type, text: "" };
    setBlocks([...blocks, block]);
  };
  const updateBlock = (index: number, block: Block) =>
    setBlocks(
      blocks.map((item, position) => (position === index ? block : item)),
    );
  return (
    <main id="main" className="workspace-main studio">
      <div className="workspace-heading">
        <div>
          <span className="kicker">EDITOR BERITA · DEMO</span>
          <h1>Editor berita</h1>
          <p>Isi berita, simpan sebagai draf, lalu minta Admin memeriksanya.</p>
        </div>
        <a className="secondary-button" href="/artikel/demo-studio">
          Lihat status di portal
        </a>
      </div>
      <div className="studio-status">
        <div>
          <span>VERSI</span>
          <strong>v{article.version}</strong>
        </div>
        <div>
          <span>STATUS BERITA</span>
          <Badge tone={article.workflow === "APPROVED" ? "green" : "warn"}>
            {workflowLabels[article.workflow]}
          </Badge>
        </div>
        <div>
          <span>TAMPILAN DI DEMO</span>
          <Badge
            tone={article.publication === "PUBLISHED" ? "green" : "neutral"}
          >
            {publicationLabels[article.publication]}
          </Badge>
        </div>
        <div>
          <span>TERAKHIR DISIMPAN</span>
          <strong>{article.lastSavedAt}</strong>
        </div>
      </div>
      <div className="studio-grid">
        <div className="studio-primary">
          <div
            className="studio-tabs"
            role="tablist"
            aria-label="Bagian editor berita"
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab === "edit"}
              onClick={() => setTab("edit")}
            >
              Sunting
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "preview"}
              onClick={() => setTab("preview")}
            >
              Pratinjau
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "history"}
              onClick={() => setTab("history")}
            >
              Riwayat revisi
            </button>
          </div>
          {tab === "edit" ? (
            <div className="work-panel editor-panel">
              <div className="form-grid">
                <label className="full-field">
                  Judul berita
                  <input
                    value={title}
                    onChange={(event) => setTitle(event.target.value)}
                    disabled={!canEdit}
                    maxLength={120}
                    placeholder="Tulis judul berita"
                  />
                </label>
                <label className="full-field">
                  Ringkasan
                  <textarea
                    value={deck}
                    onChange={(event) => setDeck(event.target.value)}
                    disabled={!canEdit}
                    rows={2}
                    placeholder="Jelaskan inti berita dalam satu atau dua kalimat"
                  />
                </label>
                <label>
                  Kategori
                  <select
                    value={category}
                    onChange={(event) => setCategory(event.target.value)}
                    disabled={!canEdit}
                  >
                    {categories
                      .filter((item) => item !== "Semua")
                      .map((item) => (
                        <option key={item}>{item}</option>
                      ))}
                  </select>
                </label>
                <label>
                  Wilayah
                  <select
                    value={region}
                    onChange={(event) => setRegion(event.target.value)}
                    disabled={!canEdit}
                  >
                    {regions.map((item) => (
                      <option key={item}>{item}</option>
                    ))}
                  </select>
                </label>
              </div>
              <details className="editor-extra">
                <summary>Info lain (opsional)</summary>
                <div className="form-grid">
                  <label className="full-field">
                    Kata kunci berita, pisahkan dengan koma
                    <input
                      value={tags}
                      onChange={(event) => setTags(event.target.value)}
                      disabled={!canEdit}
                    />
                  </label>
                  <label className="full-field">
                    Ringkasan di hasil pencarian
                    <textarea
                      value={seo}
                      onChange={(event) => setSeo(event.target.value)}
                      disabled={!canEdit}
                      rows={2}
                    />
                  </label>
                  <label className="full-field">
                    Sumber gambar
                    <input
                      value={credit}
                      onChange={(event) => setCredit(event.target.value)}
                      disabled={!canEdit}
                    />
                  </label>
                </div>
              </details>
              <div className="editor-divider">
                <strong>Isi berita</strong>
                <span>
                  Tulis dengan paragraf. Tambahkan gambar atau kutipan bila
                  perlu.
                </span>
              </div>
              <div className="block-list">
                {blocks.map((block, index) => (
                  <div className="block-editor" key={index}>
                    <div className="block-head">
                      <Badge>{blockLabels[block.type]}</Badge>
                      <button
                        type="button"
                        disabled={!canEdit}
                        onClick={() =>
                          setBlocks(
                            blocks.filter((_, position) => position !== index),
                          )
                        }
                      >
                        Hapus blok
                      </button>
                    </div>
                    {block.type === "list" ? (
                      <textarea
                        aria-label={`Daftar blok ${index + 1}`}
                        value={block.items.join("\n")}
                        onChange={(event) =>
                          updateBlock(index, {
                            ...block,
                            items: event.target.value.split("\n"),
                          })
                        }
                        disabled={!canEdit}
                        rows={3}
                      />
                    ) : block.type === "image" ? (
                      <>
                        <label>
                          Pilih ilustrasi
                          <select
                            value={block.fixture}
                            onChange={(event) =>
                              updateBlock(index, {
                                ...block,
                                fixture: event.target.value as
                                  "kintamani" | "bangli" | "susut",
                              })
                            }
                            disabled={!canEdit}
                          >
                            <option value="kintamani">Kintamani</option>
                            <option value="bangli">Bangli</option>
                            <option value="susut">Susut</option>
                          </select>
                        </label>
                        <label>
                          Keterangan gambar
                          <input
                            value={block.caption}
                            onChange={(event) =>
                              updateBlock(index, {
                                ...block,
                                caption: event.target.value,
                              })
                            }
                            disabled={!canEdit}
                          />
                        </label>
                      </>
                    ) : block.type === "related" ? (
                      <select
                        aria-label={`Artikel terkait blok ${index + 1}`}
                        value={block.storyId}
                        onChange={(event) =>
                          updateBlock(index, {
                            ...block,
                            storyId: event.target.value,
                          })
                        }
                        disabled={!canEdit}
                      >
                        {stories.map((story) => (
                          <option key={story.id} value={story.id}>
                            {story.title}
                          </option>
                        ))}
                      </select>
                    ) : block.type === "link" ? (
                      <>
                        <input
                          aria-label={`Label tautan blok ${index + 1}`}
                          value={block.label}
                          onChange={(event) =>
                            updateBlock(index, {
                              ...block,
                              label: event.target.value,
                            })
                          }
                          disabled={!canEdit}
                        />
                        <input
                          aria-label={`Alamat tautan bagian ${index + 1}`}
                          value={block.url}
                          onChange={(event) =>
                            updateBlock(index, {
                              ...block,
                              url: event.target.value,
                            })
                          }
                          disabled={!canEdit}
                        />
                        {!isSafeUrl(block.url) && (
                          <span className="field-error">
                            Tautan demo hanya boleh menuju https://example.org.
                          </span>
                        )}
                      </>
                    ) : (
                      <textarea
                        aria-label={`Isi ${blockLabels[block.type]} bagian ${index + 1}`}
                        value={block.text}
                        onChange={(event) =>
                          updateBlock(index, {
                            ...block,
                            text: event.target.value,
                          })
                        }
                        disabled={!canEdit}
                        rows={block.type === "paragraph" ? 5 : 2}
                      />
                    )}
                  </div>
                ))}
              </div>
              <details className="editor-extra">
                <summary>Tambah bagian (opsional)</summary>
                <div className="block-toolbar">
                  {(
                    [
                      "paragraph",
                      "heading",
                      "list",
                      "image",
                      "quote",
                      "link",
                      "related",
                    ] as const
                  ).map((type) => (
                    <button
                      key={type}
                      type="button"
                      disabled={!canEdit}
                      onClick={() => addBlock(type)}
                    >
                      {blockLabels[type]}
                    </button>
                  ))}
                </div>
              </details>
              <details className="editor-extra">
                <summary>Pengaturan lain (opsional)</summary>
                <div className="form-grid lower-form">
                  <label>
                    Tingkat risiko
                    <select
                      value={risk}
                      onChange={(event) =>
                        setRisk(event.target.value as DemoArticle["risk"])
                      }
                      disabled={!canEdit}
                    >
                      <option value="standard">Biasa</option>
                      <option value="high">
                        Tinggi · perlu persetujuan Admin lain
                      </option>
                      <option value="breaking">
                        Mendesak · perlu cek fakta awal
                      </option>
                    </select>
                  </label>
                  {risk === "breaking" && (
                    <>
                      <label className="check-field">
                        <input
                          type="checkbox"
                          checked={breakingFactsChecked}
                          onChange={(event) =>
                            setBreakingFactsChecked(event.target.checked)
                          }
                          disabled={!canEdit}
                        />
                        Fakta awal sudah diperiksa
                      </label>
                      <label className="full-field">
                        Rencana pembaruan berita
                        <input
                          value={breakingFollowUp}
                          onChange={(event) =>
                            setBreakingFollowUp(event.target.value)
                          }
                          disabled={!canEdit}
                          placeholder="Kapan berita akan diperbarui"
                        />
                      </label>
                    </>
                  )}
                  <label className="check-field">
                    <input
                      type="checkbox"
                      checked={sponsored}
                      onChange={(event) => setSponsored(event.target.checked)}
                      disabled={!canEdit}
                    />{" "}
                    Konten sponsor · wajib diberi label
                  </label>
                  <label className="full-field">
                    Catatan koreksi
                    <textarea
                      value={correction}
                      onChange={(event) => setCorrection(event.target.value)}
                      disabled={!canEdit}
                      rows={2}
                      placeholder="Isi jika ada koreksi yang perlu ditampilkan"
                    />
                  </label>
                </div>
              </details>
              <div className="editor-actions">
                <button
                  type="button"
                  disabled={
                    !canEdit ||
                    !contentDirty ||
                    conflict ||
                    article.frozen ||
                    article.workflow === "IN_REVIEW"
                  }
                  onClick={save}
                >
                  Simpan draf
                </button>
                <span role="status">
                  {contentDirty || conflict
                    ? autosaveStatus
                    : "Belum ada perubahan untuk disimpan."}
                </span>
                {conflict && (
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={discardConflict}
                  >
                    Buang draf ini
                  </button>
                )}
              </div>
            </div>
          ) : tab === "preview" ? (
            <div className="work-panel preview-panel">
              <Badge tone="warn">PRATINJAU DRAF · DEMO</Badge>
              <h2>{title}</h2>
              <p className="article-deck">{deck}</p>
              <div className="meta-line">
                <span>{category}</span>
                <span>{region}</span>
              </div>
              <div className="article-body">
                {blocks.map((block, index) => (
                  <BlockView key={index} block={block} />
                ))}
              </div>
              <small>{credit}</small>
            </div>
          ) : (
            <div className="work-panel history-panel">
              <h2>Riwayat revisi</h2>
              <p>
                Persetujuan berlaku untuk versi tertentu. Jika berita diubah,
                versi baru dibuat dan persetujuan sebelumnya tidak berlaku.
              </p>
              <label>
                Bandingkan dengan versi
                <select
                  value={compare}
                  onChange={(event) => setCompare(Number(event.target.value))}
                >
                  <option value={0}>Pilih versi lama</option>
                  {article.revisions.map((revision) => (
                    <option key={revision.version} value={revision.version}>
                      Versi {revision.version}
                    </option>
                  ))}
                </select>
              </label>
              {compare ? (
                <div className="revision-compare">
                  <div>
                    <span>VERSI {compare}</span>
                    <strong>
                      {
                        article.revisions.find(
                          (revision) => revision.version === compare,
                        )?.title
                      }
                    </strong>
                    <p>
                      {
                        article.revisions.find(
                          (revision) => revision.version === compare,
                        )?.deck
                      }
                    </p>
                  </div>
                  <div>
                    <span>VERSI {article.version}</span>
                    <strong>{article.title}</strong>
                    <p>{article.deck}</p>
                  </div>
                </div>
              ) : (
                <div className="empty-state">
                  <strong>Pilih versi yang ingin dibandingkan.</strong>
                  <p>
                    Simpan perubahan untuk membuat versi baru. Setelah itu,
                    pilih versi lama untuk melihat perbedaannya.
                  </p>
                </div>
              )}
            </div>
          )}
        </div>
        <aside className="studio-aside">
          <div className="work-panel">
            <div className="panel-heading">
              <div>
                <h2>Alur berita</h2>
                <p>
                  {workflowLabels[article.workflow]} ·{" "}
                  {publicationLabels[article.publication]}
                </p>
              </div>
            </div>
            <details className="editor-extra">
              <summary>Checklist sebelum dikirim</summary>
              <ol className="checklist">
                <li>Judul dan ringkasan mudah dipahami</li>
                <li>Sumber berita dan gambar dicantumkan</li>
                <li>Tautan aman, tanpa konten sematan</li>
                <li>Penulis dan pemeriksa adalah orang yang berbeda</li>
                {risk === "high" && <li>Dua Admin berbeda memeriksa berita</li>}
                {risk === "breaking" && (
                  <li>Fakta awal dan rencana pembaruan sudah dicatat</li>
                )}
                {sponsored && (
                  <li>Permintaan sponsor dan label sudah tersedia</li>
                )}
              </ol>
            </details>
            <details className="editor-extra">
              <summary>Riwayat persetujuan</summary>
              <div className="review-meta">
                <span>Penulis</span>
                <strong>{actorName(article.contributorId)}</strong>
                <span>Persetujuan pertama</span>
                <strong>
                  {article.firstApproval
                    ? actorName(article.firstApproval.actorId) +
                      ` · v${article.firstApproval.version}`
                    : "Belum ada"}
                </strong>
                <span>Persetujuan kedua</span>
                <strong>
                  {article.secondApproval
                    ? actorName(article.secondApproval.actorId) +
                      ` · v${article.secondApproval.version}`
                    : "Belum diperlukan"}
                </strong>
              </div>
            </details>
            {canSubmit && (
              <div className="review-actions">
                <button
                  type="button"
                  disabled={
                    contentDirty ||
                    conflict ||
                    !title.trim() ||
                    !deck.trim() ||
                    blocks.length === 0
                  }
                  onClick={() => onAction("submit")}
                >
                  Kirim untuk diperiksa
                </button>
                {contentDirty && (
                  <span className="field-help">
                    Simpan perubahan sebelum mengirim.
                  </span>
                )}
              </div>
            )}
            {role === "Staff" &&
              isAuthor &&
              article.workflow === "IN_REVIEW" && (
                <p className="field-help">Admin sedang memeriksa berita ini.</p>
              )}
            {role === "Admin" &&
              isAuthor &&
              article.workflow === "IN_REVIEW" && (
                <p className="field-help">
                  Berita yang Anda buat harus disetujui Admin lain.
                </p>
              )}
            {canReview && article.workflow === "IN_REVIEW" && (
              <>
                <label>
                  Catatan perbaikan
                  <textarea
                    value={feedback}
                    onChange={(event) => setFeedback(event.target.value)}
                    rows={2}
                    placeholder="Bagian yang perlu diperbaiki"
                  />
                </label>
                <div className="review-actions">
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={!canRequestChanges}
                    onClick={() => onAction("requestChanges", feedback)}
                  >
                    Minta perbaikan
                  </button>
                  {canApproveFirst && (
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => onAction("approve")}
                    >
                      {risk === "high"
                        ? "Setujui sebagai Admin pertama"
                        : "Setujui berita"}
                    </button>
                  )}
                  {canApproveSecond && (
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => onAction("approveSecond")}
                    >
                      Setujui sebagai Admin kedua
                    </button>
                  )}
                </div>
                {risk === "high" &&
                  article.firstApproval?.actorId === actorId && (
                    <p className="field-help">
                      Minta Admin lain memberi persetujuan kedua.
                    </p>
                  )}
              </>
            )}
            {role === "Admin" && article.workflow === "APPROVED" && (
              <div className="review-actions">
                <button
                  type="button"
                  disabled={!canPublish}
                  onClick={() => onAction("publish")}
                >
                  Tampilkan di demo
                </button>
                {contentDirty && (
                  <span className="field-help">
                    Simpan atau buang perubahan sebelum menampilkan berita.
                  </span>
                )}
              </div>
            )}
            {role === "Staff" && sponsored && !article.commercialBrief && (
              <button
                type="button"
                className="secondary-button"
                disabled={article.frozen}
                onClick={() => onAction("commercialBrief")}
              >
                Catat permintaan sponsor
              </button>
            )}
            {article.frozen && (
              <p className="field-help">Alur berita sedang dijeda.</p>
            )}
          </div>
          {role === "Admin" && (
            <details className="work-panel editor-extra safety-panel">
              <summary>Tindakan lainnya</summary>
              <div className="review-actions">
                {!article.frozen && (
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => onAction("freeze")}
                  >
                    Jeda alur redaksi
                  </button>
                )}
                {article.frozen &&
                  actorId !== article.contributorId &&
                  actorId !== article.freezeActorId && (
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => onAction("unfreeze")}
                    >
                      Lanjutkan alur redaksi
                    </button>
                  )}
                {article.publication === "PUBLISHED" && !article.frozen && (
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => onAction("withdraw")}
                  >
                    Tarik dari tampilan demo
                  </button>
                )}
              </div>
            </details>
          )}
        </aside>
      </div>
    </main>
  );
}

export function DemoApp({ route, query }: Props) {
  const [article, setArticle] = useState<DemoArticle>(initialArticle);
  const [actorId, setActorId] = useState<ActorId>("maya");
  const [role, setRole] = useState<Role>("Staff");
  const [ready, setReady] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => {
    try {
      const stored = window.sessionStorage.getItem("ibb-demo-v1");
      if (stored) {
        const data = JSON.parse(stored) as {
          article: DemoArticle;
          actorId: ActorId;
          role: Role;
        };
        if (data.article?.version && canUseRole(data.actorId, data.role)) {
          setArticle(data.article);
          setActorId(data.actorId);
          setRole(data.role);
        }
      }
    } catch {
      window.sessionStorage.removeItem("ibb-demo-v1");
    }
    setReady(true);
  }, []);
  useEffect(() => {
    if (ready)
      window.sessionStorage.setItem(
        "ibb-demo-v1",
        JSON.stringify({ article, actorId, role }),
      );
  }, [article, actorId, role, ready]);
  const actor = useMemo(
    () => actors.find((item) => item.id === actorId) ?? actors[0],
    [actorId],
  );
  const onActor = (id: ActorId) => {
    const next = actors.find((item) => item.id === id);
    if (!next) return;
    setActorId(id);
    setRole(next.grants[0] as Role);
    setMessage(
      `Pengguna contoh sekarang ${next.name}. Ini hanya simulasi, bukan login nyata.`,
    );
  };
  const onRole = (nextRole: Role) => {
    if (!canUseRole(actorId, nextRole)) return;
    setRole(nextRole);
    setMessage(
      `Peran yang dipakai: ${roleLabels[nextRole]}. Pengguna contoh tetap ${actor.name}.`,
    );
  };
  const onReset = () => {
    window.sessionStorage.removeItem("ibb-demo-v1");
    window.sessionStorage.removeItem("ibb-studio-pending-v1");
    setArticle(initialArticle);
    setActorId("maya");
    setRole("Staff");
    setMessage("Demo kembali ke kondisi awal.");
  };
  const onAction = (action: WorkflowAction, feedback?: string) => {
    const result = applyWorkflow(article, actorId, role, action, feedback);
    if (result.ok) setArticle(result.article);
    setMessage(result.message);
  };
  const onSave = (
    patch: Parameters<typeof saveDraft>[3],
    expectedVersion: number,
  ) => {
    const result = saveDraft(article, actorId, role, patch, expectedVersion);
    if (result.ok) setArticle(result.article);
    setMessage(result.message);
  };
  const isCms = route === "cms" || route.startsWith("cms/");
  const cmsAllowed = workspaceLinks.some(
    (link) =>
      link.href.slice(1) === route &&
      (link.roles as readonly string[]).includes(role),
  );
  let body: React.ReactNode;
  if (isCms) {
    const content = !cmsAllowed ? (
      <main id="main" className="workspace-main">
        <div className="empty-state">
          <strong>
            Halaman ini belum tersedia untuk peran {roleLabels[role]}.
          </strong>
          <p>Pilih peran contoh lain yang memiliki akses ke halaman ini.</p>
          <a href="/cms">Kembali ke ringkasan</a>
        </div>
      </main>
    ) : route === "cms" ? (
      <Dashboard article={article} role={role} />
    ) : route === "cms/artikel" ? (
      <ArticleList article={article} role={role} />
    ) : route === "cms/studio" ? (
      <Studio
        key={`${actorId}-${article.version}`}
        article={article}
        role={role}
        actorId={actorId}
        onSave={onSave}
        onAction={onAction}
      />
    ) : route === "cms/brief" ? (
      <CommercialBrief article={article} onAction={onAction} />
    ) : (
      <WorkspaceSection route={route} role={role} />
    );
    body = (
      <WorkspaceShell
        route={route}
        actorId={actorId}
        role={role}
        onActor={onActor}
        onRole={onRole}
        onReset={onReset}
      >
        {content}
      </WorkspaceShell>
    );
  } else {
    const story = route.startsWith("artikel/")
      ? stories.find((item) => item.id === route.slice("artikel/".length))
      : undefined;
    let content: React.ReactNode;
    if (!route) content = <PortalHome article={article} />;
    else if (route === "artikel/demo-studio")
      content =
        article.publication === "PUBLISHED" ? (
          <ArticlePage demo={article} />
        ) : (
          <main id="main" className="shell not-found">
            <span className="kicker">PRATINJAU DRAF</span>
            <h1>Draf ini belum ditampilkan di demo.</h1>
            <p>
              Buka Editor berita untuk memeriksa versi saat ini. Draf ini belum
              tampil di portal demo.
            </p>
            <a href="/cms/studio">Buka Editor berita</a>
          </main>
        );
    else if (story) content = <ArticlePage story={story} />;
    else if (route === "cari") content = <SearchPage query={query} />;
    else if (route === "indeks")
      content = (
        <ListingPage
          heading="Indeks berita"
          eyebrow="SEMUA CERITA"
          items={stories}
        />
      );
    else if (route === "jelajah")
      content = (
        <ListingPage
          heading="Jelajah Bangli"
          eyebrow="WILAYAH"
          items={stories}
          note="Kumpulan berita per wilayah. Profil wilayah lengkap adalah fitur tahap berikutnya."
        />
      );
    else if (route.startsWith("jenis-artikel/")) {
      const type = articleTypes.find(
        (item) => item.slug === route.slice("jenis-artikel/".length),
      );
      content = type ? (
        <ListingPage
          heading={type.label}
          eyebrow="JENIS ARTIKEL · DEMO"
          items={storiesForArticleType(type.label)}
          note="Jenis artikel ini adalah klasifikasi ilustratif untuk fixture demo, bukan taksonomi editorial final."
        />
      ) : (
        <NotFound />
      );
    } else if (route.startsWith("kategori/")) {
      const category = decodeURIComponent(route.slice(9));
      content = (
        <ListingPage
          heading={category}
          eyebrow="KATEGORI"
          items={storiesForDirectoryCategory(category)}
          note="Direktori menggabungkan kategori contoh dengan topik lokal dari fixture Bangli. Kategori tanpa cerita simulasi akan menampilkan status kosong."
        />
      );
    } else if (route.startsWith("wilayah/")) {
      const region = decodeURIComponent(route.slice(8));
      content = (
        <ListingPage
          heading={region}
          eyebrow="WILAYAH BANGLI"
          items={stories.filter((item) => item.region === region)}
        />
      );
    } else if (route.startsWith("penulis/")) {
      const author = decodeURIComponent(route.slice(8));
      content = (
        <ListingPage
          heading={author}
          eyebrow="PENULIS FIKSI"
          items={stories.filter((item) => item.author === author)}
          note="Profil dan nama penulis ini hanya untuk demonstrasi."
        />
      );
    } else if (route === "tentang")
      content = (
        <main id="main" className="shell static-page">
          <span className="kicker">INFORMASI DEMO</span>
          <h1>Tentang halaman ini</h1>
          <p>
            Info Bangli Bali di sini adalah prototipe lokal untuk menilai
            pengalaman pembaca dan redaksi. Semua nama, berita, tanggal, dan
            materi visual dalam konten adalah simulasi.
          </p>
          <h2>Kontak dan kebijakan</h2>
          <p>
            Identitas perusahaan, alamat, kontak resmi, kebijakan privasi, dan
            jalur pengaduan masih menunggu verifikasi pemilik proyek. Halaman
            ini tidak menerima pesan atau data pribadi.
          </p>
          <Link href="/">Kembali ke beranda</Link>
        </main>
      );
    else if (route === "galeri") content = <GalleryPage />;
    else content = <NotFound />;
    body = (
      <>
        <a className="skip-link" href="#main">
          Lewati ke konten
        </a>
        <PortalHeader route={route} />
        {content}
        <PortalFooter />
      </>
    );
  }
  return (
    <>
      {body}
      {message && (
        <div className="toast" role="status">
          <span>{message}</span>
          <button
            type="button"
            onClick={() => setMessage("")}
            aria-label="Tutup pemberitahuan"
          >
            Tutup
          </button>
        </div>
      )}
    </>
  );
}
