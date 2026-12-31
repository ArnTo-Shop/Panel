const crypto = require("crypto");
const sharedStore = require("./sharedStore");
const discordBus = require("./discordBus");

// ─────────────────────────────────────────────────────────────────────────────
//  Ticket menus — what a customer picks in a new ArnTo-Shop ticket:
//
//    1. a service ("Mua Sắm", "Bảo Hành"…): which category the ticket moves to
//       (its own, or the seller's) and how the seller is pinged;
//    2. a product of that service, or "Khác": the channel's name suffix and
//       the seller to ping.
//
//  Managed on the Ticket Menus page and with /menu on ArnTo-Shop. The shop reads
//  it from /api/external/ticket-menus (cached, with its last copy as a fallback)
//  and is told to re-read it after a change made here (bus "ticketmenu.refresh").
//  The shop seeds it once from its old local menus (importFrom); the project that
//  did is the owner — the only one whose key may read or change it.
//
//  Storage: three internal kv documents in data/shared.sqlite, so sellers and
//  products are first-class (each gets its own panel page) and the ticket menu
//  is only a thin composition on top of them:
//    - "__sellers"    [{ id, name, bank, category, active, delegates }]  — a
//                     seller's bank account is for the per-seller payment QR;
//                     delegates [{ id, name }] are admins who act for the seller
//                     while they are away (see sellerFor);
//    - "__products"   [{ id, name, description, emoji, sellerId, suffix,
//                     services[], enabled }]  — sellerId references a seller and
//                     services[] the service keys the product appears in;
//    - "__ticketMenu" { owner, imported, services[], other, updatedAt }  — the
//                     composition: the services, "Khác", and which project owns
//                     the menus. Products and sellers are referenced by id.
//                     A service also carries `replies` { productId | "other":
//                     { text, enabled } } — what the shop's own account says in
//                     the ticket once the customer picked that pair.
//
//  The service works on one assembled document (owner, imported, services,
//  products, other, sellers, updatedAt); load() stitches it from the three rows,
//  store() splits it back in one transaction, and view() composes the external
//  shape ArnTo-Shop already consumes (functions/ticketMenu.js) — unchanged.
//
//  Migration: an older panel kept everything in the one "__ticketMenu" document
//  ({ …, products, sellers }). load() splits that out once, atomically, the first
//  time it sees the embedded arrays — all ids, order and fields preserved; the
//  migrated sellers get empty bank fields and active = true.
// ─────────────────────────────────────────────────────────────────────────────

const KV = "__ticketMenu";
const KV_PRODUCTS = "__products";
const KV_SELLERS = "__sellers";
const REFRESH = "ticketmenu.refresh";
const LIMIT = 24; // a select menu takes 25 options; one stays for "Khác"
const SNOWFLAKE = /^\d{17,20}$/;
const SERVICE_KEY = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const CUSTOM_EMOJI = /^<a?:[A-Za-z0-9_~]{2,32}:\d{17,20}>$/;
const UNICODE_EMOJI = /^(?=.*[^\x00-\x7f])[\p{Extended_Pictographic}\p{Emoji_Component}‍️⃣]{1,16}$/u;
const BANK_FIELD = /^[A-Za-z0-9]+$/; // a bank code / account number — letters and digits only
const MAX_DELEGATES = 10;
const OTHER_ID = "other"; // "Khác" as a menu value and as a key of service.replies
// The shop sends "$rq <base64url of the text>" for ArnTo-SelfBot to say, and that
// command must stay under Discord's 2000 characters (~1490 bytes of text). Below
// that, so the variables have room to grow into names.
const REPLY_BYTES = 1200;
const REPLY_VARS = ["{owner}", "{product}", "{service}"];

const PING_VARS = ["{seller}", "{staff}", "{owner}", "{product}", "{service}", "{ticket}"];
const defaultPing = () => "{seller} {staff} ơi! có {owner} cần **{service}** - sản phẩm **{product}** nè! Bạn vào đây nhanh nhé!";
const DEFAULT_OTHER = { enabled: true, label: "Khác", description: "Chọn nếu không thấy sản phẩm mình cần", emoji: "", sellerId: "", suffix: "other" };

