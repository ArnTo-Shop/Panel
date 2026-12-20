// The pages of the role table — the same keys as PAGES in
// server/services/accessRoles.js, which is what actually enforces them (the
// owner sets each role's level on Panel Settings → Access). Everything not
// listed here (or in OPEN_PAGES below) is the owner's alone, on the client too:
// anyone else who opens any other URL is sent to their home page.
export const STAFF_PAGES = [
    { key: "orders", path: "/orders" },
    { key: "buyers", path: "/buyers" },
    { key: "transcripts", path: "/transcripts" },
    { key: "stock", path: "/stock" },
    { key: "vouchers", path: "/vouchers" },
    { key: "ticketMenus", path: "/ticket-menus" },
    { key: "products", path: "/products" },
    { key: "sellers", path: "/sellers" },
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

// Pages every signed-in user has, whatever their role — so they are not in the
// role table. The same keys as OPEN_PAGES in server/services/accessRoles.js;
// the server mounts them with signedInAuth. User information is everyone's
// landing page; Tools is open to everyone (user, 2026-12-20).
export const OPEN_PAGES = [
    { key: "me", path: "/me" },
    { key: "tools", path: "/tools" },
];

/** What a role is called on the panel. */
export const ROLE_LABELS = { owner: "Owner", admin: "Admin", staff: "Staff", supporter: "Supporter" };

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
 * May this user see the part of a page `grant` covers (server: accessRoles.GRANTS)?
 * The owner always; anyone else when their role holds it — the server sends
 * only the grants that count, and leaves the part out of its answers otherwise.
 */
export const hasGrant = (user, grant) => !!user && (user.kind === "owner" || !!user.grants?.includes(grant));

/**
 * Where everyone lands after signing in, and when they open a page they cannot
 * use: User information (user, 2026-12-20), open to all.
 */
export const homeFor = () => "/me";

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
