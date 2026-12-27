import { Alfa_Slab_One, Barlow, Caveat_Brush } from 'next/font/google';
import './globals.css';
import { SiteHeader } from './_client/SiteHeader';

const display = Alfa_Slab_One({
  weight: '400',
  subsets: ['latin'],
  variable: '--font-display',
  display: 'swap',
  fallback: ['Rockwell', 'Georgia', 'serif'],
});

const hand = Caveat_Brush({
  weight: '400',
  subsets: ['latin'],
  variable: '--font-hand',
  display: 'swap',
  fallback: ['Comic Sans MS', 'cursive'],
});

const body = Barlow({
  weight: ['400', '500', '600', '700'],
  subsets: ['latin'],
  variable: '--font-body',
  display: 'swap',
  fallback: ['Segoe UI', 'system-ui', 'Arial', 'sans-serif'],
});

export const metadata = { title: 'Twiggy Genie' };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${display.variable} ${hand.variable} ${body.variable}`}>
      <body>
        <SiteHeader />
        {children}
      </body>
    </html>
  );
}