const httpError = (status, message) => Object.assign(new Error(message), { status });

const str = (v, max) => String(v ?? "").trim().slice(0, max);

// ── Sellers: shape helpers (lenient — never throw, for reads and migration) ────

const emptyBank = () => ({ bankCode: "", account: "", holder: "" });

/** A bank account's stored shape; silently trims/clamps, never refuses. */
const normalizeBank = (b) => ({
    bankCode: String(b?.bankCode ?? "").trim().slice(0, 20),
    account: String(b?.account ?? "").replace(/\s+/g, "").slice(0, 32),
    holder: String(b?.holder ?? "").trim().slice(0, 64),
});

/** Delegates' stored shape: Discord IDs only, no repeats, never the seller itself. */
const normalizeDelegates = (list, sellerId) => {
    const seen = new Set([String(sellerId ?? "")]);
    const out = [];
    for (const d of Array.isArray(list) ? list : []) {
        const id = String(d?.id ?? "").trim();
        if (!SNOWFLAKE.test(id) || seen.has(id) || out.length >= MAX_DELEGATES) continue;
        seen.add(id);
        out.push({ id, name: String(d?.name ?? "").trim().slice(0, 64) });
    }
    return out;
};

/** A seller's stored shape; fills bank + active + delegates so old/legacy rows read cleanly. */
const normalizeSeller = (s = {}) => ({
    id: String(s.id ?? ""),
    name: typeof s.name === "string" && s.name.trim() ? s.name.trim().slice(0, 64) : String(s.id ?? ""),
    bank: normalizeBank(s.bank),
    category: typeof s.category === "string" && SNOWFLAKE.test(s.category) ? s.category : "",
    active: s.active === undefined ? true : !!s.active,
    delegates: normalizeDelegates(s.delegates, s.id),
});

// ── Storage ──────────────────────────────────────────────────────────────────

const empty = () => ({ owner: null, imported: false, services: [], products: [], other: { ...DEFAULT_OTHER }, sellers: [], updatedAt: null });

const readKv = (name) => {
    const r = sharedStore.raw().prepare("SELECT value FROM kv WHERE name = ?").get(name);
    if (!r?.value) return null;
    try {
        return JSON.parse(r.value);
    } catch {
        return null;
    }
};
const writeKv = (db, name, value) => db.prepare("INSERT OR REPLACE INTO kv (name, value) VALUES (?, ?)").run(name, JSON.stringify(value));

/** The old all-in-one document — split out once, keeping any newer split rows. */
const hasEmbedded = (doc) => Object.prototype.hasOwnProperty.call(doc, "products") || Object.prototype.hasOwnProperty.call(doc, "sellers");
const splitAndPersist = (doc) => {
    const slim = {
        owner: doc.owner ?? null,
        imported: !!doc.imported,
        services: Array.isArray(doc.services) ? doc.services : [],
        other: { ...DEFAULT_OTHER, ...(doc.other || {}) },
        updatedAt: doc.updatedAt ?? Date.now(),
    };
    const db = sharedStore.raw();
    db.transaction(() => {
        if (!readKv(KV_PRODUCTS)) writeKv(db, KV_PRODUCTS, Array.isArray(doc.products) ? doc.products : []);
        if (!readKv(KV_SELLERS)) writeKv(db, KV_SELLERS, (Array.isArray(doc.sellers) ? doc.sellers : []).map(normalizeSeller));
        writeKv(db, KV, slim); // drops the embedded arrays, so this never runs twice
    })();
    return slim;
};

const load = () => {
    const raw = readKv(KV);
    const menu = raw && hasEmbedded(raw) ? splitAndPersist(raw) : raw || {};
    const products = readKv(KV_PRODUCTS);
    const sellers = readKv(KV_SELLERS);
    return {
        ...empty(),
        ...menu,
        other: { ...DEFAULT_OTHER, ...(menu.other || {}) },
        products: Array.isArray(products) ? products : [],
        sellers: (Array.isArray(sellers) ? sellers : []).map(normalizeSeller),
    };
};

