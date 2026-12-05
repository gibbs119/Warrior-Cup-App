import type { Metadata, Viewport } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'Warrior Cup',
  description: 'Ryder Cup Style Golf Tournament',
  appleWebApp: {
    capable: true,
    statusBarStyle: 'black-translucent',
    title: 'Warrior Cup',
  },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  // NOTE: maximumScale: 1 / userScalable: false were removed (Dec 2026) —
  // they blocked pinch-to-zoom, a WCAG 1.4.4 failure and a real annoyance
  // on a sunny golf course. Keep viewportFit: 'cover' for safe areas.
  viewportFit: 'cover',
  themeColor: '#060E1C',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
