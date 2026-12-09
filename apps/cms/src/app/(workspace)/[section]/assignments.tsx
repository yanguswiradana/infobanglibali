"use client";
import { useState } from "react";

export function Assignments() {
  const [view, setView] = useState("Daftar");
  const [date, setDate] = useState(() => new Date());
  const year = date.getFullYear();
  const month = date.getMonth();
  const days = new Date(year, month + 1, 0).getDate();
  return (
    <section className="panel">
      <div className="row" aria-label="Tampilan penugasan">
        {["Daftar", "Papan", "Kalender"].map((label) => (
          <button
            key={label}
            aria-pressed={view === label}
            onClick={() => setView(label)}
          >
            {label}
          </button>
        ))}
      </div>
      {view === "Kalender" && (
        <>
          <div className="row">
            <button
              onClick={() => setDate(new Date(year, month - 1, 1))}
              aria-label="Bulan sebelumnya"
            >
              ←
            </button>
            <h2 aria-live="polite">
              {date.toLocaleDateString("id-ID", {
                month: "long",
                year: "numeric",
              })}
            </h2>
            <button
              onClick={() => setDate(new Date(year, month + 1, 1))}
              aria-label="Bulan berikutnya"
            >
              →
            </button>
          </div>
          <table className="calendar" aria-label="Kalender penugasan">
            <thead>
              <tr>
                {["Min", "Sen", "Sel", "Rab", "Kam", "Jum", "Sab"].map(
                  (day) => (
                    <th scope="col" key={day}>
                      {day}
                    </th>
                  ),
                )}
              </tr>
            </thead>
            <tbody>
              {Array.from(
                {
                  length: Math.ceil(
                    (days + new Date(year, month, 1).getDay()) / 7,
                  ),
                },
                (_, week) => (
                  <tr key={week}>
                    {Array.from({ length: 7 }, (_, i) => {
                      const day =
                        week * 7 + i + 1 - new Date(year, month, 1).getDay();
                      return (
                        <td key={i}>{day > 0 && day <= days ? day : ""}</td>
                      );
                    })}
                  </tr>
                ),
              )}
            </tbody>
          </table>
        </>
      )}
      {view === "Papan" && (
        <div className="board">
          {["Terbuka", "Dikerjakan", "Selesai"].map((label) => (
            <section key={label}>
              <h2>{label}</h2>
              <p>Belum ada data.</p>
            </section>
          ))}
        </div>
      )}
      <p>Layanan penugasan belum tersedia.</p>
    </section>
  );
}
