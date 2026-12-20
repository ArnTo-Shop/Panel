const sharedStore = require("./sharedStore");
const panelLog = require("./panelLog");

// ─────────────────────────────────────────────────────────────────────────────
//  Access roles — what each kind of person may do on the panel (the user's
//  design, 2026-12-20). Before it, the owner ticked pages for each staff member
//  one by one; now a person has a ROLE and the role has the pages.
//
//    owner      the .env account (password + approved device). Everything,
//               always — not in this table, nothing here can limit it.
//    admin      people the owner adds as admin (the shop's two owners, on
//               Discord). By default: all of Shop, Auto Services to view —
//               but not deleting orders or sellers (the books).
//    staff      people the owner adds as staff. By default like admin,
//               without revenue, supporters' money, editing sellers.
//    supporter  every ACTIVE supporter of the Supporters page, automatically
//               (nobody adds them here). By default Server Check, Orders,
//               Buyers, Transcripts and Stock to view, without the goods.
//  Everyone signed in also has the open pages (OPEN_PAGES: Tools, User
//  information), which are not in the table.
//
//  The owner edits each role on Panel Settings → Access: every page none /
//  view / edit, and the GRANTS — parts of a page held back unless ticked.
//  There are no per-person pages any more: a role's table is all there is.
//
//  Storage: shared.sqlite kv "__access.roles" = { role: { perms, grants } },
//  every page's level ("none" included) and every grant (true / false) as the
//  owner saved them. A page or grant added to the panel later is missing from
//  what was saved — it then takes its DEFAULTS value, so a new page shows up
//  where it belongs without the owner saving the table again.
// ─────────────────────────────────────────────────────────────────────────────

const KV = "__access.roles";

/** The pages the table covers. Keys are what routes (pageAuth) and the client use. */
const PAGES = [
    { key: "orders", label: "Orders", section: "Shop" },
    { key: "buyers", label: "Buyers", section: "Shop" },
    { key: "transcripts", label: "Transcripts", section: "Shop" },
    { key: "stock", label: "Stock", section: "Shop" },
    { key: "vouchers", label: "Vouchers", section: "Shop" },
    { key: "ticketMenus", label: "Ticket Menus", section: "Shop" },
    { key: "products", label: "Products", section: "Shop" },
    { key: "sellers", label: "Sellers", section: "Shop" },
    { key: "forms", label: "Forms", section: "Shop" },
    { key: "deliveries", label: "Deliveries", section: "Shop" },
    { key: "supporters", label: "Supporters", section: "Shop" },
    { key: "resellers", label: "Resellers", section: "Shop" },
    { key: "messages", label: "Messages", section: "Shop" },
    { key: "webhooks", label: "Webhooks", section: "Shop" },
    { key: "handbook", label: "Handbook", section: "Shop" },
    { key: "serverCheck", label: "Server Check", section: "Shop" },
    { key: "quests", label: "Auto Quest", section: "Auto Services" },
    { key: "badges", label: "Auto Badge", section: "Auto Services" },
    { key: "decors", label: "Decors", section: "Auto Services" },
    { key: "pricing", label: "Pricing", section: "Auto Services" },
];
const PAGE_KEYS = new Set(PAGES.map((p) => p.key));

/**
 * Pages every signed-in user has, whatever their role — so they are not in
 * the table. Mounted with signedInAuth (middleware/auth.js); the client lists
 * them in context/access.js OPEN_PAGES. Tools (user, 2026-12-20) and User
 * information, everyone's landing page.
 */
const OPEN_PAGES = [
    { key: "me", label: "User information" },
    { key: "tools", label: "Tools" },
];

const LEVELS = ["none", "view", "edit"];

/**
 * Parts of a page held back unless the role has them ticked — worth nothing
 * without the page itself, and an `edit` one also needs the page at Edit.
 * Orders revenue is why they exist: staff need the page to run orders, but its
 * totals are the shop's income.
 */
