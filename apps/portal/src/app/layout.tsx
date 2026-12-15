import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";
import { PortalShell } from "@/components/PortalShell";

export const metadata: Metadata = {
  title: {
    default: "Info Bangli Bali — Berita & Informasi Daerah Bangli",
    template: "%s | Info Bangli Bali",
  },
  description:
    "Portal berita dan informasi resmi Kabupaten Bangli: Bangli, Kintamani, Susut, dan Tembuku.",
  icons: {
    icon: "/favicon.ico",
    apple: "/logo-demo.png",
  },
};

export default function RootLayout({
  children,
}: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="id">
      <body>
        <PortalShell>{children}</PortalShell>
      </body>
    </html>
  );
}