const store = (doc) => {
    doc.updatedAt = Date.now();
    const db = sharedStore.raw();
    db.transaction(() => {
        writeKv(db, KV, {
            owner: doc.owner ?? null,
            imported: !!doc.imported,
            services: doc.services || [],
            other: doc.other || { ...DEFAULT_OTHER },
            updatedAt: doc.updatedAt,
        });
        writeKv(db, KV_PRODUCTS, doc.products || []);
        writeKv(db, KV_SELLERS, (doc.sellers || []).map(normalizeSeller));
    })();
    return doc;
};

/** The shop re-reads its menus — only for a change it did not make itself. */
const tellShop = (doc) => {
    try {
        if (doc.owner && discordBus.canHandle(doc.owner, REFRESH)) {
            Promise.resolve(discordBus.notify(doc.owner, REFRESH, { updatedAt: doc.updatedAt })).catch(() => {});
        }
    } catch {
        /* the shop's cache expires on its own */
    }
};

/** load → fn(doc) → save; `notify: false` when the shop made the change. */
const mutate = (fn, { notify = true } = {}) => {
    const doc = load();
    const out = fn(doc);
    store(doc);
    if (notify) tellShop(doc);
    return out === undefined ? view(doc) : out;
};

// ── Validation ───────────────────────────────────────────────────────────────

const emojiOf = (v, what) => {
    const e = str(v, 64);
    if (!e || CUSTOM_EMOJI.test(e) || UNICODE_EMOJI.test(e)) return e;
    throw httpError(400, `${what}: "${e}" is not an emoji — use a Unicode emoji or a server emoji like <:name:123…>`);
};
const idOf = (v, what) => {
    const id = str(v, 20);
    if (id && !SNOWFLAKE.test(id)) throw httpError(400, `${what} must be a Discord ID`);
    return id;
};
/** A channel-name part: lower case, spaces → "-" (the move command splits on spaces). */
const suffixOf = (v) =>
    str(v, 60)
        .toLowerCase()
        .replace(/\s+/g, "-")
        .replace(/[^\p{L}\p{N}_-]/gu, "")
        .slice(0, 40);

/** A bank code / account number: whitespace dropped, letters and digits only. */
const bankCodeOf = (v) => {
    const s = str(v, 20);
    if (s && !BANK_FIELD.test(s)) throw httpError(400, "The bank code may use only letters and digits");
    return s;
};
const accountOf = (v) => {
    const s = String(v ?? "").replace(/\s+/g, "").slice(0, 32);
    if (s && !BANK_FIELD.test(s)) throw httpError(400, "The account number may use only letters and digits");
    return s;
};

/** A seller's bank account from raw input; every field may be empty (filled later). */
const bankFields = (input = {}, current = emptyBank()) => {
    const has = (k) => input[k] !== undefined;
    return {
        bankCode: has("bankCode") ? bankCodeOf(input.bankCode) : current.bankCode || "",
        account: has("account") ? accountOf(input.account) : current.account || "",
        holder: has("holder") ? str(input.holder, 64) : current.holder || "",
    };
};

/** A seller's delegates from raw input: [{ id, name }] — a bad or repeated ID is refused. */
const delegatesOf = (list, sellerId) => {
    if (!Array.isArray(list)) throw httpError(400, "delegates must be a list");
    const out = [];
    for (const d of list) {
        const id = idOf(d?.id, "A delegate");
        if (!id) throw httpError(400, "Every delegate needs a Discord ID");
        if (id === sellerId) throw httpError(400, "A seller cannot be their own delegate");
        if (out.some((x) => x.id === id)) throw httpError(400, `Delegate ${id} is listed twice`);
        out.push({ id, name: str(d?.name, 64) });
    }
    if (out.length > MAX_DELEGATES) throw httpError(400, `A seller can have at most ${MAX_DELEGATES} delegates`);
    return out;
};

/**
 * One person acts for one seller only: a delegate is never a seller and never
 * listed under two sellers — otherwise what they add for a supporter would be
 * owed by whichever seller happened to come first.
 */
