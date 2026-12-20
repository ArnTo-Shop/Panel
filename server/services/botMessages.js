const crypto = require("crypto");
const sharedStore = require("./sharedStore");
const discordBus = require("./discordBus");
const panelLog = require("./panelLog");
const lifecycle = require("./lifecycle");
const imageLinks = require("./imageLinks");

// ─────────────────────────────────────────────────────────────────────────────
//  Messages — compose a message Discohook-style on the panel, pick a channel,
//  and ArnTo-assistant posts it as itself.
//
//    message.targets   the server map: text channels (what the bot may do in
//                      each, their permission overwrites) and roles (with their
//                      permissions) — loaded once a day, or with Reload
//    message.send      post { content, embeds, link buttons } in a channel
//    message.edit      change a message the bot sent (here or anywhere)
//    message.delete    delete one
//    message.fetch     read a message by its link, to edit it or copy it
//    message.images    no command: announced by a bot that attaches pictures
//                      from links (`images` in send / edit, the message's files
//                      in fetch) — an older one would post the text without them
//    message.files     no command: announced by a bot that fetches the files
//                      uploaded (or pasted) on the page — see Uploaded files below
//
//  The server map is ONE copy for everyone, kept in shared.sqlite. The panel
//  asks the bot for it once a day, and when someone presses Reload — at most
//  once every 10 minutes for all of them (the user's rule). Opening the page
//  never asks the bot: it reads the map.
//
//  Staff (not the owner) post only in the staff server — the one set under
//  Panel Settings → Access, ArnTo Shop by default — and only in the channels
//  their OWN Discord account can see AND post in there (View Channel + Send
//  Messages — a read-only channel does not count). The panel works that out
//  with Discord's own formula from the map and the person's roles, which
//  staffService reads with their Discord login (at login, then every 10
//  minutes). It refuses any other channel, and the bot checks it again, live,
//  on every send / edit / delete / read that carries `viewer` — so a map that
//  is a few hours old can hide a channel, never open one. Their Sent list
//  shows those channels only.
//
//  Pings: the page says per message whether @everyone / @here, roles and
//  members may ping (allowedMentions on the bot's side — the assistant's own
//  client default leaves roles out). A role that is not mentionable, and
//  @everyone, also need Mention Everyone in that channel; the bot reports when
//  a ping could not happen.
//
//  A send carries `notAfter`: a bot that sees the command later than that (it
//  was down, the bus was slow) refuses it instead of posting an announcement
//  hours late. A send whose answer has not come back yet stays "pending" in
//  Sent and settles from the bus outbox when it does.
//
//  The panel checks every message against Discord's limits before anything
//  goes on the bus, so a mistake is reported at once, not after a round trip.
//  Storage: data/shared.sqlite — bot_messages (what was sent, kept 3 days
//  after it was last sent / edited / deleted) and message_drafts (saved messages).
// ─────────────────────────────────────────────────────────────────────────────

const CMD = {
    targets: "message.targets",
    send: "message.send",
    edit: "message.edit",
    remove: "message.delete",
    fetch: "message.fetch",
    images: "message.images",
    files: "message.files",
};
const SNOWFLAKE = /^\d{17,20}$/;
const LIMIT = {
    content: 2000,
    embeds: 10,
    embedTotal: 6000,
    title: 256,
    description: 4096,
    fields: 25,
    fieldName: 256,
    fieldValue: 1024,
    footer: 2048,
    author: 256,
    rows: 5,
    buttons: 5,
    label: 80,
    url: 2048,
};
const SEND_WINDOW_MS = 10 * 60_000; // a bot seeing a command later than this refuses it
const MAP = "__messages.map"; // kv: { at, bot, data: { format, bot, guilds } }
const MAP_TRIED = "__messages.mapTried"; // kv: when the bot was last asked (daily or Reload)
const MAP_EVERY_MS = 24 * 60 * 60_000;
const RELOAD_EVERY_MS = 10 * 60_000;
const MAP_CHECK_MS = 10 * 60_000;
const MAP_RETRY_MS = 60 * 60_000; // a failed daily load, while an older map still serves
const SENT_KEEP_MS = 3 * 86_400_000; // Sent keeps 3 days (the user's rule)
const SENT_LIST_MAX = 500;
const MAX_DRAFTS = 200;
const MAX_DRAFT_BYTES = 64 * 1024;
const SUPPRESS_NOTIFICATIONS = 1 << 12;
const FILES_MAX = imageLinks.MAX_IMAGES; // Discord's files per message, uploads and links together
const FILES_BYTES = imageLinks.MAX_BYTES;
const FILE_KEEP_MS = SEND_WINDOW_MS + 60_000; // past that the bot refuses the command anyway

const httpError = (status, message, extra) => Object.assign(new Error(message), { status }, extra);
const bad = (message) => httpError(400, message);

// ── Storage ──────────────────────────────────────────────────────────────────

let made = null;
const conn = () => {
    const c = sharedStore.raw();
    if (made === c) return c;
    c.exec(`
        CREATE TABLE IF NOT EXISTS bot_messages (
            id TEXT PRIMARY KEY,
            status TEXT NOT NULL,              -- pending | sent | failed | deleted
            guild_id TEXT,
            guild_name TEXT,
            channel_id TEXT NOT NULL,
            channel_name TEXT,
            message_id TEXT,                   -- null until the bot answers
            payload TEXT NOT NULL,             -- the message as last sent / edited (Discord API shape)
            options TEXT,                      -- { mentions, silent, publish }
            bus_id TEXT,                       -- the send command, for one whose answer is late
            error TEXT,
            sent_by TEXT,                      -- { kind, id, tag } — null: sent outside the panel
            sent_at INTEGER NOT NULL,
            edited_by TEXT,
            edited_at INTEGER,
            deleted_by TEXT,
            deleted_at INTEGER
        );
        CREATE UNIQUE INDEX IF NOT EXISTS bot_messages_by_message ON bot_messages(message_id);
        CREATE INDEX IF NOT EXISTS bot_messages_by_time ON bot_messages(sent_at);
        CREATE TABLE IF NOT EXISTS message_drafts (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            payload TEXT NOT NULL,             -- the editor's message, as it was saved
            options TEXT,                      -- { guildId, channelId, mentions, silent, publish }
            created_by TEXT,
            created_at INTEGER NOT NULL,
            updated_by TEXT,
            updated_at INTEGER NOT NULL
        );
    `);
    made = c;
    return c;
};

