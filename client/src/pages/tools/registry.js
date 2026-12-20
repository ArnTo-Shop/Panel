// ─────────────────────────────────────────────────────────────────────────────
//  Tools — small features that do not earn a page (and a sidebar slot) of their
//  own. They all live behind the one "Tools" entry: a card each on /tools, the
//  tool itself on /tools/<id>. The sidebar stays the same size however many
//  there are.
//
//  Adding one = one entry here:
//    {
//      id: "word-count",              // URL: /tools/word-count — never rename, links break
//      title: "Word count",           // card + header (English, rule 29)
//      description: "One line on what it does.",
//      icon: "fileText",              // a name from components/ui/Icon.jsx
//      keywords: ["count", "dem tu"], // found by the Tools search, never shown —
//                                     // Vietnamese without accents is fine here
//      variants: [{ id, title, description, keywords, to }], // optional: parts of
//                                     // the tool the search lists on their own
//      component: lazy(() => import("./WordCount")),
//    }
//  A tool that needs the server adds its routes to server/routes/tools.js
//  (/api/tools/<id>, mounted with signedInAuth).
//
//  Open to everyone who can sign in to the panel, staff with no page included
//  (user, 2026-12-20): /tools is an OPEN_PAGE (context/access.js and
//  server/services/staffService.js), nothing to tick per person. So a tool
//  must not show staff what only the owner may see — the server checks
//  req.auth.kind for that part (the lookups' "On this panel", others'
//  downloads); an owner-only action needs that check on the server, not just a
//  hidden button.
// ─────────────────────────────────────────────────────────────────────────────

import { lazy } from "react";
import { CODECS } from "./codecs";
import { DEVTOOLS_SCRIPTS } from "./devtoolsScripts";