const checkDelegates = (doc) => {
    const sellerIds = new Set(doc.sellers.map((s) => s.id));
    const owner = new Map();
    for (const s of doc.sellers) {
        for (const d of s.delegates || []) {
            if (sellerIds.has(d.id)) {
                const other = doc.sellers.find((x) => x.id === d.id);
                throw httpError(409, `${d.id} is a seller (${other?.name || d.id}) — a seller cannot be another seller's delegate`);
            }
            if (owner.has(d.id)) throw httpError(409, `${d.name || d.id} already acts for ${owner.get(d.id)} — one delegate, one seller`);
            owner.set(d.id, s.name || s.id);
        }
    }
};

/** Lenient twins for imported data: a bad value is dropped, not refused. */
const soft = (fn, fallback = "") => {
    try {
        return fn();
    } catch {
        return fallback;
    }
};

const findService = (doc, key) => {
    const s = doc.services.find((x) => x.key === String(key || "").toLowerCase());
    if (!s) throw httpError(404, `No service "${key}"`);
    return s;
};
const findProduct = (doc, id) => {
    const p = doc.products.find((x) => x.id === String(id || ""));
    if (!p) throw httpError(404, "Product not found");
    return p;
};
const findSeller = (doc, id) => {
    const s = doc.sellers.find((x) => x.id === String(id || ""));
    if (!s) throw httpError(404, "Seller not found");
    return s;
};

/** Enabled products a service shows — Discord's select limit applies to these. */
const shownIn = (doc, key) => doc.products.filter((p) => p.enabled && p.services.includes(key));

const checkLimit = (doc, keys) => {
    for (const key of keys) {
        if (shownIn(doc, key).length > LIMIT) {
            const s = doc.services.find((x) => x.key === key);
            throw httpError(409, `"${s?.label || key}" would show more than ${LIMIT} products — Discord menus take 25 options, one is "${doc.other.label}"`);
        }
    }
};

const serviceKeys = (doc, list) => {
    const keys = [...new Set((Array.isArray(list) ? list : String(list || "").split(",")).map((k) => String(k).trim().toLowerCase()).filter(Boolean))];
    for (const k of keys) findService(doc, k);
    return keys;
};

const move = (arr, from, to) => {
    const i = Math.max(0, Math.min(arr.length - 1, Math.round(Number(to)) || 0));
    const [x] = arr.splice(from, 1);
    arr.splice(i, 0, x);
};

// ── Reading ──────────────────────────────────────────────────────────────────
//  The composed external shape ArnTo-Shop depends on (functions/ticketMenu.js):
//  services (with a product count the page uses and the shop ignores), the full
//  products list, "Khác", and every seller (now with bank + active added — a
//  superset of the old { id, name, category }, so nothing the shop reads breaks).

const view = (doc = load()) => ({
    owner: doc.owner,
    imported: doc.imported,
    services: doc.services.map((s) => ({ ...s, replies: s.replies || {}, products: shownIn(doc, s.key).length })),
    products: doc.products,
    other: doc.other,
    sellers: doc.sellers,
    updatedAt: doc.updatedAt,
    limit: LIMIT,
    pingVars: PING_VARS,
    replyVars: REPLY_VARS,
    replyBytes: REPLY_BYTES,
});

const get = () => view();

/**
 * The seller `userId` is, or acts for as a delegate; null for anyone else.
 * The panel's Supporters page preselects it as "Owed by"; ArnTo-Shop does the
 * same lookup on the sellers it reads (functions/ticketMenu.js sellerOf) for
 * /supporter-add, /supporter-deduct and /done. Whether the seller is active
 * does not matter — this is about who owes the money, not who sells.
 */
const sellerFor = (userId) => {
    const id = String(userId || "");
    if (!id) return null;
    const { sellers } = load();
    if (sellers.some((s) => s.id === id)) return id;
    return sellers.find((s) => s.delegates.some((d) => d.id === id))?.id || null;
};

/** May this project's key read / change the menus? The first one to import owns them. */
const canAccess = (botId) => {
    const { owner } = load();
    return !owner || owner === botId;
};

// ── Services ─────────────────────────────────────────────────────────────────