const GRANTS = [
    // Also what each buyer spent on the Buyers page (routes/buyers.js) — the same income.
    { key: "orders.revenue", page: "orders", label: "See revenue", hint: "The revenue totals, overall and per seller, and what each buyer spent (Buyers)" },
    { key: "orders.delete", page: "orders", edit: true, label: "Delete orders", hint: "Delete an order in any state — it leaves the revenue, the month's numbers and the buyer's history, for good" },
    { key: "sellers.delete", page: "sellers", edit: true, label: "Delete sellers", hint: "Remove a seller — the products that name it keep a dangling ID" },
    { key: "supporters.money", page: "supporters", label: "See money", hint: "Balances, the salary history and bank accounts; with Edit also Adjust and Pay" },
    { key: "stock.items", page: "stock", label: "See the goods", hint: "What each item in stock is, and which item a delivery sent" },
    { key: "forms.settings", page: "forms", edit: true, label: "Form settings", hint: "Who may read the answers, and how many days they are kept" },
    { key: "handbook.channel", page: "handbook", edit: true, label: "Handbook channel", hint: "The Discord channel the handbook is posted in" },
];
const GRANT_BY_KEY = Object.fromEntries(GRANTS.map((g) => [g.key, g]));

const ROLES = [
    { key: "admin", label: "Admin", hint: "Added by hand on this page. No Discord role needed." },
    { key: "staff", label: "Staff", hint: "Added by hand on this page. Needs the Staff role in the shop's server." },
    { key: "supporter", label: "Supporter", hint: "Every active supporter of the Supporters page — nobody is added here. Must be in the shop's server." },
];
const ROLE_KEYS = new Set(ROLES.map((r) => r.key));
/** The roles a person is added with by hand; supporters come from the Supporters page. */
const MEMBER_ROLES = ["admin", "staff"];

const SHOP = PAGES.filter((p) => p.section === "Shop").map((p) => p.key);
const AUTO = PAGES.filter((p) => p.section === "Auto Services").map((p) => p.key);
const all = (keys, level) => Object.fromEntries(keys.map((k) => [k, level]));

/** The user's design (2026-12-20). */
const DEFAULTS = {
    admin: {
        perms: { ...all(SHOP, "edit"), ...all(AUTO, "view") },
        grants: ["orders.revenue", "supporters.money", "stock.items", "forms.settings", "handbook.channel"],
    },
    staff: {
        // Supporters: the people, not their money. Sellers: to look at.
        perms: { ...all(SHOP, "edit"), supporters: "view", sellers: "view", ...all(AUTO, "view") },
        grants: ["stock.items", "forms.settings", "handbook.channel"],
    },
    supporter: {
        perms: { serverCheck: "view", orders: "view", buyers: "view", transcripts: "view", stock: "view" },
        grants: [],
    },
};

const httpError = (status, message) => Object.assign(new Error(message), { status });

const stored = () => {
    try {
        const r = sharedStore.raw().prepare("SELECT value FROM kv WHERE name = ?").get(KV);
        const v = r ? JSON.parse(r.value) : null;
        return v && typeof v === "object" ? v : {};
    } catch {
        return {};
    }
};

/** A role's full table: { perms: { page: level } (every page), grants: { key: bool } (every grant) }. */
const fullTable = (role, saved = stored()) => {
    const s = saved[role] || {};
    const def = DEFAULTS[role];
    const perms = {};
    for (const p of PAGES) {
        const v = s.perms?.[p.key];
        perms[p.key] = LEVELS.includes(v) ? v : def.perms[p.key] || "none";
    }
    const grants = {};
    for (const g of GRANTS) {
        const v = s.grants?.[g.key];
        grants[g.key] = typeof v === "boolean" ? v : def.grants.includes(g.key);
    }
    return { perms, grants };
};

/** A grant that counts: ticked, and its page at the level it needs. */
const effective = (perms, grants) =>
    GRANTS.filter((g) => grants[g.key] && perms[g.page] && perms[g.page] !== "none" && (!g.edit || perms[g.page] === "edit")).map((g) => g.key);

/**
 * What a role may do, in the shape the gates read (staffService.can / has):
 * { perms: { page: "view" | "edit" } (pages it has), grants: [keys] }.
 */
