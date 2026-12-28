"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import BrandSwitcher from "@/components/BrandSwitcher";
import { BrandLockup } from "@/components/Logo";
import UserMenu from "@/components/UserMenu";
import LanguageSelector from "@/components/LanguageSelector";
import ThemeToggle from "@/components/ThemeToggle";
import { useIsAdmin } from "@/frontend/use-is-admin";
import { useLocale } from "@/frontend/locale-context";
// FRENCH, THE PREMIER TRANSLATION. `NAV` below stays ENGLISH deliberately: it
// is also the command bar's search index, and a French screen that could not be
// searched in English would be a regression wearing a feature's clothes. The
// translation happens here, at render.
import { langFor, t } from "@/shared/i18n";
import {
  Activity,
  Bot,
  Library,
  AtSign,
  BadgePercent,
  Banknote,
  Bell,
  Clapperboard,
  ClipboardCheck,
  Crown,
  Receipt,
  Coins,
  Crosshair,
  Factory,
  FileText,
  Film,
  Flame,
  Gauge,
  Globe,
  Inbox,
  LayoutDashboard,
  LayoutTemplate,
  Layers,
  Mail,
  MapPin,
  MessageCircle,
  Moon,
  PiggyBank,
  Plug,
  Radar,
  RefreshCcw,
  Search,
  Rocket,
  Send,
  Swords,
  ScrollText,
  Settings,
  Share2,
  Shield,
  ShieldCheck,
  Cpu,
  Stethoscope,
  Target,
  Wand2,
  Users,
  Wallet,
  Workflow, Palette, Trophy,
  History,
  MessagesSquare,
} from "lucide-react";

