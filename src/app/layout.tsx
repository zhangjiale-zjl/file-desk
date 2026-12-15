import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "文件收发站",
  description: "上传日志和压缩包，在另一台电脑下载完整文件。",
  icons: {
    icon: "/favicon.svg",
    shortcut: "/favicon.svg",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN">
      <body className="antialiased">{children}</body>
    </html>
  );
}