const json = (v) => (v == null ? null : JSON.stringify(v));
const parse = (s) => {
    if (s == null) return null;
    try {
        return JSON.parse(s);
    } catch {
        return null;
    }
};

const rowToSent = (r) =>
    r && {
        id: r.id,
        status: r.status,
        guildId: r.guild_id,
        guildName: r.guild_name,
        channelId: r.channel_id,
        channelName: r.channel_name,
        messageId: r.message_id,
        url: r.message_id && r.guild_id ? `https://discord.com/channels/${r.guild_id}/${r.channel_id}/${r.message_id}` : null,
        message: parse(r.payload),
        options: parse(r.options) || {},
        error: r.error,
        sentBy: parse(r.sent_by),
        sentAt: r.sent_at,
        editedBy: parse(r.edited_by),
        editedAt: r.edited_at,
        deletedBy: parse(r.deleted_by),
        deletedAt: r.deleted_at,
    };

const rowToDraft = (r) =>
    r && {
        id: r.id,
        name: r.name,
        message: parse(r.payload),
        options: parse(r.options) || {},
        createdBy: parse(r.created_by),
        createdAt: r.created_at,
        updatedBy: parse(r.updated_by),
        updatedAt: r.updated_at,
    };

// ── Who did it ───────────────────────────────────────────────────────────────

/** req.auth (middleware/auth.js) → { kind, id, tag } for the history and the panel log. */
const actorOf = (auth) =>
    auth?.kind === "staff"
        ? { kind: "staff", id: auth.staff.userId, tag: auth.staff.userTag || null }
        : { kind: "owner", id: null, tag: auth?.username || "owner" };

const actorText = (a) => (a?.kind === "staff" ? `**${a.tag || a.id}**` : "Owner");

/**
 * Whose eyes the bot checks a channel with: staff → { userId, guildId } (the
 * staff server from Panel Settings → Access), the owner → null (anywhere).
 */
const viewerOf = (auth) => {
    if (auth?.kind !== "staff") return null;
    return { userId: String(auth.staff.userId), guildId: String(require("./staffService").getSettings().guildId) };
};

// ── Checking a message ───────────────────────────────────────────────────────

const has = (v) => typeof v === "string" && v.trim().length > 0;

const text = (v, max, what) => {
    if (v == null || v === "") return undefined;
    const s = String(v);
    if (!s.trim()) return undefined;
    if (s.length > max) throw bad(`${what} is ${s.length} characters — Discord allows ${max}`);
    return s;
};

