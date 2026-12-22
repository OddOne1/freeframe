import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import { ToastProvider } from "@/components/shared/toast";
import { ThemeInitializer } from "@/components/shared/theme-initializer";
import { FaviconInitializer } from "@/components/shared/favicon-initializer";
import { ThemeColorsInitializer } from "@/components/shared/theme-colors-initializer";
import { siteIconHref } from "@/lib/site-icon";
import { fetchSiteSettingsServer } from "@/lib/site-settings-server";
import "./globals.css";

// DM Sans (SIL OFL 1.1, see fonts/dm-sans/OFL.txt) is shipped with the app
// instead of fetched from Google Fonts at build time: builds no longer
// depend on fonts.googleapis.com being reachable, and no third-party font
// service is involved.
const dmSans = localFont({
  src: [
    { path: "./fonts/dm-sans/dm-sans-latin-400-normal.woff2", weight: "400", style: "normal" },
    { path: "./fonts/dm-sans/dm-sans-latin-500-normal.woff2", weight: "500", style: "normal" },
    { path: "./fonts/dm-sans/dm-sans-latin-600-normal.woff2", weight: "600", style: "normal" },
    { path: "./fonts/dm-sans/dm-sans-latin-700-normal.woff2", weight: "700", style: "normal" },
  ],
  display: "swap",
  variable: "--font-sans",
  preload: true,
});

export async function generateMetadata(): Promise<Metadata> {
  const base: Metadata = {
    title: "FreeFrame",
    description: "Collaborative media review and approval platform",
  };

  // Always /site-icon.png, never the bundled logo and never the signed
  // storage URL. Most pages are prerendered: at build time there is no API,
  // so a "custom icon or else the default" choice made here shipped the
  // FreeFrame logo in every page, shown to the first visitor after each
  // deploy and again whenever the API was briefly away during a refresh.
  // The signed URL was no better, as a page idle for a day held an expired
  // one. The route decides per request instead; here the settings only add
  // the ?v= that makes browsers pick up a new upload.
  //
  // Do not add favicon.ico, icon.* or apple-icon.* under app/: Next renders
  // its own <link> for those files whatever this returns, and Safari prefers
  // that one because it carries a size.
  const siteSettings = await fetchSiteSettingsServer();
  base.icons = { icon: siteIconHref(siteSettings?.favicon_url) };

  return base;
}

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#0A0A0B",
  // §224 — without this, `env(safe-area-inset-bottom)` is always 0 and the
  // phone tab bar sits under the iPhone home indicator. It also lets the
  // page paint into the notch area, which is why every fixed bar that
  // touches an edge pads itself with the matching inset.
  viewportFit: "cover",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* Inline script to apply theme BEFORE paint -- prevents flash */}
        <script
          dangerouslySetInnerHTML={{
            __html: "(function(){try{var d=JSON.parse(localStorage.getItem('ff-theme')||'{}');var t=d.state&&d.state.theme||'dark';if(t==='system'){t=window.matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light'}document.documentElement.setAttribute('data-theme',t)}catch(e){document.documentElement.setAttribute('data-theme','dark')}})()",
          }}
        />
      </head>
      <body className={dmSans.variable + " font-sans antialiased"}>
        <ThemeInitializer />
        <FaviconInitializer />
        <ThemeColorsInitializer />
        <ToastProvider>{children}</ToastProvider>
      </body>
    </html>
  );
}
