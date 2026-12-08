import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Pádua FloodSim · TEST acadêmico",
  description: "Histórico fictício e Rio Agora com dados sintéticos.",
};

export default function Layout({ children }: { children: React.ReactNode }) {
  return <html lang="pt-BR"><body>{children}</body></html>;
}
