import type { Metadata } from "next";
import "./styles.css";

export const metadata: Metadata = {
  title: "Info Bangli Bali · Demo",
  description:
    "Prototipe lokal dengan data simulasi untuk tinjauan pemangku kepentingan.",
  icons: { icon: "/logo-demo.png" },
  robots: { index: false, follow: false },
};

export default function Layout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="id">
      <body>{children}</body>
    </html>
  );
}
