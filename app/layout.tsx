import type { Metadata, Viewport } from "next";
import { ABORT_SIGNAL_POLYFILL } from "@/lib/abort-signal-polyfill";
import { UiLanguageProvider } from "@/hooks/useUiLanguage";
import { readUiLocales } from "@/lib/ui-locales";
import { AppDialogs } from "@/components/AppDialogs";
import { headers } from "next/headers";
import { Noto_Sans_Mono } from "next/font/google";
import { getInstanceBranding } from "@/lib/instance-branding";
import "./globals.css";
import "./composer-actions.css";
import "./composer.css";
import "./chat-list.css";
import "./bots.css";
import "./conversation.css";
import "./messages.css";
import "./conversation-display.css";
import { AgentationDevTools } from "@/components/AgentationDevTools";
import { ControlHints } from "@/components/ControlHints";
import { AuthExpiryGuard } from "@/components/AuthExpiryGuard";
import { MobileDevToolsGuard } from "@/components/MobileDevToolsGuard";
import { MobileFullscreenPrompt } from "@/components/MobileFullscreenPrompt";

const notoSansMono = Noto_Sans_Mono({
  subsets: ["latin", "cyrillic"],
  variable: "--font-noto-mono",
  display: "swap",
});

export async function generateMetadata(): Promise<Metadata> {
  await headers();
  const branding = getInstanceBranding();
  return {
    title: branding.title,
    description: "TianForge, a browser workspace built on the pi coding agent",
    applicationName: branding.title,
    manifest: "/manifest.webmanifest",
    formatDetection: {
      telephone: false,
    },
    appleWebApp: {
      capable: true,
      title: branding.appleTitle,
      statusBarStyle: "black-translucent",
    },
    icons: {
      apple: `/instance-icon/180.png${branding.iconSuffix}`,
    },
  };
}

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#1a1a1a" },
  ],
};

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const catalog = await readUiLocales();
  return (
    <html lang="en" translate="no" className={`${notoSansMono.variable} notranslate`} suppressHydrationWarning>
      <head>
        <meta name="google" content="notranslate" />
        <script dangerouslySetInnerHTML={{ __html: ABORT_SIGNAL_POLYFILL }} />
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){function report(v){try{v.userAgent=String(navigator.userAgent||"").slice(0,300);var x=new XMLHttpRequest();x.open("POST","/api/client-error",true);x.setRequestHeader("Content-Type","application/json");x.send(JSON.stringify(v));}catch(_){}}window.addEventListener("error",function(e){report({type:"error",message:String(e.message||"Script error").slice(0,500),file:String(e.filename||"").slice(0,300),line:e.lineno||0,column:e.colno||0});});window.addEventListener("unhandledrejection",function(e){var r=e.reason;report({type:"rejection",message:String(r&&r.message?r.message:r||"Unhandled rejection").slice(0,500)});});})();`,
          }}
        />
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){try{var t=localStorage.getItem("pi-theme");if(t==="dark")document.documentElement.classList.add("dark")}catch(e){}})();`,
          }}
        />
      </head>
      <body translate="no" className="notranslate" style={{ height: "100dvh", display: "flex", flexDirection: "column" }}>
        <UiLanguageProvider catalog={catalog}>
          {children}
          <AppDialogs />
        </UiLanguageProvider>
        <ControlHints />
        <AuthExpiryGuard />
        <MobileFullscreenPrompt />
        <MobileDevToolsGuard />
        <AgentationDevTools />
      </body>
    </html>
  );
}