export const NAV = [
  {
    group: "Command",
    items: [
      { href: "/dashboard/hubs", label: "Growth Hubs (Create · Grow · Earn · Play)", icon: Trophy },
      { href: "/dashboard/library", label: "Work Library", icon: Library },
      { href: "/dashboard/studio", label: "Brand Studio", icon: Wand2 },
      { href: "/dashboard/brand-kit", label: "Brand Launch Kit", icon: Palette },
      { href: "/dashboard", label: "Command Center", icon: LayoutDashboard },
      { href: "/dashboard/command", label: "Revenue Command (War Report)", icon: Crown },
      { href: "/dashboard/money-ledger", label: "Money Ledger", icon: Receipt },
      { href: "/dashboard/acquisition", label: "Acquisition Run", icon: Target },
      { href: "/dashboard/first-customer", label: "First Customer", icon: Banknote },
      { href: "/dashboard/autopilot", label: "Revenue Autopilot", icon: Moon },
      { href: "/dashboard/chains", label: "Agent Chains", icon: Workflow },
      { href: "/dashboard/engines", label: "AI Engines", icon: Cpu },
      { href: "/dashboard/ai-agents", label: "Strategy Agents", icon: Cpu },
      { href: "/dashboard/create", label: "Make Anything", icon: Wand2 },
      // The ten built-in reach tools in one place — two of them (hashtags,
      // posting times) live on that page; the rest link to the surface that
      // already does the work rather than being reimplemented thinner.
      { href: "/dashboard/growth-engine", label: "AI Growth Engine", icon: Rocket },
      { href: "/dashboard/briefing", label: "Daily Briefing", icon: ScrollText },
      { href: "/dashboard/strategy", label: "Strategy Chain", icon: Target },
      { href: "/dashboard/audit", label: "Failure Audit", icon: Stethoscope },
    ],
  },
  {
    group: "Acquisition",
    items: [
      // Search & organic stack (command → strategy → execution/defence).
      // Organic Dominance is the OS command centre; the Strike-phase surface
      // (/dashboard/organic) is cross-linked from it — merged, nothing lost.
      { href: "/dashboard/ai-visibility", label: "AI Visibility", icon: Bot },
      { href: "/dashboard/organic-dominance", label: "Organic Dominance", icon: Radar },
      { href: "/dashboard/search-dominance", label: "Search Dominance Engine", icon: Search },
      { href: "/dashboard/omnirank", label: "OMNIRANK Dominion", icon: Crosshair },
      { href: "/dashboard/website-intel", label: "SiteRaid AI", icon: Globe },
      { href: "/dashboard/seo-autopilot", label: "SEO Autopilot", icon: Globe },
      // Market intelligence.
      // Conversations is the ingestion half of market listening: the scoring
      // brain had no surface at all until this, so the engine that finds
      // buying-intent threads was reachable only by calling its API directly.
      { href: "/dashboard/conversations", label: "Conversations (reply-ready)", icon: MessagesSquare },
      { href: "/dashboard/discover", label: "Market Intel", icon: Search },
      { href: "/dashboard/prospecting", label: "LeadWar Room", icon: Crosshair },
      { href: "/dashboard/contact-hunter", label: "Contact Hunter", icon: Search },
      // Campaigns.
      { href: "/dashboard/warfare", label: "Campaign Warfare (Autopilot)", icon: Swords },
      { href: "/dashboard/war-room", label: "Live Campaign Board", icon: Crosshair },
      { href: "/dashboard/campaigns", label: "Campaign Builder", icon: Rocket },
      { href: "/dashboard/offers", label: "Offer Builder", icon: BadgePercent },
      // Content & creative.
      { href: "/dashboard/content", label: "Content Factory", icon: Factory },
      { href: "/dashboard/blog", label: "SEO Blog Studio", icon: ScrollText, adminOnly: true },
      { href: "/dashboard/product-engine", label: "VisualStrike AI", icon: Cpu },
      { href: "/dashboard/video", label: "Video War Room", icon: Clapperboard },
      { href: "/dashboard/video-studio", label: "Video Studio (brief to MP4)", icon: Film },
      // Landing & publish.
      { href: "/dashboard/landing-pages", label: "Landing Pages", icon: Flame },
      { href: "/dashboard/landing-builder", label: "Conversion Architect", icon: LayoutTemplate },
      { href: "/dashboard/publish", label: "Publish Center", icon: Send },
      { href: "/dashboard/approvals", label: "Collaboration & Approvals", icon: ClipboardCheck },
    ],
  },
  {
    group: "Conversion",
    items: [
      { href: "/dashboard/whatsapp", label: "WhatsApp Center", icon: MessageCircle },
      { href: "/dashboard/email", label: "Email Center", icon: Mail },
      { href: "/dashboard/inbox", label: "Inbox (replies)", icon: Inbox },
      { href: "/dashboard/email-templates", label: "Email Templates", icon: FileText },
      { href: "/dashboard/sending-domains", label: "Sending Domains", icon: AtSign },
      { href: "/dashboard/customers", label: "Customer Vault", icon: Users },
      { href: "/dashboard/segments", label: "Audience Segments", icon: Layers },
      { href: "/dashboard/recovery", label: "Lead Recovery", icon: RefreshCcw },
      { href: "/dashboard/influencers", label: "Influencer Recruitment", icon: Share2 },
      { href: "/dashboard/partner-network", label: "Partner Network", icon: Users },
      { href: "/dashboard/earnings", label: "My Earnings", icon: Wallet },
      { href: "/dashboard/automation", label: "Automation Lab", icon: Workflow },
      { href: "/dashboard/amplify", label: "Reach Amplifier", icon: Share2 },
    ],
  },
  {
    group: "Intelligence",
    items: [
      { href: "/dashboard/roi", label: "ROI Engine", icon: Coins },
      { href: "/dashboard/revenue", label: "Revenue Intel", icon: Activity },
      { href: "/dashboard/budget", label: "Budget Protection", icon: PiggyBank },
      { href: "/dashboard/competitors", label: "Competitor Spy", icon: Radar },
      { href: "/dashboard/market-exit", label: "Market Exit Capture", icon: Crosshair },
      { href: "/dashboard/reputation", label: "Reputation Shield", icon: ShieldCheck },
      { href: "/dashboard/sentinel", label: "Sentinel Security", icon: Shield },
      { href: "/dashboard/local", label: "Local Domination", icon: MapPin },
    ],
  },
  {
    group: "Account",
    items: [
      { href: "/dashboard/billing", label: "Billing & ACUs", icon: Wallet },
      { href: "/dashboard/find", label: "Find your work", icon: Search },
      { href: "/dashboard/activity", label: "Activity (what happened)", icon: History },
      { href: "/dashboard/comms", label: "Comms Events", icon: Bell, adminOnly: true },
      { href: "/dashboard/integrations", label: "Integration Hub", icon: Plug },
      { href: "/dashboard/settings", label: "Settings & Security", icon: Settings },
      { href: "/dashboard/go-live", label: "Go-Live Readiness", icon: Rocket, adminOnly: true },
      { href: "/dashboard/admin", label: "Admin Centre", icon: Gauge, adminOnly: true },
    ],
  },
];