export const TOOLS = [
    {
        id: "bot-token",
        title: "Bot token check",
        description: "Is a Discord bot token still alive, whose bot is it, its intents and servers.",
        icon: "shieldCheck",
        keywords: ["discord", "token", "bot", "intents", "kiem tra token", "check token"],
        component: lazy(() => import("./BotTokenCheck")),
    },
    {
        id: "bot-invite",
        title: "Bot invite link",
        description: "Build a link that adds a bot to a server, from its ID, with the permissions you tick.",
        icon: "plug",
        keywords: ["discord", "invite", "oauth2", "permissions", "permission calculator", "link moi", "moi bot", "quyen"],
        component: lazy(() => import("./BotInvite")),
    },
    {
        id: "video",
        title: "Video downloader",
        description: "YouTube, TikTok, Facebook and more: video, audio, thumbnail or subtitles, in the quality and file type you pick. Private Facebook group posts from their page source.",
        icon: "download",
        keywords: ["youtube", "tiktok", "facebook", "download", "mp3", "mp4", "audio", "music", "subtitles", "yt-dlp", "tai video", "tai nhac", "tai phu de", "page source", "view source", "private group", "nhom kin", "nhom rieng tu", "bai rieng tu", "ma nguon trang"],
        component: lazy(() => import("./VideoDownloader")),
    },
    {
        id: "codec",
        title: "Encode / Decode",
        description: "Base64, Base32, hex, binary, ASCII codes, Morse, URL, HTML entities, escapes, ROT13, JWT and number bases.",
        icon: "lock",
        keywords: ["encode", "decode", "convert", "converter", "cipher", "ma hoa", "giai ma", "chuyen doi"],
        variants: CODECS.map((c) => ({ id: c.id, title: c.name, description: c.description, keywords: c.keywords, to: `/tools/codec?c=${c.id}` })),
        component: lazy(() => import("./CodecTool")),
    },
    {
        id: "currency",
        title: "Currency converter",
        description: "Any amount between ~160 currencies at today's rate, and what Vietcombank pays or charges in VND.",
        icon: "banknote",
        keywords: ["currency", "exchange", "exchange rate", "fx", "money", "usd", "vnd", "eur", "vietcombank", "doi tien", "ty gia", "ngoai te", "quy doi"],
        component: lazy(() => import("./CurrencyConverter")),
    },
    {
        id: "vietqr",
        title: "VietQR",
        description: "A bank-transfer QR any Vietnamese bank app scans: bank, account, amount and note — as a picture to send.",
        icon: "send",
        keywords: ["vietqr", "qr", "qr code", "bank transfer", "napas", "payment", "chuyen khoan", "ma qr", "thanh toan", "stk", "so tai khoan"],
        component: lazy(() => import("./VietQrTool")),
    },
    {
        id: "discord-id",
        title: "Discord ID lookup",
        description: "When an ID was made and who or what it is — user, bot, server, channel — and what this panel knows about it.",
        icon: "user",
        keywords: ["discord", "id", "snowflake", "user", "account", "account age", "server", "guild", "channel", "lookup", "tra id", "kiem tra acc", "ngay tao", "tuoi acc"],
        component: lazy(() => import("./DiscordIdLookup")),
    },
    {
        id: "webhook",
        title: "Webhook lookup",
        description: "Paste a Discord webhook URL: does it still work, its name, the server and channel it posts in, who made it, and where this panel uses it.",
        icon: "webhook",
        keywords: ["webhook", "discord", "url", "lookup", "check", "channel", "server", "leak", "leaked", "tra webhook", "kiem tra webhook", "thong tin webhook", "webhook song", "webhook chet", "lo webhook"],
        component: lazy(() => import("./WebhookLookup")),
    },
    {
        id: "server",
        title: "Server lookup",
        description: "A Discord server from its ID or an invite link: name, members, online, boosts, verification, owner, the widget and invites — whatever Discord makes public.",
        icon: "users",
        keywords: ["discord", "server", "guild", "invite", "discord.gg", "vanity", "boost", "members", "widget", "lookup", "tra server", "kiem tra server", "thong tin server", "link moi", "so thanh vien"],
        component: lazy(() => import("./ServerLookup")),
    },
    {
        id: "discord-devtools",
        title: "Discord DevTools scripts",
        description: "Ready-to-paste Console scripts for Discord DevTools: Game Variety, HypeSquad, Quests, and Token & User-Agent.",
        icon: "terminal",
        keywords: ["discord", "devtools", "console", "script", "game variety", "hypesquad", "quest", "token", "user-agent", "badge", "science", "bravery", "brilliance", "balance", "universalist"],
        variants: DEVTOOLS_SCRIPTS.map((s) => ({
            id: s.id,
            title: `${s.name} script`,
            description: s.description,
            keywords: [...s.keywords, "devtools", "console", "script"],
            to: `/tools/discord-devtools?s=${s.id}`,
        })),
        component: lazy(() => import("./DiscordDevtools")),
    },
    {
        id: "wheel",
        title: "Name wheel",
        description: "Spin a wheel of names to pick one at random — giveaways, lucky draws, who goes next.",
        icon: "gift",
        keywords: ["wheel", "spin", "random", "picker", "giveaway", "raffle", "lucky draw", "decide", "vong quay", "quay so", "boc tham", "may man", "chon ngau nhien"],
        component: lazy(() => import("./WheelTool")),
    },
];

export const toolById = (id) => TOOLS.find((t) => t.id === id) || null;

/** "Mã hoá" → "ma hoa": what the search compares. */
export const searchText = (s) =>
    String(s ?? "")
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "")
        .replace(/đ/g, "d")
        .replace(/Đ/g, "D")
        .toLowerCase();

const matches = (item, words) => {
    const hay = searchText([item.title, item.description, ...(item.keywords || [])].join(" "));
    return words.every((w) => hay.includes(w));
};

/**
 * What the Tools search shows for `query`: whole tools, then the parts of a
 * tool (an Encode / Decode codec…) that match, each as { tool, variant? }.
 */
export const searchTools = (query) => {
    const words = searchText(query).split(/\s+/).filter(Boolean);
    if (!words.length) return TOOLS.map((tool) => ({ tool }));
    const tools = TOOLS.filter((t) => matches(t, words)).map((tool) => ({ tool }));
    const variants = TOOLS.flatMap((tool) => (tool.variants || []).filter((v) => matches(v, words)).map((variant) => ({ tool, variant })));
    return [...tools, ...variants];
};
