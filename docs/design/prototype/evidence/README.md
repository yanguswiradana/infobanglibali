# FE prototype screenshot index

Screenshots were captured from the local production build on pinned Node 26.14.0 with synthetic fixture state and the persistent DEMO label. Browser viewport sizes are CSS pixels; entries identify element crops where applicable.

| File                                                         | Route                        | Viewport   |
| ------------------------------------------------------------ | ---------------------------- | ---------- |
| [portal-home-desktop-1440.png](portal-home-desktop-1440.png) | `/`                          | 1440 × 900 |
| [portal-home-tablet-768.png](portal-home-tablet-768.png)     | `/`                          | 768 × 1024 |
| [portal-home-mobile-390.png](portal-home-mobile-390.png)     | `/`                          | 390 × 844  |
| [portal-home-mobile-360.png](portal-home-mobile-360.png)     | `/`                          | 360 × 800  |
| [article-desktop.png](article-desktop.png)                   | `/artikel/pagi-di-kintamani` | 1440 × 900 |
| [article-mobile390.png](article-mobile390.png)               | `/artikel/pagi-di-kintamani` | 390 × 844  |
| [cms-dashboard-desktop.png](cms-dashboard-desktop.png)       | `/cms`                       | 1440 × 900 |
| [cms-dashboard-tablet.png](cms-dashboard-tablet.png)         | `/cms`                       | 768 × 1024 |
| [cms-dashboard-mobile390.png](cms-dashboard-mobile390.png)   | `/cms`                       | 390 × 844  |
| [studio-desktop.png](studio-desktop.png)                     | `/cms/studio`                | 1440 × 900 |
| [studio-mobile390.png](studio-mobile390.png)                 | `/cms/studio`                | 390 × 844  |
| [gallery-desktop.png](gallery-desktop.png)                   | `/galeri`                    | 1440 × 900 |

## UI/UX Revision 01 — public navigation and search

Before captures show the existing navbar, dedicated `/cari` page, and mobile menu. The original prototype did not have dropdown menus, so there are no before-state dropdown screenshots. After captures show both new dropdowns, the inline search states, and mobile navigation at 390 px.

| File                                                                                 | State                                             | Viewport         |
| ------------------------------------------------------------------------------------ | ------------------------------------------------- | ---------------- |
| [fe-r01-before-navbar-1440.png](fe-r01-before-navbar-1440.png)                       | Existing portal navbar                            | 1440 × 1000      |
| [fe-r01-before-search-page-1440.png](fe-r01-before-search-page-1440.png)             | Existing dedicated search page with `kebun` query | 1440 × full page |
| [fe-r01-before-mobile-nav-390.png](fe-r01-before-mobile-nav-390.png)                 | Existing mobile menu open                         | 390 × 844        |
| [fe-r01-after-navbar-1440.png](fe-r01-after-navbar-1440.png)                         | Revised primary navigation and inline search      | 1440 × 184       |
| [fe-r01-after-directory-dropdown-1440.png](fe-r01-after-directory-dropdown-1440.png) | Direktori Berita open                             | 1440 × 1000      |
| [fe-r01-after-article-dropdown-1440.png](fe-r01-after-article-dropdown-1440.png)     | Artikel open                                      | 1440 × 1000      |
| [fe-r01-after-search-empty-1440.png](fe-r01-after-search-empty-1440.png)             | Inline search empty state                         | 1440 × 1000      |
| [fe-r01-after-search-results-1440.png](fe-r01-after-search-results-1440.png)         | `kebun` results with local thumbnails             | 1440 × 1000      |
| [fe-r01-after-mobile-nav-390.png](fe-r01-after-mobile-nav-390.png)                   | Revised mobile navigation open                    | 390 × 844        |
| [fe-r01-after-mobile-directory-390.png](fe-r01-after-mobile-directory-390.png)       | Mobile Direktori Berita submenu open              | 390 × 844        |
| [fe-r01-after-mobile-articles-390.png](fe-r01-after-mobile-articles-390.png)         | Mobile Artikel submenu open                       | 390 × 844        |

The FE-00–FE-04 implementation SHA and final PR head are recorded in the draft PR description and handoff. UI/UX Revision 01 browser captures are from the local production build and use synthetic fixtures.

## UI/UX Revision 02 — story headline hover

| File                                                                         | State                                                     | Viewport    |
| ---------------------------------------------------------------------------- | --------------------------------------------------------- | ----------- |
| [fe-r02-story-title-hover-1440.png](fe-r02-story-title-hover-1440.png)       | Story card headline hover with forest-green gradient rule | 1440 × 1000 |
| [fe-r02-home-side-story-hover-500.png](fe-r02-home-side-story-hover-500.png) | Numbered homepage story headline hover in forest green    | 468 × 131   |

## UI/UX Revision 05 — section action-link hover