const serviceFields = (input, current = {}) => {
    const has = (k) => input[k] !== undefined;
    const label = has("label") ? str(input.label, 100) : current.label;
    if (!label) throw httpError(400, "The service needs a name");
    return {
        label,
        emoji: has("emoji") ? emojiOf(input.emoji, "Emoji") : current.emoji || "",
        description: has("description") ? str(input.description, 100) : current.description || "",
        ping: has("ping") ? str(input.ping, 1500) || defaultPing() : current.ping || defaultPing(),
        category: has("category") ? idOf(input.category, "The category") : current.category || "",
        enabled: has("enabled") ? !!input.enabled : current.enabled ?? true,
    };
};

const createService = (input = {}, opts) =>
    mutate((doc) => {
        const key = str(input.key, 32).toLowerCase();
        if (!SERVICE_KEY.test(key)) throw httpError(400, "The key may only use a-z, 0-9, - and _ (up to 32 characters)");
        if (doc.services.some((s) => s.key === key)) throw httpError(409, `A service already uses the key "${key}"`);
        if (doc.services.filter((s) => s.enabled).length >= 25 && input.enabled !== false) throw httpError(409, "Discord menus take at most 25 services");
        doc.services.push({ key, ...serviceFields(input) });
    }, opts);

const updateService = (key, input = {}, opts) =>
    mutate((doc) => {
        const s = findService(doc, key);
        const next = serviceFields(input, s);
        if (next.enabled && !s.enabled && doc.services.filter((x) => x.enabled).length >= 25) throw httpError(409, "Discord menus take at most 25 services");
        Object.assign(s, next);
    }, opts);

/** The service goes; its products stay, out of that menu. */
const deleteService = (key, opts) =>
    mutate((doc) => {
        const s = findService(doc, key);
        doc.services = doc.services.filter((x) => x !== s);
        for (const p of doc.products) p.services = p.services.filter((k) => k !== s.key);
    }, opts);

const moveService = (key, position, opts) =>
    mutate((doc) => {
        move(doc.services, doc.services.indexOf(findService(doc, key)), position);
    }, opts);

// ── Automatic replies ────────────────────────────────────────────────────────

/**
 * What the shop's account says when a customer picks `productId` (or "other")
 * under this service. An empty text removes the reply; `enabled: false` keeps it
 * for later ("sold out" comes and goes). Fields left out stay as they are.
 */
const setReply = (key, productId, input = {}, opts) =>
    mutate((doc) => {
        const s = findService(doc, key);
        const id = String(productId || "");
        if (id !== OTHER_ID && !findProduct(doc, id).services.includes(s.key)) throw httpError(409, `That product is not in "${s.label}"`);
        const current = s.replies?.[id];
        const text = input.text !== undefined ? String(input.text ?? "").replace(/\r\n/g, "\n").trim() : current?.text || "";
        if (Buffer.byteLength(text, "utf8") > REPLY_BYTES) {
            throw httpError(400, `The reply is too long — at most ${REPLY_BYTES} bytes (about ${Math.floor(REPLY_BYTES / 1.5)} Vietnamese characters)`);
        }
        const { [id]: _old, ...rest } = s.replies || {};
        s.replies = text ? { ...rest, [id]: { text, enabled: input.enabled !== undefined ? !!input.enabled : current?.enabled ?? true } } : rest;
    }, opts);

// ── Products ─────────────────────────────────────────────────────────────────

const productFields = (doc, input, current = {}) => {
    const has = (k) => input[k] !== undefined;
    const name = has("name") ? str(input.name, 100) : current.name;
    if (!name) throw httpError(400, "The product needs a name");
    return {
        name,
        description: has("description") ? str(input.description, 100) : current.description || "",
        emoji: has("emoji") ? emojiOf(input.emoji, "Emoji") : current.emoji || "",
        sellerId: has("sellerId") ? idOf(input.sellerId, "The seller") : current.sellerId || "",
        suffix: (has("suffix") ? suffixOf(input.suffix) : current.suffix) || suffixOf(name),
        services: has("services") ? serviceKeys(doc, input.services) : current.services || [],
        enabled: has("enabled") ? !!input.enabled : current.enabled ?? true,
    };
};

const createProduct = (input = {}, opts) =>
    mutate((doc) => {
        const p = { id: crypto.randomBytes(6).toString("hex"), ...productFields(doc, input) };
        doc.products.push(p);
        checkLimit(doc, p.services);
        return p;
    }, opts);