export default function Sidebar() {
  const pathname = usePathname();
  const { isAdmin } = useIsAdmin();
  const { locale } = useLocale();
  // Honest live-status indicator — never shows the word "demo" to a customer.
  const [liveReady, setLiveReady] = useState<number | null>(null);
  useEffect(() => {
    let on = true;
    fetch("/api/health/live")
      .then((r) => r.json())
      .then((d) => { if (on) setLiveReady(typeof d?.liveReady === "number" ? d.liveReady : null); })
      .catch(() => {});
    return () => { on = false; };
  }, []);
  return (
    <aside className="fixed inset-y-0 left-0 z-40 hidden w-60 flex-col border-r border-ink-700/60 bg-ink-900/95 pb-[var(--safe-bottom)] pl-[var(--safe-left)] pt-[var(--safe-top)] lg:flex">
      <Link href="/" className="flex items-center gap-2.5 border-b border-ink-700/60 px-5 py-5">
        <BrandLockup markClass="h-7 w-auto" textClass="font-display text-base font-bold tracking-tight text-white" />
      </Link>
      <BrandSwitcher />
      {/* `lang` ON THE ELEMENT, NOT ON THE DOCUMENT — and that is the whole
          correction §186 left room for. It removed `<html lang>` because
          declaring the page French over English text silences the browser's
          translate offer and makes a screen reader pronounce English with
          French rules. Both still hold for the page. Neither holds for THIS
          element, whose every string now comes out of our own French
          dictionary, so here the attribute is simply true. */}
      <nav lang={langFor(locale)} className="flex-1 space-y-5 overflow-y-auto px-3 py-5">
        {NAV.map((group) => {
          // Hide operator-only items (Admin Centre, Comms Events) from tenants.
          const items = group.items.filter((item) => !(item as { adminOnly?: boolean }).adminOnly || isAdmin);
          if (items.length === 0) return null;
          return (
          <div key={group.group}>
            <p className="mb-1.5 px-2 text-[10px] font-bold uppercase tracking-[0.2em] text-slate-600">
              {t(locale, group.group)}
            </p>
            <div className="space-y-0.5">
              {items.map((item) => {
                const active = pathname === item.href;
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    className={`flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium transition ${
                      active
                        ? "bg-emerald-500/10 text-emerald-300"
                        : "text-slate-400 hover:bg-ink-800 hover:text-slate-200"
                    }`}
                  >
                    <item.icon className={`h-4 w-4 ${active ? "text-emerald-400" : ""}`} />
                    {t(locale, item.label)}
                  </Link>
                );
              })}
            </div>
          </div>
          );
        })}
      </nav>
      <div className="border-t border-ink-700/60 px-5 py-3">
        <UserMenu />
      </div>
      <div className="flex items-center justify-between gap-3 border-t border-ink-700/60 px-5 py-3">
        <LanguageSelector />
        <ThemeToggle />
      </div>
      <div lang={langFor(locale)} className="border-t border-ink-700/60 px-5 py-4">
        {liveReady === null ? (
          <p className="text-xs text-slate-500">{t(locale, "Checking status…")}</p>
        ) : liveReady > 0 ? (
          <p className="flex items-center gap-2 text-xs font-medium text-emerald-400">
            <span className="h-2 w-2 rounded-full bg-emerald-400" /> {t(locale, "Live intelligence active")}
          </p>
        ) : (
          <p className="flex items-center gap-2 text-xs font-medium text-amber-400">
            <span className="h-2 w-2 rounded-full bg-amber-400" /> {t(locale, "Activating…")}
          </p>
        )}
      </div>
    </aside>
  );
}
