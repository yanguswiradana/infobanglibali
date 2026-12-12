/**
 * TaxonomyPicker — pemilih klasifikasi untuk studio (props-only).
 *
 * Komponen presentasional murni: tidak mengimpor layanan, tidak memanggil
 * fetch, tidak membaca penyimpanan peramban. Semua opsi dan nilai
 * disediakan Lane F saat memasang ke alur Tiptap; validasi memakai
 * `validateClassification` dari logika murni Lane E.
 *
 * Aturan: tepat 1 kategori utama, ≤3 sekunder, wilayah utama bila wajib,
 * ≤10 tagar.
 */
"use client";

import {
  validateClassification,
  type ClassificationValue,
} from "@/lib/taxonomy-tree";

export interface PickerOption {
  id: string;
  label: string;
  disabled?: boolean;
}

export interface TaxonomyPickerProps {
  categories: PickerOption[];
  regions: PickerOption[];
  tags: PickerOption[];
  value: ClassificationValue;
  onChange: (next: ClassificationValue) => void;
  disabled?: boolean;
  disabledReason?: string | null;
  regionRequired?: boolean;
  idPrefix?: string;
}

function toggleInList(list: string[], id: string): string[] {
  return list.includes(id)
    ? list.filter((item) => item !== id)
    : [...list, id];
}

export function TaxonomyPicker({
  categories,
  regions,
  tags,
  value,
  onChange,
  disabled = false,
  disabledReason = null,
  regionRequired = true,
  idPrefix = "taxonomy-picker",
}: TaxonomyPickerProps) {
  const issues = validateClassification(value, { regionRequired });
  const secondaryCount = new Set(value.secondaryCategoryIds).size;
  const tagCount = new Set(value.tagIds).size;
  const secondaryFull = secondaryCount >= 3;
  const tagsFull = tagCount >= 10;

  const describedBy = issues.length > 0 ? `${idPrefix}-issues` : undefined;

  return (
    <section aria-label="Klasifikasi taksonomi">
      {disabled && disabledReason && (
        <p role="note">
          <small>{disabledReason}</small>
        </p>
      )}
      <fieldset disabled={disabled}>
        <legend>Kategori utama (wajib satu)</legend>
        {categories.length === 0 ? (
          <p role="status">Belum ada kategori. Muat data taksonomi dahulu.</p>
        ) : (
          <ul style={{ listStyle: "none", padding: 0 }}>
            {categories.map((option) => (
              <li key={option.id}>
                <label>
                  <input
                    type="radio"
                    name={`${idPrefix}-primary-category`}
                    value={option.id}
                    checked={value.primaryCategoryId === option.id}
                    disabled={option.disabled}
                    onChange={() =>
                      onChange({
                        ...value,
                        primaryCategoryId: option.id,
                        secondaryCategoryIds:
                          value.secondaryCategoryIds.filter(
                            (id) => id !== option.id,
                          ),
                      })
                    }
                  />{" "}
                  {option.label}
                </label>
              </li>
            ))}
          </ul>
        )}
      </fieldset>
      <fieldset disabled={disabled}>
        <legend>Kategori sekunder (maksimal 3)</legend>
        <p role="status">
          <small>
            Terpilih {secondaryCount} dari 3.
          </small>
        </p>
        {categories.length === 0 ? (
          <p role="status">Belum ada kategori.</p>
        ) : (
          <ul style={{ listStyle: "none", padding: 0 }}>
            {categories.map((option) => {
              const isPrimary = option.id === value.primaryCategoryId;
              const checked = value.secondaryCategoryIds.includes(option.id);
              const lock = !checked && (secondaryFull || isPrimary);
              return (
                <li key={option.id}>
                  <label>
                    <input
                      type="checkbox"
                      value={option.id}
                      checked={checked}
                      disabled={option.disabled || lock}
                      onChange={() =>
                        onChange({
                          ...value,
                          secondaryCategoryIds: toggleInList(
                            value.secondaryCategoryIds,
                            option.id,
                          ),
                        })
                      }
                    />{" "}
                    {option.label}
                    {isPrimary && " (utama)"}
                  </label>
                </li>
              );
            })}
          </ul>
        )}
      </fieldset>
      <fieldset disabled={disabled}>
        <legend>
          Wilayah utama{regionRequired ? " (wajib)" : " (opsional)"}
        </legend>
        {regions.length === 0 ? (
          <p role="status">Belum ada wilayah.</p>
        ) : (
          <ul style={{ listStyle: "none", padding: 0 }}>
            <li>
              <label>
                <input
                  type="radio"
                  name={`${idPrefix}-primary-region`}
                  value=""
                  checked={value.primaryRegionId === null}
                  onChange={() =>
                    onChange({ ...value, primaryRegionId: null })
                  }
                />{" "}
                Tanpa wilayah
              </label>
            </li>
            {regions.map((option) => (
              <li key={option.id}>
                <label>
                  <input
                    type="radio"
                    name={`${idPrefix}-primary-region`}
                    value={option.id}
                    checked={value.primaryRegionId === option.id}
                    disabled={option.disabled}
                    onChange={() =>
                      onChange({ ...value, primaryRegionId: option.id })
                    }
                  />{" "}
                  {option.label}
                </label>
              </li>
            ))}
          </ul>
        )}
      </fieldset>
      <fieldset disabled={disabled} aria-describedby={describedBy}>
        <legend>Tagar (maksimal 10, terkendali)</legend>
        <p role="status">
          <small>
            Terpilih {tagCount} dari 10.
          </small>
        </p>
        {tags.length === 0 ? (
          <p role="status">
            Belum ada tagar. Tagar baru hanya lewat usulan terkendali.
          </p>
        ) : (
          <ul style={{ listStyle: "none", padding: 0 }}>
            {tags.map((option) => {
              const checked = value.tagIds.includes(option.id);
              const lock = !checked && tagsFull;
              return (
                <li key={option.id}>
                  <label>
                    <input
                      type="checkbox"
                      value={option.id}
                      checked={checked}
                      disabled={option.disabled || lock}
                      onChange={() =>
                        onChange({
                          ...value,
                          tagIds: toggleInList(value.tagIds, option.id),
                        })
                      }
                    />{" "}
                    {option.label}
                  </label>
                </li>
              );
            })}
          </ul>
        )}
      </fieldset>
      {issues.length > 0 && (
        <ul id={`${idPrefix}-issues`} role="alert">
          {issues.map((issue) => (
            <li key={issue.field}>{issue.message}</li>
          ))}
        </ul>
      )}
    </section>
  );
}
