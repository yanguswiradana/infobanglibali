"use client";

import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { usePathname } from "next/navigation";
import { authMessage, CmsRequestError, postCms } from "@/lib/client-auth";
import {
  nextTrapIndex,
  resolveFocusTarget,
  restoreFocus,
  trapsFocus,
} from "@/lib/focus";

type Item = { id: string; label: string; available: boolean };
const home = { id: "", label: "Beranda", available: true };

export function WorkspaceControls({
  name,
  role,
  items,
  grants,
  children,
}: {
  name: string;
  role: string;
  items: Item[];
  grants: { id: string; role: string; scope: string }[];
  children: ReactNode;
}) {
  const pathname = usePathname();
  const drawer = useRef<HTMLDialogElement>(null);
  const palette = useRef<HTMLDialogElement>(null);
  const switcher = useRef<HTMLDialogElement>(null);
  const paletteTrigger = useRef<HTMLButtonElement>(null);
  const paletteSearch = useRef<HTMLInputElement>(null);
  const paletteOrigin = useRef<HTMLElement | null>(null);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [message, setMessage] = useState("");
  const [stepUp, setStepUp] = useState(false);
  const [grantId, setGrantId] = useState("");
  const [busy, setBusy] = useState(false);
  const destinations = [home, ...items];
  const results = destinations.filter((item) =>
    item.label.toLowerCase().includes(query.trim().toLowerCase()),
  );

  function openPalette() {
    const active = document.activeElement;
    paletteOrigin.current =
      active instanceof HTMLElement &&
      active !== document.body &&
      active !== document.documentElement
        ? active
        : null;
    palette.current?.showModal();
    paletteSearch.current?.focus({ preventScroll: true });
  }

  function trapPaletteTab(event: React.KeyboardEvent<HTMLDialogElement>) {
    if (event.key !== "Tab" || !palette.current) return;
    const items = [
      ...palette.current.querySelectorAll(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ].filter(
      (element) =>
        element instanceof HTMLElement && element.getClientRects().length > 0,
    ) as HTMLElement[];
    if (items.length === 0) return;
    const activeIndex = items.indexOf(document.activeElement as HTMLElement);
    if (!trapsFocus(items.length, activeIndex, event.shiftKey)) return;
    event.preventDefault();
    const next = nextTrapIndex(items.length, activeIndex, event.shiftKey);
    if (next !== null) items[next]?.focus({ preventScroll: true });
  }

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (
        (event.ctrlKey || event.metaKey) &&
        event.key.toLowerCase() === "k" &&
        !document.querySelector("dialog[open]")
      ) {
        event.preventDefault();
        openPalette();
      }
    }
    function revalidate(event: PageTransitionEvent) {
      if (event.persisted) location.reload();
    }
    function focus() {
      if (document.visibilityState === "visible") {
        fetch("/api/v1/me", { cache: "no-store" })
          .then(async (response) => {
            if (
              !response.ok ||
              (await response.json()).data.activeGrant.role !== role
            )
              location.reload();
          })
          .catch(() => location.reload());
      }
    }
    function sessionChanged(event: StorageEvent) {
      if (event.key === "ibb-workspace-change") location.reload();
    }
    window.addEventListener("storage", sessionChanged);
    window.addEventListener("keydown", shortcut);
    window.addEventListener("pageshow", revalidate);
    document.addEventListener("visibilitychange", focus);
    return () => {
      window.removeEventListener("storage", sessionChanged);
      window.removeEventListener("keydown", shortcut);
      window.removeEventListener("pageshow", revalidate);
      document.removeEventListener("visibilitychange", focus);
    };
  }, [role]);

  function navigate(url: string) {
    try {
      localStorage.setItem("ibb-workspace-change", String(Date.now()));
    } catch {
      /* Storage is optional. */
    }
    location.replace(url);
  }

  async function switchRole(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    setBusy(true);
    setMessage("");
    try {
      if (stepUp)
        await postCms(
          "/api/v1/session/step-up",
          values.get("backup")
            ? { backupCode: values.get("code") }
            : { code: values.get("code") },
        );
      await postCms("/api/v1/session/active-role", { grantId });
      navigate("/");
    } catch (error) {
      if (error instanceof CmsRequestError && error.code === "STEP_UP_REQUIRED")
        setStepUp(true);
      setMessage(
        authMessage(
          error,
          "Peralihan gagal. Periksa kode atau muat ulang halaman.",
        ),
      );
    } finally {
      setBusy(false);
    }
  }

  const navigation = (
    <nav aria-label="Ruang kerja">
      {destinations.map((item) => (
        <a
          key={item.id}
          href={"/" + item.id}
          aria-current={pathname === "/" + item.id ? "page" : undefined}
        >
          {item.label}
          {!item.available && <small>Belum tersedia</small>}
        </a>
      ))}
    </nav>
  );
  const brand = (
    <a className="brand" href="/">
      <img
        src="/logo-demo.png"
        width={112}
        height={112}
        alt="Info Bangli Bali"
      />
      <strong>Ruang redaksi</strong>
    </a>
  );

  return (
    <div className="workspace">
      <aside className="sidebar">
        {brand}
        {navigation}
      </aside>
      <div className="content">
        <header className="topbar">
          <button
            className="mobile"
            onClick={() => drawer.current?.showModal()}
          >
            Menu
          </button>
          <button ref={paletteTrigger} onClick={openPalette}>
            Cari menu <kbd>Ctrl+K</kbd>
          </button>
          <details>
            <summary>
              {name} · {role}
            </summary>
            {grants.length > 0 && (
              <button
                onClick={() => {
                  setMessage("");
                  setStepUp(false);
                  setGrantId("");
                  switcher.current?.showModal();
                }}
              >
                Ganti peran
              </button>
            )}
            <button
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await postCms("/api/auth/sign-out", {});
                  navigate("/masuk");
                } catch (error) {
                  setMessage(
                    authMessage(error, "Tidak dapat keluar. Coba lagi."),
                  );
                } finally {
                  setBusy(false);
                }
              }}
            >
              Keluar
            </button>
          </details>
        </header>
        {message && !switcher.current?.open && <p role="alert">{message}</p>}
        <main id="utama" tabIndex={-1}>
          {children}
        </main>
      </div>
      <dialog
        className="drawer"
        ref={drawer}
        aria-label="Menu ruang kerja"
        onClick={(event) => {
          if (event.target === event.currentTarget) event.currentTarget.close();
        }}
      >
        <div>
          <button onClick={() => drawer.current?.close()}>Tutup menu</button>
          {brand}
          {navigation}
        </div>
      </dialog>
      <dialog
        ref={palette}
        aria-labelledby="palette-title"
        onKeyDown={trapPaletteTab}
        onClose={() => {
          setQuery("");
          setSelected(0);
          const target = resolveFocusTarget(
            paletteOrigin.current,
            paletteTrigger.current,
          );
          paletteOrigin.current = null;
          restoreFocus(target);
        }}
      >
        <h2 id="palette-title">Cari menu</h2>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (results[selected]) location.assign("/" + results[selected].id);
          }}
        >
          <label>
            Cari tujuan
            <input
              ref={paletteSearch}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setSelected(0);
              }}
              onKeyDown={(event) => {
                if (
                  !results.length ||
                  !["ArrowDown", "ArrowUp"].includes(event.key)
                )
                  return;
                event.preventDefault();
                setSelected(
                  (selected +
                    (event.key === "ArrowDown" ? 1 : results.length - 1)) %
                    results.length,
                );
              }}
            />
          </label>
          {results.length ? (
            <ul aria-label="Hasil pencarian">
              {results.map((item, i) => (
                <li key={item.id}>
                  <a
                    className={selected === i ? "selected" : undefined}
                    href={"/" + item.id}
                  >
                    {item.label}
                    {!item.available && " · Belum tersedia"}
                  </a>
                </li>
              ))}
            </ul>
          ) : (
            <p role="status">Tidak ada menu yang cocok.</p>
          )}
        </form>
        <button onClick={() => palette.current?.close()}>
          Tutup pencarian
        </button>
      </dialog>
      {grants.length > 0 && (
        <dialog
          ref={switcher}
          aria-labelledby="switch-title"
          onClose={() => {
            setStepUp(false);
            setMessage("");
          }}
        >
          <h2 id="switch-title">Ganti peran aktif</h2>
          <form method="post" onSubmit={switchRole}>
            <label>
              Peran tujuan
              <select
                required
                value={grantId}
                onChange={(event) => setGrantId(event.target.value)}
              >
                <option value="">Pilih peran</option>
                {grants.map((grant) => (
                  <option key={grant.id} value={grant.id}>
                    {grant.role} · {grant.scope}
                  </option>
                ))}
              </select>
            </label>
            {stepUp && (
              <>
                <label>
                  Kode autentikasi atau cadangan
                  <input name="code" required autoComplete="one-time-code" />
                </label>
                <label className="row">
                  <input name="backup" type="checkbox" /> Gunakan kode cadangan
                </label>
              </>
            )}
            {message && <p role="alert">{message}</p>}
            <div className="row">
              <button disabled={busy}>Ganti peran</button>
              <button type="button" onClick={() => switcher.current?.close()}>
                Batal
              </button>
            </div>
          </form>
        </dialog>
      )}
    </div>
  );
}