| File                                                   | State                                 | Viewport  |
| ------------------------------------------------------ | ------------------------------------- | --------- |
| [fe-r05-hover-all-news.png](fe-r05-hover-all-news.png) | “Lihat semua berita” on light surface | 1280 × 70 |
| [fe-r05-hover-index.png](fe-r05-hover-index.png)       | “Buka indeks” on light surface        | 1280 × 71 |
| [fe-r05-hover-explore.png](fe-r05-hover-explore.png)   | “Buka jelajah” on blue region section | 1216 × 71 |

## UI/UX Revision 06 — search results alignment

| File                                                           | State                                     | Viewport  |
| -------------------------------------------------------------- | ----------------------------------------- | --------- |
| [fe-r06-search-panel-768.png](fe-r06-search-panel-768.png)     | Header search with empty prompt           | 768 × 900 |
| [fe-r06-search-results-768.png](fe-r06-search-results-768.png) | Header search with three matching results | 768 × 900 |

## UI/UX Revision 07 — search focus state

| File                                                       | State                                                   | Viewport  |
| ---------------------------------------------------------- | ------------------------------------------------------- | --------- |
| [fe-r07-search-focus-768.png](fe-r07-search-focus-768.png) | Header search focused with integrated Forest Green rule | 768 × 900 |

## UI/UX Revision 08 — simpler newsroom language

| File                                                             | State                                              | Viewport    |
| ---------------------------------------------------------------- | -------------------------------------------------- | ----------- |
| [fe-r08-cms-dashboard-1440.png](fe-r08-cms-dashboard-1440.png)   | Newsroom dashboard with Admin selected             | 1440 × 1000 |
| [fe-r08-editor-naskah-1440.png](fe-r08-editor-naskah-1440.png)   | Editor naskah form, checks, and simulated controls | 1440 × 2062 |
| [fe-r08-cms-mobile-menu-390.png](fe-r08-cms-mobile-menu-390.png) | Newsroom menu open on a phone-sized viewport       | 390 × 844   |

## UI/UX Revision 09 — Owner, Admin, and Staff roles

| File                                                                       | State                                              | Viewport    |
| -------------------------------------------------------------------------- | -------------------------------------------------- | ----------- |
| [fe-r09-staff-dashboard-1440.png](fe-r09-staff-dashboard-1440.png)         | Staff dashboard with writing and submission role   | 1440 × 1000 |
| [fe-r09-admin-editor-naskah-1440.png](fe-r09-admin-editor-naskah-1440.png) | Admin reviewing and approving a Staff draft        | 1440 × 2062 |
| [fe-r09-owner-dashboard-1440.png](fe-r09-owner-dashboard-1440.png)         | Owner dashboard with account and settings guidance | 1440 × 1000 |

## UI/UX Revision 10 — remove the placeholder task page

| File                                                     | State                                                | Viewport   |
| -------------------------------------------------------- | ---------------------------------------------------- | ---------- |
| [fe-r10-cms-berita-1440.png](fe-r10-cms-berita-1440.png) | CMS dashboard without the task page or task shortcut | 1440 × 900 |

## UI/UX Revision 11 — simpler article editor

| File                                                           | State                                               | Viewport    |
| -------------------------------------------------------------- | --------------------------------------------------- | ----------- |
| [fe-r11-studio-simple-1440.png](fe-r11-studio-simple-1440.png) | Article editor with optional fields collapsed       | 1440 × 1642 |
| [fe-r11-studio-simple-390.png](fe-r11-studio-simple-390.png)   | Mobile article editor with the same simplified form | 390 × 2361  |

## UI/UX Revision 15 — mobile right-side navigation drawer

| File                                                                       | State                                                    | Viewport   |
| -------------------------------------------------------------------------- | -------------------------------------------------------- | ---------- |
| [fe-r12-before-mobile-header-390.png](fe-r12-before-mobile-header-390.png) | Mobile header before revision (`Menu` button)            | 390 × 844  |
| [fe-r12-after-mobile-header-390.png](fe-r12-after-mobile-header-390.png)   | Mobile header with 44 × 44 px hamburger icon button      | 390 × 844  |
| [fe-r12-drawer-open-390.png](fe-r12-drawer-open-390.png)                   | Right-side navigation drawer open with branding header   | 390 × 844  |
| [fe-r12-drawer-open-320.png](fe-r12-drawer-open-320.png)                   | Right-side navigation drawer open at compact phone width | 320 × 800  |
| [fe-r12-drawer-directory-390.png](fe-r12-drawer-directory-390.png)         | Expanded Direktori Berita submenu inside drawer          | 390 × 844  |
| [fe-r12-drawer-articles-390.png](fe-r12-drawer-articles-390.png)           | Expanded Artikel submenu inside drawer                   | 390 × 844  |
| [fe-r12-desktop-navbar-1440.png](fe-r12-desktop-navbar-1440.png)           | Desktop navigation preserved untouched after revision    | 1440 × 240 |