const updateProduct = (id, input = {}, opts) =>
    mutate((doc) => {
        const p = findProduct(doc, id);
        Object.assign(p, productFields(doc, input, p));
        checkLimit(doc, p.services);
        return p;
    }, opts);

const deleteProduct = (id, opts) =>
    mutate((doc) => {
        const p = findProduct(doc, id);
        doc.products = doc.products.filter((x) => x !== p);
        for (const s of doc.services) if (s.replies) delete s.replies[p.id];
    }, opts);

const moveProduct = (id, position, opts) =>
    mutate((doc) => {
        move(doc.products, doc.products.indexOf(findProduct(doc, id)), position);
    }, opts);

// ── Sellers ──────────────────────────────────────────────────────────────────
//  First-class: id is the seller's Discord ID; name + ticket category as before,
//  plus a bank account for the per-seller payment QR, an active flag, and the
//  delegates — admins who act for the seller (a relative running the shop while
//  the seller is busy). What a delegate adds to / deducts from a supporter's
//  balance is owed by that seller, and, like the seller, a delegate gets no
//  supporter salary on /done. The ledger still records the delegate as "by".

const sellerFields = (input, current = {}, id = current.id) => {
    const has = (k) => input[k] !== undefined;
    return {
        name: has("name") ? str(input.name, 64) : current.name || "",
        category: has("category") ? idOf(input.category, "The seller's category") : current.category || "",
        bank: has("bank") ? bankFields(input.bank || {}, current.bank || emptyBank()) : current.bank ? normalizeBank(current.bank) : emptyBank(),
        active: has("active") ? !!input.active : current.active ?? true,
        // Omitted = kept: the shop's /menu and older pages do not know about delegates.
        delegates: has("delegates") ? delegatesOf(input.delegates, id) : normalizeDelegates(current.delegates, id),
    };
};

const sellerRecord = (id, f) => ({ id, name: f.name || id, bank: f.bank, category: f.category, active: f.active, delegates: f.delegates });

const createSeller = (input = {}, opts) =>
    mutate((doc) => {
        const id = idOf(input.id, "The seller");
        if (!id) throw httpError(400, "The seller needs a Discord ID");
        if (doc.sellers.some((s) => s.id === id)) throw httpError(409, `A seller already uses the ID ${id}`);
        const seller = sellerRecord(id, sellerFields(input, {}, id));
        doc.sellers.push(seller);
        checkDelegates(doc);
        return seller;
    }, opts);

const updateSeller = (id, input = {}, opts) =>
    mutate((doc) => {
        const s = findSeller(doc, id);
        Object.assign(s, sellerRecord(s.id, sellerFields(input, s)));
        checkDelegates(doc);
        return s;
    }, opts);

const deleteSeller = (id, opts) =>
    mutate((doc) => {
        const s = findSeller(doc, id);
        doc.sellers = doc.sellers.filter((x) => x !== s);
    }, opts);

// ── "Khác" and sellers (bulk) ─────────────────────────────────────────────────

const updateSettings = ({ other, sellers } = {}, opts) =>
    mutate((doc) => {
        if (other) {
            const o = { ...doc.other, ...other };
            doc.other = {
                enabled: !!o.enabled,
                label: str(o.label, 100) || DEFAULT_OTHER.label,
                description: str(o.description, 100),
                emoji: emojiOf(o.emoji, "Emoji"),
                sellerId: idOf(o.sellerId, "The seller"),
                suffix: suffixOf(o.suffix) || DEFAULT_OTHER.suffix,
            };
        }
        if (sellers) {
            // A full replace, but bank + active + delegates are kept from the
            // existing seller when the caller omits them — a client that does not
            // know about them (the old page, the shop) must not wipe them on a save.
            if (!Array.isArray(sellers)) throw httpError(400, "sellers must be a list");
            const existing = new Map(doc.sellers.map((s) => [s.id, s]));
            const seen = new Set();
            doc.sellers = sellers.map((s) => {
                const id = idOf(s.id, "A seller");
                if (!id) throw httpError(400, "Every seller needs a Discord ID");
                if (seen.has(id)) throw httpError(400, `Seller ${id} is listed twice`);
                seen.add(id);
                return sellerRecord(id, sellerFields(s, existing.get(id) || {}, id));
            });
            checkDelegates(doc);
        }
    }, opts);

