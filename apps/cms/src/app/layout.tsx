import "./workspace.css";
import type { Metadata } from "next";
import type { ReactNode } from "react";

export const metadata: Metadata = {
  title: "Info Bangli Bali — Ruang redaksi",
  description: "Ruang kerja redaksi Info Bangli Bali.",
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
      <body>{children}</body>
    </html>
  );
}