const of = (role) => {
    if (!ROLE_KEYS.has(role)) return { perms: {}, grants: [] };
    const t = fullTable(role);
    const perms = Object.fromEntries(Object.entries(t.perms).filter(([, v]) => v !== "none"));
    return { perms, grants: effective(t.perms, t.grants) };
};

/** Every role's full table, for Panel Settings → Access. */
const table = () => {
    const saved = stored();
    return Object.fromEntries(ROLES.map((r) => [r.key, fullTable(r.key, saved)]));
};

const defaults = () =>
    Object.fromEntries(ROLES.map((r) => [r.key, fullTable(r.key, {})]));

const PAGE_LABEL = Object.fromEntries([...PAGES, ...OPEN_PAGES].map((p) => [p.key, p.label]));
const roleLabel = (role) => ROLES.find((r) => r.key === role)?.label || role;

/** "Orders view → edit, Sellers edit → none, + See revenue, − Delete orders" */
const describeChange = (from, to) => {
    const parts = [];
    for (const p of PAGES) if (from.perms[p.key] !== to.perms[p.key]) parts.push(`${p.label} ${from.perms[p.key]} → ${to.perms[p.key]}`);
    for (const g of GRANTS) if (from.grants[g.key] !== to.grants[g.key]) parts.push(`${to.grants[g.key] ? "+" : "−"} ${g.label}`);
    return parts.join(", ");
};

/**
 * Save a role's table. `perms`: { page: none | view | edit } — a page left out
 * keeps its current level; `grants`: { key: bool } or a list of the ticked
 * keys (then every other grant is off). Returns the role's full table.
 */
const setRole = (role, { perms, grants } = {}) => {
    if (!ROLE_KEYS.has(role)) throw httpError(404, `Unknown role "${role}"`);
    const cur = fullTable(role);
    const next = { perms: { ...cur.perms }, grants: { ...cur.grants } };
    if (perms !== undefined) {
        if (!perms || typeof perms !== "object" || Array.isArray(perms)) throw httpError(400, "perms must be an object { page: \"none\" | \"view\" | \"edit\" }");
        for (const [k, v] of Object.entries(perms)) {
            if (!PAGE_KEYS.has(k)) throw httpError(400, `Unknown page "${k}"`);
            const level = v === null || v === "" ? "none" : v;
            if (!LEVELS.includes(level)) throw httpError(400, `Level for ${PAGE_LABEL[k]} must be none, view or edit`);
            next.perms[k] = level;
        }
    }
    if (grants !== undefined) {
        if (Array.isArray(grants)) {
            for (const k of grants) if (!GRANT_BY_KEY[k]) throw httpError(400, `Unknown grant "${k}"`);
            for (const g of GRANTS) next.grants[g.key] = grants.includes(g.key);
        } else if (grants && typeof grants === "object") {
            for (const [k, v] of Object.entries(grants)) {
                if (!GRANT_BY_KEY[k]) throw httpError(400, `Unknown grant "${k}"`);
                next.grants[k] = !!v;
            }
        } else {
            throw httpError(400, "grants must be a list or an object { grant: true | false }");
        }
    }
    const saved = stored();
    saved[role] = next;
    sharedStore.raw().prepare("INSERT OR REPLACE INTO kv (name, value) VALUES (?, ?)").run(KV, JSON.stringify(saved));
    const change = describeChange(cur, next);
    if (change) panelLog.add("owner", `Owner changed the **${roleLabel(role)}** role: ${change}`);
    return fullTable(role);
};

/** Back to the user's design for that role. */
const resetRole = (role) => {
    if (!ROLE_KEYS.has(role)) throw httpError(404, `Unknown role "${role}"`);
    const d = fullTable(role, {});
    return setRole(role, { perms: d.perms, grants: d.grants });
};

module.exports = {
    KV,
    PAGES,
    PAGE_KEYS,
    OPEN_PAGES,
    LEVELS,
    GRANTS,
    GRANT_BY_KEY,
    ROLES,
    ROLE_KEYS,
    MEMBER_ROLES,
    DEFAULTS,
    PAGE_LABEL,
    roleLabel,
    of,
    table,
    defaults,
    setRole,
    resetRole,
};