// ── Seeding from the shop's old menus ────────────────────────────────────────

/**
 * Once: the shop's built-in services, its old local products (one row per
 * product AND service — merged back into one product here), "Khác" and the
 * sellers with their categories. Services and products already made on the
 * page are kept; the caller becomes the owner. Imported sellers start with
 * empty bank fields (filled on the Sellers page later) and active = true.
 * → { imported: bool, services, products } (counts added)
 */
const importFrom = (owner, { services = [], legacyProducts = [], other, sellers = [] } = {}) =>
    mutate(
        (doc) => {
            if (doc.imported) return { imported: false, services: 0, products: 0 };
            if (!doc.owner) doc.owner = owner || null;
            let addedServices = 0;
            for (const s of Array.isArray(services) ? services : []) {
                const key = str(s.key, 32).toLowerCase();
                if (!SERVICE_KEY.test(key) || doc.services.some((x) => x.key === key)) continue;
                doc.services.push({
                    key,
                    label: str(s.label, 100) || key,
                    emoji: soft(() => emojiOf(s.emoji, "")),
                    description: str(s.description, 100),
                    ping: str(s.ping, 1500) || defaultPing(),
                    category: soft(() => idOf(s.category, "")),
                    enabled: s.enabled !== false,
                });
                addedServices++;
            }

            const merged = new Map();
            for (const r of Array.isArray(legacyProducts) ? legacyProducts : []) {
                const name = str(r.name, 100);
                if (!name) continue;
                const fields = {
                    name,
                    description: str(r.description, 100),
                    emoji: soft(() => emojiOf(r.emoji, "")),
                    sellerId: soft(() => idOf(r.sellerId, "")),
                    suffix: suffixOf(r.ticketPrefixName ?? r.suffix) || suffixOf(name),
                };
                const id = JSON.stringify(fields);
                if (!merged.has(id)) merged.set(id, { ...fields, services: [] });
                const key = str(r.type, 32).toLowerCase();
                const p = merged.get(id);
                if (doc.services.some((s) => s.key === key) && !p.services.includes(key)) p.services.push(key);
            }
            for (const p of merged.values()) {
                // Over Discord's limit: kept, but off, rather than breaking the menu.
                const enabled = p.services.every((k) => shownIn(doc, k).length < LIMIT);
                doc.products.push({ id: crypto.randomBytes(6).toString("hex"), ...p, enabled });
            }

            if (other && JSON.stringify(doc.other) === JSON.stringify(DEFAULT_OTHER)) {
                doc.other = {
                    enabled: other.enabled !== false,
                    label: str(other.label, 100) || DEFAULT_OTHER.label,
                    description: str(other.description, 100),
                    emoji: soft(() => emojiOf(other.emoji, "")),
                    sellerId: soft(() => idOf(other.sellerId, "")),
                    suffix: suffixOf(other.suffix) || DEFAULT_OTHER.suffix,
                };
            }
            if (!doc.sellers.length) {
                doc.sellers = (Array.isArray(sellers) ? sellers : [])
                    .filter((s) => SNOWFLAKE.test(String(s.id || "")))
                    .map((s) => ({ id: String(s.id), name: str(s.name, 64) || String(s.id), bank: emptyBank(), category: soft(() => idOf(s.category, "")), active: true, delegates: [] }));
            }
            doc.imported = true;
            return { imported: true, services: addedServices, products: merged.size };
        },
        { notify: false },
    );

module.exports = {
    KV,
    KV_PRODUCTS,
    KV_SELLERS,
    REFRESH,
    LIMIT,
    get,
    sellerFor,
    canAccess,
    createService,
    updateService,
    deleteService,
    moveService,
    setReply,
    createProduct,
    updateProduct,
    deleteProduct,
    moveProduct,
    createSeller,
    updateSeller,
    deleteSeller,
    updateSettings,
    importFrom,
};
