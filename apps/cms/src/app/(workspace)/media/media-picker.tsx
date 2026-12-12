/**
 * MediaPicker — pemilih media studio untuk MED-05, Jalur C.
 *
 * Komponen props-only: TIDAK mengimpor layanan, basis data, validasi,
 * atau fetch apa pun. Lane F memasangnya di editor studio dan
 * menyuplainya dari data layanan nyata (hanya aset `ready`).
 * Tidak ada data contoh di berkas ini.
 */
import styles from "./media.module.css";

export interface MediaPickerItem {
  id: string;
  caption: string | null;
  credit: string | null;
  license: string | null;
  altText: string | null;
  width: number | null;
  height: number | null;
  /** Atribusi aman-disalin yang sudah dirakit pemanggil. */
  attribution: string;
  /** Alasan bila butir ini tidak dapat dipilih (selalu teks, bukan warna saja). */
  disabledReason?: string | null;
}

export interface MediaPickerProps {
  items: readonly MediaPickerItem[];
  selectedIds: readonly string[];
  onToggle: (id: string) => void;
  query: string;
  onQueryChange: (query: string) => void;
  loading: boolean;
  /** Alasan eksplisit bila backend belum tersedia (jalur A/B belum aktif). */
  unavailableReason?: string | null;
  deniedReason?: string | null;
  maxSelections?: number;
  emptyHint?: string;
}

export function MediaPicker({
  items,
  selectedIds,
  onToggle,
  query,
  onQueryChange,
  loading,
  unavailableReason,
  deniedReason,
  maxSelections,
  emptyHint,
}: MediaPickerProps) {
  const selected = new Set(selectedIds);
  const limitReached =
    typeof maxSelections === "number" && selectedIds.length >= maxSelections;

  if (deniedReason) {
    return (
      <section className={styles.picker} aria-label="Pilih media">
        <h3 className={styles.pickerTitle}>Pilih media</h3>
        <p role="alert">{deniedReason}</p>
      </section>
    );
  }

  if (unavailableReason) {
    return (
      <section className={styles.picker} aria-label="Pilih media">
        <h3 className={styles.pickerTitle}>Pilih media</h3>
        <p role="status">{unavailableReason}</p>
      </section>
    );
  }

  return (
    <section className={styles.picker} aria-label="Pilih media">
      <h3 className={styles.pickerTitle}>Pilih media</h3>
      <label className={styles.pickerSearch}>
        Cari media siap pakai
        <input
          type="search"
          value={query}
          maxLength={120}
          onChange={(event) => onQueryChange(event.target.value)}
          placeholder="Ketik judul atau kredit"
          aria-label="Cari media siap pakai"
        />
      </label>
      {typeof maxSelections === "number" && (
        <p className={styles.pickerCount} role="status">
          Dipilih {selectedIds.length} dari {maxSelections} maksimal
        </p>
      )}
      {loading ? (
        <p role="status">Memuat media siap pakai…</p>
      ) : items.length === 0 ? (
        <p role="status">
          {emptyHint ?? "Belum ada media siap pakai yang cocok."}
        </p>
      ) : (
        <ul className={styles.pickerList}>
          {items.map((item) => {
            const checked = selected.has(item.id);
            const blocked = Boolean(item.disabledReason);
            const disableForLimit =
              limitReached && !checked ? true : false;
            const disabled = blocked || disableForLimit;
            return (
              <li key={item.id} className={styles.pickerItem}>
                <label>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={disabled}
                    onChange={() => onToggle(item.id)}
                    aria-describedby={`atribusi-${item.id}`}
                  />
                  <span className={styles.pickerName}>
                    {item.caption?.trim() || "(Tanpa judul)"}
                  </span>
                </label>
                <small id={`atribusi-${item.id}`}>{item.attribution}</small>
                {blocked && (
                  <small className={styles.inlineReason}>
                    {item.disabledReason}
                  </small>
                )}
                {disableForLimit && !blocked && (
                  <small className={styles.inlineReason}>
                    Batas pilihan tercapai.
                  </small>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
