// Which pages staff can be given — the same keys as PAGES in
// server/services/staffService.js, which is what actually enforces them.
// Everything not listed here (or in OPEN_PAGES below) is the owner's alone, on
// the client too: a staff member who opens any other URL is sent to their first page.
export const STAFF_PAGES = [
    { key: "orders", path: "/orders" },
    { key: "buyers", path: "/buyers" },
    { key: "transcripts", path: "/transcripts" },
    { key: "stock", path: "/stock" },
    { key: "vouchers", path: "/vouchers" },
    { key: "ticketMenus", path: "/ticket-menus" },
    { key: "products", path: "/products" },
    { key: "forms", path: "/forms" },
    { key: "deliveries", path: "/deliveries" },
    { key: "supporters", path: "/supporters" },
    { key: "resellers", path: "/resellers" },
    { key: "messages", path: "/messages" },
    { key: "webhooks", path: "/webhooks" },
    { key: "handbook", path: "/handbook" },
    { key: "serverCheck", path: "/server-check" },
    { key: "quests", path: "/quests" },
    { key: "badges", path: "/badges" },
    { key: "decors", path: "/decors" },
    { key: "pricing", path: "/pricing" },
];

// Pages every signed-in user has — staff with no page at all included — so
// there is nothing to tick on Panel Settings → Staff. The same keys as
// OPEN_PAGES in server/services/staffService.js; the server mounts them with
// signedInAuth. Tools: open to everyone (user, 2026-12-20).
export const OPEN_PAGES = [{ key: "tools", path: "/tools" }];

const ALL_PAGES = [...STAFF_PAGES, ...OPEN_PAGES];

/** The page key a path belongs to ("/quests/abc" → "quests"), or null. */
export const pageForPath = (pathname) =>
    ALL_PAGES.find((p) => pathname === p.path || pathname.startsWith(`${p.path}/`))?.key || null;

/** "edit" | "view" | null — what this user may do on `page`. The owner may do everything, anyone an open page. */
export const accessTo = (user, page) => {
    if (!user) return null;
    if (user.kind === "owner") return "edit";
    if (OPEN_PAGES.some((p) => p.key === page)) return "edit";
    return user.perms?.[page] || null;
};

/**
 * Where this user lands after signing in, or when they open a page they cannot
 * use: their first page — Tools when they have none yet (it is open to all).
 */
export const homeFor = (user) => {
    if (!user || user.kind === "owner") return "/systems";
    return STAFF_PAGES.find((p) => user.perms?.[p.key])?.path || OPEN_PAGES[0].path;
};

/**
 * Why a staff session ended (server: staffService.END_REASONS) — or why the
 * owner was signed out (middleware/auth.js DEVICE_NOT_APPROVED).
 */
export const END_REASONS = {
    device_not_approved: "This device is not approved for the owner account. Sign in again and allow it on Discord.",
    replaced: "Your account signed in somewhere else, so this session was closed.",
    logout: "You signed out.",
    kicked: "The owner signed you out.",
    removed: "Your panel access was removed.",
    role_lost: "You no longer have the Staff role in the server.",
    left_guild: "You are no longer in the server.",
    discord_revoked: "The panel's access to your Discord account was revoked.",
    expired: "Your session expired — sign in again.",
};