const url = (v, what, { schemes = ["http", "https"] } = {}) => {
    if (v == null || String(v).trim() === "") return undefined;
    const s = String(v).trim();
    if (s.length > LIMIT.url) throw bad(`${what} is too long`);
    let u;
    try {
        u = new URL(s);
    } catch {
        throw bad(`${what} is not a link: "${s.slice(0, 80)}"`);
    }
    if (!schemes.includes(u.protocol.replace(/:$/, ""))) throw bad(`${what} must start with ${schemes.map((x) => `${x}://`).join(" or ")}`);
    return s;
};

/** #rrggbb, rrggbb or a number → 0…0xffffff, or undefined. */
const color = (v, what) => {
    if (v == null || v === "") return undefined;
    if (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 0xffffff) return v;
    const m = /^#?([0-9a-f]{6})$/i.exec(String(v).trim());
    if (!m) throw bad(`${what}: "${v}" is not a colour (use #rrggbb)`);
    return parseInt(m[1], 16);
};

const timestamp = (v, what) => {
    if (v == null || v === "" || v === false) return undefined;
    const d = new Date(typeof v === "number" ? v : String(v));
    if (Number.isNaN(d.getTime())) throw bad(`${what}: "${v}" is not a date`);
    return d.toISOString();
};

/** "😀", "<:name:id>", "<a:name:id>", "name:id", an id, or { id, name, animated } → Discord's emoji object. */
const emoji = (v, what) => {
    if (v == null || v === "") return undefined;
    if (typeof v === "object") {
        if (v.id && SNOWFLAKE.test(String(v.id))) return { id: String(v.id), name: v.name || undefined, animated: !!v.animated || undefined };
        if (has(v.name)) return { name: v.name.trim() };
        return undefined;
    }
    const s = String(v).trim();
    if (!s) return undefined;
    const custom = /^<(a?):([\w~]{1,32}):(\d{17,20})>$/.exec(s) || /^()([\w~]{1,32}):(\d{17,20})$/.exec(s);
    if (custom) return { id: custom[3], name: custom[2], animated: custom[1] ? true : undefined };
    if (SNOWFLAKE.test(s)) return { id: s };
    if (s.length > 32) throw bad(`${what}: "${s.slice(0, 20)}…" is not an emoji`);
    return { name: s };
};

// An embed's pictures may also name a file sent with the message (webhooks: attachment://name.png).
const PICTURE = { schemes: ["http", "https"] };
const PICTURE_OR_FILE = { schemes: ["http", "https", "attachment"] };

const embedOf = (e, n, { attachments = false } = {}) => {
    if (!e || typeof e !== "object") throw bad(`Embed ${n} is not an embed`);
    const what = (x) => `Embed ${n} · ${x}`;
    const pic = attachments ? PICTURE_OR_FILE : PICTURE;
    const out = {
        title: text(e.title, LIMIT.title, what("title")),
        description: text(e.description, LIMIT.description, what("description")),
        url: url(e.url, what("title link")),
        color: color(e.color, what("colour")),
        timestamp: timestamp(e.timestamp, what("time")),
    };
    const authorName = text(e.author?.name, LIMIT.author, what("author"));
    if (authorName) out.author = { name: authorName, url: url(e.author.url, what("author link")), icon_url: url(e.author.icon_url, what("author icon"), pic) };
    else if (has(e.author?.url) || has(e.author?.icon_url)) throw bad(`${what("author")}: a link or icon needs the author's name too`);
    const footerText = text(e.footer?.text, LIMIT.footer, what("footer"));
    if (footerText) out.footer = { text: footerText, icon_url: url(e.footer.icon_url, what("footer icon"), pic) };
    else if (has(e.footer?.icon_url)) throw bad(`${what("footer")}: an icon needs footer text too`);
    const image = url(e.image?.url ?? (typeof e.image === "string" ? e.image : undefined), what("image"), pic);
    if (image) out.image = { url: image };
    const thumb = url(e.thumbnail?.url ?? (typeof e.thumbnail === "string" ? e.thumbnail : undefined), what("thumbnail"), pic);
    if (thumb) out.thumbnail = { url: thumb };

    const fields = Array.isArray(e.fields) ? e.fields : [];
    if (fields.length > LIMIT.fields) throw bad(`Embed ${n} has ${fields.length} fields — Discord allows ${LIMIT.fields}`);
    const list = [];
    fields.forEach((f, i) => {
        const name = text(f?.name, LIMIT.fieldName, what(`field ${i + 1} name`));
        const value = text(f?.value, LIMIT.fieldValue, what(`field ${i + 1} value`));
        if (!name && !value) return; // a row left empty in the editor
        if (!name || !value) throw bad(`${what(`field ${i + 1}`)} needs both a name and a value`);
        list.push({ name, value, inline: !!f.inline });
    });
    if (list.length) out.fields = list;

    for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
    for (const k of ["author", "footer"]) if (out[k]) for (const kk of Object.keys(out[k])) if (out[k][kk] === undefined) delete out[k][kk];
    const visible = out.title || out.description || out.author || out.footer || out.image || out.thumbnail || out.fields;
    if (!visible) throw bad(`Embed ${n} is empty — give it a title, a description, a field or an image, or remove it`);
    return out;
};

const embedChars = (e) =>
    (e.title?.length || 0) +
    (e.description?.length || 0) +
    (e.author?.name?.length || 0) +
    (e.footer?.text?.length || 0) +
    (e.fields || []).reduce((n, f) => n + f.name.length + f.value.length, 0);

/** Rows of link buttons: [{ type: 1, components: [...] }] or plain arrays of buttons. */
const componentsOf = (rows) => {
    if (!Array.isArray(rows)) throw bad("Buttons must be a list of rows");
    const out = [];
    rows.forEach((row, r) => {
        const items = Array.isArray(row) ? row : Array.isArray(row?.components) ? row.components : null;
        if (!items) throw bad(`Button row ${r + 1} is not a row`);
        if (!items.length) return;
        if (items.length > LIMIT.buttons) throw bad(`Button row ${r + 1} has ${items.length} buttons — Discord allows ${LIMIT.buttons}`);
        const buttons = items.map((b, k) => {
            const what = `Button ${k + 1} in row ${r + 1}`;
            if (b?.type != null && b.type !== 2) throw bad(`${what}: only link buttons can be sent from the panel`);
            if (b?.style != null && b.style !== 5 && b.style !== "link" && b.style !== "Link") throw bad(`${what}: only link buttons can be sent from the panel`);
            if (b?.custom_id) throw bad(`${what}: only link buttons can be sent from the panel`);
            const target = url(b?.url, `${what} link`, { schemes: ["http", "https", "discord"] });
            if (!target) throw bad(`${what} needs a link`);
            const label = text(b.label, LIMIT.label, `${what} label`);
            const em = emoji(b.emoji, `${what} emoji`);
            if (!label && !em) throw bad(`${what} needs a label or an emoji`);
            const btn = { type: 2, style: 5, url: target };
            if (label) btn.label = label;
            if (em) btn.emoji = Object.fromEntries(Object.entries(em).filter(([, v]) => v !== undefined));
            if (b.disabled) btn.disabled = true;
            return btn;
        });
        out.push({ type: 1, components: buttons });
    });
    if (out.length > LIMIT.rows) throw bad(`${out.length} button rows — Discord allows ${LIMIT.rows}`);
    return out;
};

/**
 * The editor's message → exactly what Discord takes: { content?, embeds, components },
 * plus `images` ([{ url, name }], pictures to attach from their links) when it has any.
 * Throws 400 with the first thing Discord would refuse. `components: null` (an
 * edit only) means "leave the message's buttons as they are" — used for a
 * message whose buttons run the bot's own features.
 * Webhooks: `attachments` lets embed pictures name a sent file (attachment://…).
 * A message with `files` (uploaded, or kept on an edit) or images may have no
 * text or embed at all.
 */
const normalizeMessage = (input, { edit = false, attachments = false, files = 0 } = {}) => {
    if (!input || typeof input !== "object") throw bad("No message");
    const content = text(input.content, LIMIT.content, "The content");
    const embedsIn = input.embeds == null ? [] : input.embeds;
    if (!Array.isArray(embedsIn)) throw bad("Embeds must be a list");
    if (embedsIn.length > LIMIT.embeds) throw bad(`${embedsIn.length} embeds — Discord allows ${LIMIT.embeds}`);
    const embeds = embedsIn.map((e, i) => embedOf(e, i + 1, { attachments }));
    const total = embeds.reduce((n, e) => n + embedChars(e), 0);
    if (total > LIMIT.embedTotal) throw bad(`The embeds hold ${total} characters together — Discord allows ${LIMIT.embedTotal}`);
    const keep = edit && input.components === null;
    const components = keep ? null : componentsOf(input.components == null ? [] : input.components);
    const images = imageLinks.imagesOf(input.images);
    if (!content && !embeds.length && !files && !images.length) throw bad("The message is empty — write some content, add an embed or an image");
    return { ...(content ? { content } : {}), embeds, components, ...(images.length ? { images } : {}) };
};

const bool = (v, dflt) => (v == null ? dflt : v === true || v === "true" || v === 1);

/** Who may be pinged, and how the message goes out. Pings are allowed unless switched off. */
const normalizeOptions = (o = {}) => ({
    mentions: {
        everyone: bool(o.mentions?.everyone, true),
        roles: bool(o.mentions?.roles, true),
        users: bool(o.mentions?.users, true),
    },
    silent: bool(o.silent, false),
    publish: bool(o.publish, false),
});

/** What the message pings, read from its content (embeds never ping). */
const pingsOf = (content = "") => ({
    everyone: /@everyone/.test(content),
    here: /@here/.test(content),
    roles: [...new Set([...String(content).matchAll(/<@&(\d{17,20})>/g)].map((m) => m[1]))],
    users: [...new Set([...String(content).matchAll(/<@!?(\d{17,20})>/g)].map((m) => m[1]))],
});

// ── The bot ──────────────────────────────────────────────────────────────────

const handler = (cmd) => {
    const bot = discordBus.handlerOf(cmd);
    if (!bot) throw httpError(503, `No bot has announced "${cmd}" — update ArnTo-assistant (Pull & Update) and restart it`);
    if (!discordBus.status().ready) throw httpError(503, "The panel's Discord bus is not ready — try again in a moment");
    return bot;
};

/** Pictures go only to a bot that attaches them — an older one would post the text alone. */
const needImages = (bot, msg) => {
    if (msg.images && !discordBus.canHandle(bot, CMD.images)) {
        throw httpError(503, "ArnTo-assistant cannot attach images yet — update it (Pull & Update) and restart it, or remove the images");
    }
};

// ── Uploaded files ───────────────────────────────────────────────────────────
// Files uploaded or pasted on the page cannot ride the bus: the command would
// keep their bytes in shared.sqlite's outbox and in every backup, and the
// panel's bot uploads at most 10 MB into #api. They wait here, in memory, and
// the command carries only { id, name, size }; the bot fetches each one over
// its node's gateway with its own key (GET /api/external/messages/files/:id —
// bot → panel, never the other way). Only the bot the command went to may read
// one. A file goes once the bot has answered, or once the command's deadline
// has passed (a bot that sees it later refuses it) — a slow answer keeps them.

const waiting = new Map(); // id → { bot, name, type, buffer, size }

/** multer's files + the names the page gave them (multer reads names as latin1) → checked files. */
const uploadsOf = (files = [], names = []) => {
    if (files.length > FILES_MAX) throw bad(`${files.length} files — Discord allows ${FILES_MAX} per message`);
    const total = files.reduce((n, f) => n + (f.size || f.buffer?.length || 0), 0);
    if (total > FILES_BYTES) throw bad(`The files are ${(total / 1048576).toFixed(1)} MB together — at most ${FILES_BYTES / 1048576} MB`);
    return files.map((f, i) => ({ name: imageLinks.fileName(names?.[i]?.name || names?.[i] || f.originalname, i), type: f.mimetype || null, buffer: f.buffer, size: f.size || f.buffer?.length || 0 }));
};

const needFiles = (bot, n) => {
    if (n && !discordBus.canHandle(bot, CMD.files)) {
        throw httpError(503, "ArnTo-assistant cannot take uploaded files yet — update it (Pull & Update) and restart it, or add the pictures by link");
    }
};

/** Keep the files for `bot` → what the command carries. */
const hold = (bot, files) =>
    files.map((f) => {
        const id = crypto.randomUUID();
        waiting.set(id, { bot, ...f });
        setTimeout(() => waiting.delete(id), FILE_KEEP_MS).unref?.();
        return { id, name: f.name, size: f.size };
    });
const letGo = (refs) => refs.forEach((r) => waiting.delete(r.id));

/** The bot's GET: one of the files held for it. */
const fileFor = (id, botId) => {
    const f = waiting.get(String(id || ""));
    if (!f || !botId || f.bot !== botId) throw httpError(404, "That file is no longer waiting — send the message again from the panel");
    return f;
};

const filesTotal = (n) => {
    if (n > FILES_MAX) throw bad(`${n} files — Discord allows ${FILES_MAX} per message`);
};

const status = async (auth) => {
    const bot = discordBus.handlerOf(CMD.send);
    let botName = null;
    if (bot) {
        try {
            botName = (await require("../db").findOne("bots", { _id: bot }))?.name || null;
        } catch {
            /* the name is cosmetic */
        }
    }
    return {
        busReady: !!discordBus.status().ready,
        bot,
        botName,
        can: Object.fromEntries(Object.entries(CMD).map(([k, cmd]) => [k, !!bot && discordBus.canHandle(bot, cmd)])),
        limits: LIMIT,
        scope: viewerOf(auth) ? "staff" : "all",
    };
};

// ── The server map ───────────────────────────────────────────────────────────

const kvGet = (name) => {
    const r = conn().prepare("SELECT value FROM kv WHERE name = ?").get(name);
    return r ? JSON.parse(r.value) : null;
};
const kvSet = (name, value) => conn().prepare("INSERT OR REPLACE INTO kv (name, value) VALUES (?, ?)").run(name, JSON.stringify(value));

const getMap = () => kvGet(MAP);
const reloadAt = () => (kvGet(MAP_TRIED) || 0) + RELOAD_EVERY_MS;

let loading = null;

/**
 * Ask the bot for the map. `manual` (the Reload button) waits RELOAD_EVERY_MS
 * after the last time the bot was asked, by anyone or by the daily load.
 */
const loadMap = async ({ manual = false } = {}) => {
    if (loading) return loading;
    if (manual && Date.now() < reloadAt()) {
        const min = Math.ceil((reloadAt() - Date.now()) / 60_000);
        throw httpError(429, `The channel list was just loaded — it can be reloaded again in ${min} minute${min === 1 ? "" : "s"}`);
    }
    const bot = handler(CMD.targets);
    kvSet(MAP_TRIED, Date.now());
    loading = discordBus
        .request(bot, CMD.targets, {}, { timeoutMs: 25_000 })
        .then((data) => {
            const map = { at: Date.now(), bot, data: { format: Number(data?.format) || 1, bot: data?.bot || null, guilds: Array.isArray(data?.guilds) ? data.guilds : [] } };
            kvSet(MAP, map);
            return map;
        })
        .finally(() => {
            loading = null;
        });
    return loading;
};

/** Once a day (and on the first start, when there is no map yet). A failed try waits before the next. */
const dailyTick = async () => {
    if (!discordBus.handlerOf(CMD.targets) || !discordBus.status().ready) return;
    const map = getMap();
    if (map && Date.now() - map.at < MAP_EVERY_MS) return;
    const tried = kvGet(MAP_TRIED) || 0;
    if (tried > (map?.at || 0) && Date.now() - tried < (map ? MAP_RETRY_MS : RELOAD_EVERY_MS)) return;
    try {
        await loadMap();
        console.log("[Messages] Server map loaded from the bot");
    } catch (err) {
        console.warn(`[Messages] Server map not loaded: ${err.message}`);
    }
};

const tick = () => {
    try {
        prune();
    } catch (err) {
        console.warn(`[Messages] Old Sent rows not removed: ${err.message}`);
    }
    return dailyTick().catch(() => {});
};

const start = () => {
    conn();
    setTimeout(lifecycle.guard(tick), 60_000); // the bus needs a moment after a start
    setInterval(lifecycle.guard(tick), MAP_CHECK_MS);
};

// Discord's permission formula — the same one the bot's discord.js applies.
const ALL_PERMS = (1n << 64n) - 1n;
const ADMINISTRATOR = 1n << 3n;
const VIEW_CHANNEL = 1n << 10n;
const SEND_MESSAGES = 1n << 11n;
const POST = VIEW_CHANNEL | SEND_MESSAGES;
const big = (v) => {
    try {
        return BigInt(v || 0);
    } catch {
        return 0n;
    }
};

/**
 * What a member may do in a channel: @everyone + their roles, Administrator
 * or owning the server = everything; then the channel's overwrites — the
 * @everyone one, all of their roles' together, their own last.
 */
const permissionsIn = (guild, channel, userId, roleIds) => {
    if (guild.ownerId && guild.ownerId === userId) return ALL_PERMS;
    const mine = new Set(roleIds);
    let p = big(guild.everyone);
    for (const r of guild.roles || []) if (mine.has(r.id)) p |= big(r.permissions);
    if (p & ADMINISTRATOR) return ALL_PERMS;
    const ow = channel.overwrites || [];
    const everyone = ow.find((o) => o.id === guild.id);
    if (everyone) p = (p & ~big(everyone.deny)) | big(everyone.allow);
    let allow = 0n;
    let deny = 0n;
    for (const o of ow) {
        if (o.type === 0 && o.id !== guild.id && mine.has(o.id)) {
            allow |= big(o.allow);
            deny |= big(o.deny);
        }
    }
    p = (p & ~deny) | allow;
    const own = ow.find((o) => o.type === 1 && o.id === userId);
    if (own) p = (p & ~big(own.deny)) | big(own.allow);
    return p;
};
const canPost = (p) => (p & POST) === POST;

/** What the page gets of a server: no overwrites or permission numbers. */
const publicGuild = (g, channels = g.channels) => ({
    id: g.id,
    name: g.name,
    icon: g.icon || null,
    bus: !!g.bus,
    channels: (channels || []).map(({ overwrites, ...c }) => c),
    roles: (g.roles || []).map(({ permissions, ...r }) => r),
});

/**
 * The staff server's channels a staff member may use, from the map and their
 * roles → { guild, viewer } (viewer.found false with a reason when there are none).
 */
const staffView = (map, viewer) => {
    const g = map.data.guilds.find((x) => x.id === viewer.guildId);
    if (!g) return { guild: null, viewer: { ...viewer, found: false, reason: "no_server" } };
    const r = require("./staffService").rolesOf(viewer.userId);
    if (!r) return { guild: null, viewer: { ...viewer, guildName: g.name, found: false, reason: "no_roles" } };
    const channels = (g.channels || []).filter((c) => canPost(permissionsIn(g, c, viewer.userId, r.roles || [])));
    return { guild: { ...g, channels }, viewer: { ...viewer, guildName: g.name, found: true, rolesAt: r.at } };
};

const WHY = {
    no_map: "The channel list has not been loaded yet — press Reload",
    no_server: "The bot is not in the shop's server",
    no_roles: "The panel has not read your Discord roles yet — sign out and in again, or wait a few minutes",
    old_bot: "ArnTo-assistant does not send channel permissions yet — update it (Pull & Update) and restart it, then press Reload",
};

/**
 * The page's channel picker and role list, from the map (never from the bot):
 * every server for the owner; for staff the staff server's channels they may
 * use. Plus when the map was loaded and when Reload is allowed again.
 */
const targets = async ({ auth } = {}) => {
    const map = getMap();
    const meta = { loadedAt: map?.at || null, reloadAt: reloadAt(), loading: !!loading };
    const viewer = viewerOf(auth);
    if (!map) return { bot: null, guilds: [], ...meta, ...(viewer ? { viewer: { ...viewer, found: false, reason: "no_map", why: WHY.no_map } } : {}) };
    if (!viewer) return { bot: map.data.bot, guilds: map.data.guilds.map((g) => publicGuild(g)), ...meta };
    if (map.data.format < 2) return { bot: map.data.bot, guilds: [], ...meta, viewer: { ...viewer, found: false, reason: "old_bot", why: WHY.old_bot } };
    const v = staffView(map, viewer);
    return { bot: map.data.bot, guilds: v.guild ? [publicGuild(v.guild)] : [], ...meta, viewer: { ...v.viewer, ...(v.viewer.found ? {} : { why: WHY[v.viewer.reason] }) } };
};

/** Reload (the page's button): ask the bot now, unless it was asked less than 10 minutes ago. */
const reload = async (auth) => {
    await loadMap({ manual: true });
    return targets({ auth });
};

/** Staff: the ids of the channels they may use (a Set); the owner: null (all). */
const allowedFor = async (auth) => {
    const viewer = viewerOf(auth);
    if (!viewer) return null;
    const t = await targets({ auth });
    if (!t.viewer?.found) throw httpError(t.viewer?.reason === "no_map" || t.viewer?.reason === "old_bot" ? 503 : 403, t.viewer?.why || "You cannot post from here");
    return new Set(t.guilds.flatMap((g) => g.channels.map((c) => c.id)));
};

/** Refuse a channel staff cannot post in; → the viewer to hand the bot (null for the owner). */
const checkChannel = async (auth, channelId) => {
    const allowed = await allowedFor(auth);
    if (allowed && !allowed.has(String(channelId))) {
        throw httpError(403, "You can only use the channels you can see and post in yourself in the shop's server on Discord");
    }
    return viewerOf(auth);
};

/** Channel name / server name from the map, when the bot's answer has none. */
const placeOf = (channelId) => {
    for (const g of getMap()?.data?.guilds || []) {
        const c = (g.channels || []).find((x) => x.id === channelId);
        if (c) return { guildId: g.id, guildName: g.name, channelName: c.name };
    }
    return {};
};

// ── History ──────────────────────────────────────────────────────────────────

const getRow = (id) => conn().prepare("SELECT * FROM bot_messages WHERE id = ?").get(String(id));
const byMessage = (messageId) => conn().prepare("SELECT * FROM bot_messages WHERE message_id = ?").get(String(messageId));

/**
 * Sent keeps 3 days: a row goes once it was last sent, edited or deleted longer
 * ago than that — so an old message opened by its link and edited today stays.
 */
const prune = () =>
    conn()
        .prepare("DELETE FROM bot_messages WHERE MAX(sent_at, COALESCE(edited_at, 0), COALESCE(deleted_at, 0)) < ?")
        .run(Date.now() - SENT_KEEP_MS);

/** A send that was still waiting for the bot: take its answer from the bus outbox once there is one. */
const settle = (r) => {
    if (r.status !== "pending" || !r.bus_id) return r;
    const b = discordBus.get(r.bus_id);
    if (!b || (b.status !== "done" && b.status !== "failed")) return r;
    if (b.status === "failed") {
        conn().prepare("UPDATE bot_messages SET status = 'failed', error = ? WHERE id = ?").run(String(b.error || "failed").slice(0, 500), r.id);
    } else {
        const res = b.result || {};
        try {
            conn()
                .prepare("UPDATE bot_messages SET status = 'sent', message_id = ?, guild_id = COALESCE(?, guild_id), guild_name = COALESCE(?, guild_name), channel_name = COALESCE(?, channel_name) WHERE id = ?")
                .run(res.messageId || null, res.guildId || null, res.guildName || null, res.channelName || null, r.id);
        } catch (err) {
            // The same Discord message is already listed (it was adopted by an edit meanwhile).
            conn().prepare("UPDATE bot_messages SET status = 'sent', error = ? WHERE id = ?").run(err.message.slice(0, 200), r.id);
        }
    }
    return getRow(r.id);
};

/**
 * Newest first. Staff see the channels they can post in — or, when that cannot be
 * worked out right now (bus down), only what they sent themselves.
 */
const listSent = async ({ limit = 100, auth } = {}) => {
    const n = Math.min(Math.max(parseInt(limit) || 100, 1), SENT_LIST_MAX);
    prune();
    let rows = conn().prepare("SELECT * FROM bot_messages ORDER BY sent_at DESC").all();
    const viewer = viewerOf(auth);
    if (viewer) {
        let allowed = null;
        try {
            allowed = await allowedFor(auth);
        } catch {
            /* fall back to their own sends */
        }
        rows = rows.filter((r) => (allowed ? allowed.has(r.channel_id) : parse(r.sent_by)?.id === viewer.userId));
    }
    return rows.slice(0, n).map((r) => rowToSent(settle(r)));
};

const forget = async (id, auth) => {
    const r = getRow(id);
    if (!r) throw httpError(404, "Not in the list");
    await checkChannel(auth, r.channel_id);
    conn().prepare("DELETE FROM bot_messages WHERE id = ?").run(r.id);
    return { forgotten: r.id };
};

// ── Sending, editing, deleting ───────────────────────────────────────────────

const pingText = (msg, opts) => {
    const p = pingsOf(msg.content);
    const out = [];
    if (opts.mentions.everyone && p.everyone) out.push("@everyone");
    if (opts.mentions.everyone && p.here) out.push("@here");
    if (opts.mentions.roles && p.roles.length) out.push(`${p.roles.length} role${p.roles.length === 1 ? "" : "s"}`);
    return out.length ? ` · mentions ${out.join(", ")}` : "";
};

const count = (n, word) => (n ? ` · ${n} ${word}${n === 1 ? "" : "s"}` : "");
const attachText = (msg, files = []) => count(msg.images?.length || 0, "image") + count(files.length, "file");

/** keepAttachments from the page: the ids of the message's files to keep — absent: leave its files alone. */
const keepIdsOf = (v) => (Array.isArray(v) ? [...new Set(v.map(String).filter((x) => SNOWFLAKE.test(x)))] : undefined);

const logLine = (actor, verb, where, link, extra = "") =>
    panelLog.add(actor.kind === "staff" ? "staff" : "owner", `📨 ${actorText(actor)} ${verb} a message in **#${where.channelName || where.channelId}**${where.guildName ? ` (${where.guildName})` : ""}${extra}${link ? ` — ${link}` : ""}`);

/**
 * Post a message. → the Sent row, plus the bot's `warnings` (a ping that could
 * not happen, a publish that failed). On a slow bot: 504 and the row stays
 * pending — it settles from the bus when the answer comes. uploads: multer's
 * files, named by `files` ([{ name }]).
 */
const send = async ({ channelId, message, files: names, ...rest } = {}, auth, uploads = []) => {
    const ch = String(channelId || "");
    if (!SNOWFLAKE.test(ch)) throw bad("Pick a channel");
    const uploaded = uploadsOf(uploads, names);
    const msg = normalizeMessage(message, { files: uploaded.length });
    filesTotal(uploaded.length + (msg.images?.length || 0));
    const opts = normalizeOptions(rest);
    const bot = handler(CMD.send);
    needImages(bot, msg);
    needFiles(bot, uploaded.length);
    const viewer = await checkChannel(auth, ch);
    const actor = actorOf(auth);
    const id = crypto.randomUUID();
    const place = placeOf(ch);
    const now = Date.now();
    conn()
        .prepare(
            "INSERT INTO bot_messages (id, status, guild_id, guild_name, channel_id, channel_name, payload, options, sent_by, sent_at) VALUES (?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(id, place.guildId || null, place.guildName || null, ch, place.channelName || null, json(msg), json(opts), json(actor), now);
    prune();

    const files = hold(bot, uploaded);
    let res;
    try {
        res = await discordBus.request(
            bot,
            CMD.send,
            { channelId: ch, message: msg, ...(files.length ? { files } : {}), ...opts, ...(viewer ? { viewer } : {}), notAfter: now + SEND_WINDOW_MS },
            // The bot fetches the files and pictures first.
            { timeoutMs: msg.images || files.length ? 40_000 : 30_000, onQueued: (busId) => conn().prepare("UPDATE bot_messages SET bus_id = ? WHERE id = ?").run(busId, id) },
        );
    } catch (err) {
        if (err.status === 504) {
            // The files wait until the deadline: the bot may still take the command.
            throw httpError(504, "ArnTo-assistant has not answered yet. The message is listed under Sent as waiting; the bot still posts it if it sees the command within 10 minutes.", { id });
        }
        letGo(files);
        conn().prepare("UPDATE bot_messages SET status = 'failed', error = ? WHERE id = ?").run(String(err.message).slice(0, 500), id);
        throw err;
    }
    letGo(files);
    conn()
        .prepare(
            "UPDATE bot_messages SET status = 'sent', message_id = ?, guild_id = ?, guild_name = ?, channel_name = ?, error = NULL WHERE id = ?",
        )
        .run(res?.messageId || null, res?.guildId || place.guildId || null, res?.guildName || place.guildName || null, res?.channelName || place.channelName || null, id);
    const row = rowToSent(getRow(id));
    const warned = (res?.warnings || []).length ? ` · ⚠️ ${res.warnings.join("; ")}` : "";
    logLine(actor, "sent", row, row.url, pingText(msg, opts) + attachText(msg, files) + (opts.silent ? " · silent" : "") + (res?.published ? " · published" : "") + warned);
    return { ...row, warnings: res?.warnings || [], published: !!res?.published };
};

const refOf = ({ channelId, messageId } = {}) => {
    const ch = String(channelId || "");
    const msgId = String(messageId || "");
    if (!SNOWFLAKE.test(ch) || !SNOWFLAKE.test(msgId)) throw bad("Which message? (channelId and messageId)");
    return { channelId: ch, messageId: msgId };
};

/**
 * Change a message the bot sent. A message that is not in Sent yet (opened by
 * its link) is added to it. Editing never pings again — Discord only notifies
 * when a message is first posted. keepAttachments: the ids of its files to
 * keep (the rest go) — absent, its files stay as they are; uploads and images
 * are added.
 */
const edit = async ({ channelId, messageId, message, keepAttachments, files: names, ...rest } = {}, auth, uploads = []) => {
    const ref = refOf({ channelId, messageId });
    const keep = keepIdsOf(keepAttachments);
    const uploaded = uploadsOf(uploads, names);
    const msg = normalizeMessage(message, { edit: true, files: (keep ? keep.length : 0) + uploaded.length });
    filesTotal((keep?.length || 0) + uploaded.length + (msg.images?.length || 0));
    const opts = normalizeOptions(rest);
    const bot = handler(CMD.edit);
    needImages(bot, msg);
    needFiles(bot, uploaded.length);
    const viewer = await checkChannel(auth, ref.channelId);
    const actor = actorOf(auth);
    const files = hold(bot, uploaded);
    let res;
    try {
        res = await discordBus.request(
            bot,
            CMD.edit,
            { ...ref, message: msg, ...(files.length ? { files } : {}), mentions: opts.mentions, ...(keep ? { keepAttachments: keep } : {}), ...(viewer ? { viewer } : {}), notAfter: Date.now() + SEND_WINDOW_MS },
            { timeoutMs: msg.images || files.length ? 40_000 : 30_000 },
        );
    } catch (err) {
        if (err.status !== 504) letGo(files); // a slow bot may still take the command
        throw err;
    }
    letGo(files);
    const now = Date.now();
    const cur = byMessage(ref.messageId);
    // What Discord now holds: the buttons left alone come back from the bot, and
    // the pictures are the earlier links whose file is still on it plus the new ones.
    const stored = { ...msg, ...(msg.components === null ? { components: res?.components || [] } : {}) };
    const images = imageLinks.stillOn(parse(cur?.payload)?.images, res?.attachments, msg.images);
    if (images) stored.images = images;
    else delete stored.images;
    if (cur) {
        conn()
            .prepare(
                "UPDATE bot_messages SET status = 'sent', payload = ?, options = ?, edited_by = ?, edited_at = ?, guild_id = COALESCE(?, guild_id), guild_name = COALESCE(?, guild_name), channel_name = COALESCE(?, channel_name), error = NULL WHERE id = ?",
            )
            .run(json(stored), json(opts), json(actor), now, res?.guildId || null, res?.guildName || null, res?.channelName || null, cur.id);
    } else {
        conn()
            .prepare(
                "INSERT INTO bot_messages (id, status, guild_id, guild_name, channel_id, channel_name, message_id, payload, options, sent_by, sent_at, edited_by, edited_at) VALUES (?, 'sent', ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)",
            )
            .run(crypto.randomUUID(), res?.guildId || null, res?.guildName || null, ref.channelId, res?.channelName || null, ref.messageId, json(stored), json(opts), res?.createdAt || now, json(actor), now);
        prune();
    }
    const row = rowToSent(byMessage(ref.messageId));
    logLine(actor, "edited", row, row.url, attachText(msg, files));
    return { ...row, ...(Array.isArray(res?.attachments) ? { attachments: res.attachments } : {}), warnings: res?.warnings || [] };
};

/** Delete a message the bot sent. One that is already gone counts as deleted. */
const remove = async (input = {}, auth) => {
    const ref = refOf(input);
    const bot = handler(CMD.remove);
    const viewer = await checkChannel(auth, ref.channelId);
    const actor = actorOf(auth);
    const res = await discordBus.request(bot, CMD.remove, { ...ref, ...(viewer ? { viewer } : {}), notAfter: Date.now() + SEND_WINDOW_MS }, { timeoutMs: 30_000 });
    const cur = byMessage(ref.messageId);
    if (cur) conn().prepare("UPDATE bot_messages SET status = 'deleted', deleted_by = ?, deleted_at = ? WHERE id = ?").run(json(actor), Date.now(), cur.id);
    const row = cur ? rowToSent(getRow(cur.id)) : { ...ref, ...placeOf(ref.channelId) };
    logLine(actor, "deleted", row, null, res?.missing ? " (it was already gone)" : "");
    return { deleted: true, missing: !!res?.missing, row: cur ? row : null };
};

/** "https://discord.com/channels/<guild>/<channel>/<message>" (or just "<channel>/<message>") → ids. */
const parseLink = (link) => {
    const s = String(link || "").trim();
    const m = /channels\/(\d{17,20}|@me)\/(\d{17,20})\/(\d{17,20})/.exec(s) || /^(?:(\d{17,20})[/-])?(\d{17,20})[/-](\d{17,20})$/.exec(s);
    if (!m) throw bad("Paste a message link (right-click the message → Copy Message Link)");
    return { guildId: m[1] && m[1] !== "@me" ? m[1] : null, channelId: m[2], messageId: m[3] };
};

/**
 * Read a message by its link: → { message (the editor's shape), own, editable,
 * keepsComponents, place…, sent (its Sent row, if any) }.
 */
const fetchByLink = async (link, auth) => {
    const ref = parseLink(link);
    const bot = handler(CMD.fetch);
    const viewer = await checkChannel(auth, ref.channelId);
    const res = await discordBus.request(bot, CMD.fetch, { channelId: ref.channelId, messageId: ref.messageId, ...(viewer ? { viewer } : {}) }, { timeoutMs: 25_000 });
    const sent = byMessage(ref.messageId);
    return { ...res, sent: sent ? rowToSent(settle(sent)) : null };
};

// ── Saved messages ───────────────────────────────────────────────────────────

const draftInput = (input = {}, { partial = false } = {}) => {
    const out = {};
    if (!partial || input.name !== undefined) {
        const name = String(input.name ?? "").trim().slice(0, 100);
        if (!name) throw bad("Give the saved message a name");
        out.name = name;
    }
    if (!partial || input.message !== undefined) {
        if (!input.message || typeof input.message !== "object" || Array.isArray(input.message)) throw bad("No message to save");
        const s = JSON.stringify(input.message);
        if (Buffer.byteLength(s) > MAX_DRAFT_BYTES) throw bad("The message is too big to save");
        out.payload = s;
    }
    if (!partial || input.options !== undefined) {
        const o = input.options || {};
        out.options = json({
            guildId: SNOWFLAKE.test(String(o.guildId || "")) ? String(o.guildId) : null,
            channelId: SNOWFLAKE.test(String(o.channelId || "")) ? String(o.channelId) : null,
            ...normalizeOptions(o),
        });
    }
    return out;
};

const listDrafts = () => conn().prepare("SELECT * FROM message_drafts ORDER BY updated_at DESC").all().map(rowToDraft);

const createDraft = (input, auth) => {
    const d = draftInput(input);
    if (conn().prepare("SELECT COUNT(*) n FROM message_drafts").get().n >= MAX_DRAFTS) throw bad(`At most ${MAX_DRAFTS} saved messages — delete some first`);
    const id = crypto.randomUUID();
    const now = Date.now();
    const who = json(actorOf(auth));
    conn()
        .prepare("INSERT INTO message_drafts (id, name, payload, options, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, d.name, d.payload, d.options, who, now, who, now);
    return rowToDraft(conn().prepare("SELECT * FROM message_drafts WHERE id = ?").get(id));
};

const updateDraft = (id, input, auth) => {
    const cur = conn().prepare("SELECT * FROM message_drafts WHERE id = ?").get(String(id));
    if (!cur) throw httpError(404, "Saved message not found");
    const d = draftInput(input, { partial: true });
    conn()
        .prepare("UPDATE message_drafts SET name = ?, payload = ?, options = ?, updated_by = ?, updated_at = ? WHERE id = ?")
        .run(d.name ?? cur.name, d.payload ?? cur.payload, d.options ?? cur.options, json(actorOf(auth)), Date.now(), cur.id);
    return rowToDraft(conn().prepare("SELECT * FROM message_drafts WHERE id = ?").get(cur.id));
};

const deleteDraft = (id) => {
    const res = conn().prepare("DELETE FROM message_drafts WHERE id = ?").run(String(id));
    if (!res.changes) throw httpError(404, "Saved message not found");
    return { deleted: String(id) };
};

module.exports = {
    CMD,
    LIMIT,
    SNOWFLAKE,
    start,
    status,
    targets,
    reload,
    send,
    edit,
    remove,
    fetchByLink,
    listSent,
    forget,
    listDrafts,
    createDraft,
    updateDraft,
    deleteDraft,
    fileFor,
    FILES_MAX,
    FILES_BYTES,
    // for the Webhooks page (services/webhookMessages.js)
    actorOf,
    actorText,
    viewerOf,
    canPost,
    // for tests
    dailyTick,
    prune,
    SENT_KEEP_MS,
    permissionsIn,
    normalizeMessage,
    normalizeOptions,
    pingsOf,
    parseLink,
    emoji,
};
