import type { Metadata } from "next";
import { cookies } from "next/headers";
import { IBM_Plex_Sans, Inter, JetBrains_Mono } from "next/font/google";
import { NextIntlClientProvider } from "next-intl";
import { getLocale } from "next-intl/server";
import { appearanceFromCookies, THEME_COOKIE, UI_COOKIE } from "@/components/shell/appearance";
import "./globals.css";

const plex = IBM_Plex_Sans({
  subsets: ["latin", "cyrillic"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-plex",
  display: "swap",
});
// Inter only for "Стар вид" (the look before the redesign), offered while the new one is tried out.
const inter = Inter({
  subsets: ["latin", "cyrillic"],
  variable: "--font-inter",
  display: "swap",
  preload: false,
});
const mono = JetBrains_Mono({
  subsets: ["latin", "cyrillic"],
  variable: "--font-jetbrains",
  display: "swap",
});

// React renders only the saved choice (data-theme-pref); this fixed script (no user data) sets data-theme, which
// the CSS reads, before first paint, and follows the operating system live when the choice is "system".
const THEME_SCRIPT =
  "(function(){var d=document.documentElement,p=d.dataset.themePref,m=window.matchMedia('(prefers-color-scheme: dark)');" +
  "function a(){d.dataset.theme=p==='system'?(m.matches?'dark':'light'):p==='dark'?'dark':'light'}a();" +
  "m.addEventListener('change',function(){p=d.dataset.themePref;if(p==='system')a()})})()";

export const metadata: Metadata = { title: "Fulfillment CRM" };

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const locale = await getLocale();
  const jar = await cookies();
  const look = appearanceFromCookies(jar.get(THEME_COOKIE)?.value, jar.get(UI_COOKIE)?.value);
  return (
    <html
      // data-theme is set by the script below, not by React (see THEME_SCRIPT).
      suppressHydrationWarning
      lang={locale}
      data-theme-pref={look.theme}
      data-ui={look.ui}
      className={`${plex.variable} ${inter.variable} ${mono.variable}`}
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body>
        <NextIntlClientProvider>{children}</NextIntlClientProvider>
      </body>
    </html>
  );
}
