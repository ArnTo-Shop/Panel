// ─────────────────────────────────────────────────────────────────────────────
//  Tools → Video downloader: what a link offers (formats, subtitles) and the
//  downloads themselves, with yt-dlp + ffmpeg (services/videoBinaries.js) on
//  the machine that runs the panel.
//
//  A download is a job in memory: queued → downloading → processing → done |
//  failed | cancelled, at most MAX_RUNNING at once. The file waits in
//  data/tools/downloads/<job> for KEEP_MS, then it is deleted. The browser
//  fetches it with a ticket in the URL (a plain link cannot carry the
//  Authorization header), handed out only through the job routes, and good for
//  that one file.
//
//  Tools is open to staff too (user, 2026-12-20): each job remembers who
//  started it. A staff member lists, opens and removes only their own; the
//  owner sees every job, with who started it. The queue (MAX_RUNNING) and the
//  list (MAX_JOBS_LISTED) are shared — it is one machine.
//
//  Sites that refuse the panel's own IP (YouTube's "confirm you're not a bot")
//  are asked again through the Proxy Pool, feature "download" (the user's
//  choice, 2026-12-01): the panel's IP first, then up to PROXY_TRIES routes,
//  never the panel's own node. A route is leased for the whole download, so a
//  rotating proxy does not change IP halfway. Its URL reaches yt-dlp in a 0600
//  config file, never on the command line (`ps` shows every argument).
// ─────────────────────────────────────────────────────────────────────────────
const fs = require("fs");
const path = require("path");
const net = require("net");
const crypto = require("crypto");
const { Readable } = require("stream");
const { once } = require("events");
const bins = require("./videoBinaries");
const proxyPool = require("./proxyPool");
const lifecycle = require("./lifecycle");

const MAX_RUNNING = 2;
const KEEP_MS = 60 * 60 * 1000; // a finished file stays this long
const MAX_JOBS_LISTED = 30;
const PROBE_TIMEOUT_MS = 90_000;
const JOB_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const MAX_FILESIZE = "4G";
const MIN_FREE_BYTES = 5 * 1024 ** 3;
const PROXY_TRIES = 2;

// What a refusal of the IP looks like in yt-dlp's errors (any site): the bot
// check, rate limits, geo blocks. Anything else is not retried through a proxy.
const BLOCKED = /confirm you.?re not a bot|sign in to confirm|HTTP Error 429|too many requests|HTTP Error 403|rate.?limit|IP (address )?(is |has been )?blocked|not available in your country|geo.?restrict/i;
// The proxy itself failing: the next route is tried, as for a refusal.
const PROXY_FAILED = /over proxy|ProxyError|Unable to connect to proxy|Tunnel connection failed|proxy (connection|authentication)/i;

const _err = (message, status = 400, extra = {}) => Object.assign(new Error(message), { status }, extra);

// ── Links ────────────────────────────────────────────────────────────────────

const privateV4 = (ip) => {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
};

/**
 * An http(s) link to a public host. The panel's agents and the WireGuard
 * overlay answer on private addresses, so those are refused here — yt-dlp's
 * generic extractor would fetch anything it is given.
 */
const checkUrl = (raw) => {
    const text = String(raw ?? "").trim();
    if (!text) throw _err("Paste a link");
    if (text.length > 2000) throw _err("That link is too long");
    let u;
    try {
        u = new URL(text);
    } catch {
        throw _err("That is not a link");
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") throw _err("Only http(s) links can be downloaded");
    const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const v = net.isIP(host);
    const local = host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal");
    const priv = v === 4 ? privateV4(host) : v === 6 ? host === "::1" || host === "::" || /^(fc|fd|fe8|fe9|fea|feb)/.test(host) || host.startsWith("::ffff:") : false;
    if (local || priv) throw _err("Links to private or local addresses are not allowed");
    return u.toString();
};

// ── Running yt-dlp ───────────────────────────────────────────────────────────

const COMMON = () => [
    "--ignore-config",
    "--no-playlist",
    "--no-colors",
    "--newline",
    "--no-mtime",
    // YouTube needs a JavaScript runtime now; the panel's own Node is one.
    "--no-js-runtimes",
    "--js-runtimes",
    `node:${process.execPath}`,
    "--cache-dir",
    bins.CACHE,
    "--ffmpeg-location",
    bins.BIN,
    "--socket-timeout",
    "30",
    "--retries",
    "3",
    "--fragment-retries",
    "5",
];

/** The last "ERROR: …" yt-dlp printed, without the prefix. */
const errorLine = (stderr) => {
    const lines = String(stderr || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const e = [...lines].reverse().find((l) => l.startsWith("ERROR:")) || lines[lines.length - 1] || "";
    return (
        e
            .replace(/^ERROR:\s*/, "")
            // a proxy URL in an error must not show its credentials
            .replace(/\/\/[^/\s:@]+:[^@\s]+@/g, "//***@")
            .slice(0, 500) || "yt-dlp stopped without saying why"
    );
};

const ytdlpError = (stderr, code) => {
    const msg = errorLine(stderr);
    return _err(msg, 422, { blocked: BLOCKED.test(stderr || ""), proxyFailed: PROXY_FAILED.test(stderr || ""), code });
};

/** A 0600 config file that gives yt-dlp the proxy — removed by the caller. */
const proxyConfig = (url) => {
    fs.mkdirSync(bins.TMP, { recursive: true });
    const file = path.join(bins.TMP, `proxy-${crypto.randomBytes(8).toString("hex")}.conf`);
    fs.writeFileSync(file, `--proxy "${String(url).replace(/["\\]/g, (c) => encodeURIComponent(c))}"\n`, { mode: 0o600 });
    return file;
};

/**
 * Try `attempt(route)` straight from the panel, then through the Proxy Pool
 * when the site refused the IP. route = null (direct) or { label, configFile }.
 * Resolves to { result, via } — via = the proxy's label, or null.
 */
const withRoutes = async (url, { startWithProxy = false } = {}, attempt) => {
    let last = null;
    if (!startWithProxy) {
        try {
            return { result: await attempt(null), via: null };
        } catch (err) {
            if (!err.blocked) throw err;
            last = err;
        }
    }
    const host = new URL(url).hostname;
    const tried = [process.env.PANEL_NODE_ID].filter(Boolean); // the same IP again is pointless
    for (let i = 0; i < PROXY_TRIES; i++) {
        const lease = await proxyPool.acquire(host, { feature: "download", exclude: tried });
        if (!lease.source) break;
        tried.push(lease.source.id);
        const configFile = proxyConfig(lease.proxyUrl());
        let ok = false;
        try {
            const result = await attempt({ label: lease.source.label, configFile });
            ok = true;
            return { result, via: lease.source.label };
        } catch (err) {
            if (!err.blocked && !err.proxyFailed) throw err;
            last = err;
        } finally {
            fs.rmSync(configFile, { force: true });
            lease.release({ failed: !ok });
        }
    }
    if (!last) throw _err("No proxy is set up for video downloads (Proxies → Video downloads)", 422);
    const tries = tried.length - (process.env.PANEL_NODE_ID ? 1 : 0);
    throw _err(
        tries ? `${last.message} (also refused through ${tries} proxy route${tries > 1 ? "s" : ""})` : `${last.message} (no proxy is set up for video downloads: Proxies → Video downloads)`,
        422,
    );
};

// ── What a link offers ───────────────────────────────────────────────────────

const AUDIO_EXTS = new Set(["mp3", "m4a", "opus", "ogg", "oga", "wav", "aac", "flac", "weba", "mka"]);

const shapeFormat = (f) => {
    const hasVideo = f.vcodec ? f.vcodec !== "none" : f.resolution !== "audio only" && !AUDIO_EXTS.has(f.ext);
    const hasAudio = f.acodec ? f.acodec !== "none" : true; // unknown codecs (Facebook sd/hd): a muxed file
    return {
        id: String(f.format_id),
        ext: f.ext || null,
        width: f.width || null,
        height: hasVideo ? f.height || null : null,
        // "720p" is the SHORT side, as yt-dlp's `res` sorts — a portrait TikTok
        // (720x1280) is 720p, not 1280p, and -S res:720 then picks it.
        quality: hasVideo ? (f.width && f.height ? Math.min(f.width, f.height) : f.height || null) : null,
        fps: f.fps || null,
        vcodec: hasVideo && f.vcodec && f.vcodec !== "none" ? f.vcodec : null,
        acodec: hasAudio && f.acodec && f.acodec !== "none" ? f.acodec : null,
        video: hasVideo,
        audio: hasAudio,
        size: f.filesize || f.filesize_approx || null,
        tbr: f.tbr || null,
        note: f.format_note || null,
    };
};

const shapeSubs = (map, auto) =>
    Object.entries(map || {})
        .filter(([code]) => code !== "live_chat")
        .map(([code, list]) => ({ code, name: list?.find((x) => x.name)?.name || code, auto }));

const shapeInfo = (j, via) => {
    const formats = (j.formats || [])
        .filter((f) => f.protocol !== "mhtml" && f.ext !== "mhtml")
        .map(shapeFormat)
        .reverse(); // best first, as yt-dlp lists worst first
    const heights = [...new Set(formats.filter((f) => f.video && f.quality).map((f) => f.quality))].sort((a, b) => b - a);
    const subtitles = [
        ...shapeSubs(j.subtitles, false),
        // Original-language automatic captions first, then YouTube's translations.
        ...shapeSubs(j.automatic_captions, true).sort((a, b) => (b.code.endsWith("-orig") ? 1 : 0) - (a.code.endsWith("-orig") ? 1 : 0)),
    ];
    return {
        url: j.webpage_url || j.original_url || null,
        id: j.id || null,
        site: j.extractor_key || j.extractor || null,
        title: j.title || j.id || "video",
        uploader: j.uploader || j.channel || j.creator || null,
        duration: Number.isFinite(j.duration) ? j.duration : null,
        thumbnail: j.thumbnail || null,
        isLive: !!j.is_live,
        formats,
        heights,
        hasVideoOnly: formats.some((f) => f.video && !f.audio),
        hasAudio: formats.some((f) => f.audio),
        thumbnails: !!(j.thumbnail || j.thumbnails?.length),
        subtitles,
        via,
    };
};

/** Everything a link offers, for the page to choose from. */
const probe = async (rawUrl, { useProxy = false } = {}) => {
    const url = checkUrl(rawUrl);
    await bins.ensure();
    await maybeUpdate();
    const { result, via } = await withRoutes(url, { startWithProxy: !!useProxy }, async (route) => {
        // --flat-playlist: a playlist link answers at once instead of opening every video.
        const args = [...COMMON(), ...(route ? ["--config-locations", route.configFile] : []), "--flat-playlist", "-J", "--", url];
        const r = await bins.run(bins.YTDLP, args, { timeoutMs: PROBE_TIMEOUT_MS, maxStdout: 50 * 1024 * 1024 });
        if (r.code !== 0) throw ytdlpError(r.stderr, r.code);
        if (r.tooBig) throw _err("yt-dlp's answer about this link is too big", 422);
        try {
            return JSON.parse(r.stdout);
        } catch {
            throw _err("yt-dlp gave an answer the panel cannot read", 502);
        }
    });
    if (result._type === "playlist") throw _err("This is a playlist — open one video and paste its link", 422);
    return shapeInfo(result, via);
};

// ── Download options → yt-dlp arguments ──────────────────────────────────────

const KINDS = ["video", "videoOnly", "audio", "thumbnail", "subtitles", "format"];
const CONTAINERS = ["mp4", "mkv", "webm"];
const AUDIO_FORMATS = ["mp3", "m4a", "opus", "flac", "wav", "best"];
const MP3_KBPS = [320, 256, 192, 128];
const IMAGE_FORMATS = ["jpg", "png", "webp"];
const SUB_FORMATS = ["srt", "vtt", "ass"];

const pick = (value, allowed, fallback, label) => {
    const v = value === undefined || value === null || value === "" ? fallback : value;
    if (!allowed.includes(v)) throw _err(`Unknown ${label}: ${v}`);
    return v;
};

const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * { kind, … } from the page → { args, label } — label goes into the file name.
 *   video      quality ("best" | height), container      best video + best audio, merged
 *   videoOnly  quality, container                          no sound
 *   audio      audioFormat, mp3Kbps                         extracted, converted unless "best"
 *   thumbnail  imageFormat
 *   subtitles  subLang (a code the link listed), subFormat
 *   format     formatId (one of the link's), withAudio      exactly that format
 */
const optionsToArgs = (o, dir) => {
    const kind = pick(o.kind, KINDS, "video", "download type");
    const media = ["-o", path.join(dir, "media.%(ext)s")];
    let height = null;
    if (kind === "video" || kind === "videoOnly") {
        if (o.quality !== undefined && o.quality !== "best") {
            height = Number(o.quality);
            if (!Number.isInteger(height) || height < 100 || height > 8640) throw _err("Unknown quality");
        }
    }
    const res = height ? `res:${height}` : "res";
    const container = kind === "video" || kind === "videoOnly" ? pick(o.container, CONTAINERS, "mp4", "container") : null;
    // MP4 prefers H.264 + AAC where the site has them (any phone plays those);
    // WebM prefers VP9/AV1 + Opus; MKV takes whatever is best.
    const sort = container === "mp4" ? `${res},vcodec:h264,ext:mp4:m4a` : container === "webm" ? `${res},ext:webm:webm` : res;
    const q = height ? `${height}p` : "best";

    switch (kind) {
        case "video":
            return {
                kind,
                label: `${q}`,
                args: ["-f", "bv*+ba/b", "-S", sort, "--merge-output-format", container, ...(container === "webm" ? [] : ["--remux-video", container]), ...media],
            };
        case "videoOnly":
            return { kind, label: `${q}, no sound`, args: ["-f", "bv/bv*", "-S", sort, ...(container === "webm" ? [] : ["--remux-video", container]), ...media] };
        case "audio": {
            const fmt = pick(o.audioFormat, AUDIO_FORMATS, "mp3", "audio format");
            const kbps = fmt === "mp3" ? Number(pick(Number(o.mp3Kbps || 192), MP3_KBPS, 192, "MP3 bitrate")) : null;
            return {
                kind,
                label: fmt === "mp3" ? `audio ${kbps}k` : "audio",
                args: ["-f", "ba/b", "-x", "--audio-format", fmt, ...(kbps ? ["--audio-quality", `${kbps}K`] : []), ...media],
            };
        }
        case "thumbnail": {
            const fmt = pick(o.imageFormat, IMAGE_FORMATS, "jpg", "image format");
            return { kind, label: "thumbnail", args: ["--skip-download", "--write-thumbnail", "--convert-thumbnails", fmt, "-o", `thumbnail:${path.join(dir, "thumb.%(ext)s")}`] };
        }
        case "subtitles": {
            const code = String(o.subLang || "");
            if (!/^[\w.@-]{1,40}$/.test(code)) throw _err("Pick a subtitle language");
            const fmt = pick(o.subFormat, SUB_FORMATS, "srt", "subtitle format");
            return {
                kind,
                label: code,
                args: ["--skip-download", "--write-subs", "--write-auto-subs", "--sub-langs", reEscape(code), "--convert-subs", fmt, "-o", `subtitle:${path.join(dir, "subs.%(ext)s")}`],
            };
        }
        case "format": {
            const id = String(o.formatId || "");
            if (!/^[\w.-]{1,80}$/.test(id)) throw _err("Pick a format");
            return { kind, label: `format ${id}`, args: ["-f", o.withAudio ? `${id}+ba/${id}` : id, ...media] };
        }
    }
    throw _err("Unknown download type");
};

// ── Jobs ─────────────────────────────────────────────────────────────────────

const jobs = new Map(); // id → job (newest last)
const children = new Map(); // id → the yt-dlp process
const aborts = new Map(); // id → the AbortController of a direct download
const queue = [];
let active = 0;

/**
 * Who a request is (middleware/auth.js req.auth) as a job's `by`: the owner, or
 * a staff member by Discord ID. No `who` = the owner (tests, internal calls).
 */
const byOf = (who) =>
    who?.kind === "staff" ? { kind: "staff", userId: String(who.staff?.userId || ""), name: who.staff?.userTag || null } : { kind: "owner" };
/** May `who` see (and remove) this job? The owner: all of them. Staff: their own. */
const mine = (j, who) => {
    const by = byOf(who);
    return by.kind === "owner" || (j.by?.kind === "staff" && !!by.userId && j.by.userId === by.userId);
};

const shapeJob = (j, who) => ({
    id: j.id,
    url: j.url,
    title: j.title,
    site: j.site,
    kind: j.kind,
    label: j.label,
    status: j.status,
    progress: j.progress,
    via: j.via,
    error: j.error,
    file: j.file ? { name: j.file.name, size: j.file.size, ext: j.file.ext } : null,
    // Only the job routes hand this out, to whoever may see the job; it opens this one file.
    downloadUrl: j.status === "done" && j.file ? `/api/tools/video/file/${j.id}?t=${j.ticket}` : null,
    createdAt: j.createdAt,
    finishedAt: j.finishedAt,
    expiresAt: j.finishedAt && j.status === "done" ? j.finishedAt + KEEP_MS : null,
    // Who started it — for the owner, on a staff member's job; null otherwise.
    by: byOf(who).kind === "owner" && j.by?.kind === "staff" ? j.by.name || j.by.userId : null,
});

const list = (who) => [...jobs.values()].reverse().filter((j) => mine(j, who)).map((j) => shapeJob(j, who));
/** Someone else's job answers like a missing one: staff do not learn it exists. */
const own = (id, who, gone) => {
    const j = jobs.get(id);
    if (!j || !mine(j, who)) throw _err(gone, 404);
    return j;
};
const get = (id, who) => shapeJob(own(id, who, "No such download (finished files are deleted after an hour)"), who);

const removeFiles = (j) => fs.rmSync(path.join(bins.DOWNLOADS, j.id), { recursive: true, force: true });

/** "<title> (<label>).<ext>", without what file systems refuse. */
const fileName = (title, label, ext) => {
    const base = String(title || "video")
        .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 120)
        .replace(/[. ]+$/, "") || "video";
    return `${base}${label ? ` (${label})` : ""}.${ext}`;
};

/** The file yt-dlp left in `dir`: the biggest one that is not a leftover. */
const resultFile = (dir) => {
    let best = null;
    for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
        if (/\.(part|ytdl|temp|tmp)$|\.part-Frag/i.test(name)) continue;
        const p = path.join(dir, name);
        const st = fs.statSync(p);
        if (st.isFile() && (!best || st.size > best.size)) best = { path: p, size: st.size, ext: path.extname(name).slice(1).toLowerCase() };
    }
    return best;
};

// "VDL <status> <downloaded> <total> <estimate> <speed> <eta>" from --progress-template.
const PROGRESS = "download:VDL %(progress.status)s %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s %(progress.eta)s";
const num = (s) => (s === undefined || s === "NA" || s === "None" ? null : Number.isFinite(Number(s)) ? Number(s) : null);
const PROCESSING = /^\[(Merger|ExtractAudio|VideoRemuxer|VideoConvertor|FixupM3u8|FixupM4a|FixupStretched|FixupDuplicateMoov|FixupTimestamp|ThumbnailsConvertor|SubtitlesConvertor|EmbedThumbnail|Metadata)\]/;

const onLine = (j, line) => {
    if (line.startsWith("VDL ")) {
        const [, , done, total, estimate, speed, eta] = line.split(" ");
        j.status = "downloading";
        j.progress = {
            ...j.progress,
            downloaded: num(done),
            total: num(total) ?? num(estimate),
            speed: num(speed),
            eta: num(eta),
        };
        return;
    }
    const parts = line.match(/Downloading \d+ format\(s\): (\S+)/);
    if (parts) j.progress = { ...j.progress, parts: parts[1].split("+").length, part: 0 };
    if (/^\[download\] Destination: /.test(line)) j.progress = { ...j.progress, part: (j.progress.part || 0) + 1, downloaded: 0, total: null, speed: null, eta: null };
    if (PROCESSING.test(line)) j.status = "processing";
};

/** One go of yt-dlp for job `j` (through `route` when given). */
const runOnce = (j, route) =>
    new Promise((resolve, reject) => {
        const dir = path.join(bins.DOWNLOADS, j.id);
        fs.rmSync(dir, { recursive: true, force: true });
        fs.mkdirSync(dir, { recursive: true });
        const args = [
            ...COMMON(),
            ...(route ? ["--config-locations", route.configFile] : []),
            "--max-filesize",
            MAX_FILESIZE,
            "--match-filter",
            "!is_live",
            "--playlist-items",
            "1", // a playlist link never turns into a hundred downloads
            "--progress-delta",
            "1",
            "--progress-template",
            PROGRESS,
            ...j.args,
            "--",
            j.url,
        ];
        let child;
        try {
            child = bins.start(bins.YTDLP, args, { cwd: dir });
        } catch (err) {
            return reject(err);
        }
        children.set(j.id, child);
        j.progress = { part: 0, parts: null, downloaded: 0, total: null, speed: null, eta: null };
        let stderr = "";
        let buf = "";
        const lines = (chunk) => {
            buf += chunk;
            const all = buf.split(/\r?\n/);
            buf = all.pop();
            for (const l of all) if (l.trim()) onLine(j, l.trim());
        };
        child.stdout.on("data", lines);
        child.stderr.on("data", (c) => {
            stderr = (stderr + c).slice(-20_000);
        });
        const timer = setTimeout(() => {
            j.timedOut = true;
            bins.killTree(child);
        }, JOB_TIMEOUT_MS);
        child.on("error", (err) => {
            clearTimeout(timer);
            children.delete(j.id);
            reject(err);
        });
        child.on("close", (code) => {
            clearTimeout(timer);
            children.delete(j.id);
            if (buf.trim()) onLine(j, buf.trim());
            if (j.status === "cancelled") return reject(_err("Cancelled", 499, { cancelled: true }));
            if (j.timedOut) return reject(_err("The download took longer than 2 hours and was stopped", 422));
            if (code !== 0) return reject(ytdlpError(stderr, code));
            const file = resultFile(dir);
            if (!file) {
                const why = /does not pass filter|is_live/i.test(stderr) ? "Live streams cannot be downloaded here" : /larger than max-filesize|File is larger/i.test(stderr) ? `The file is larger than ${MAX_FILESIZE}B` : "Nothing was downloaded";
                return reject(_err(why, 422));
            }
            resolve(file);
        });
    });

// ── Links found in a page source (Facebook posts the panel cannot open) ──────
//
// A private group's post is visible only to its members, so no link works for
// yt-dlp here. The owner pastes the page source on the Tools page; the browser
// reads the video links out of it (client/src/pages/tools/fbSource.js) — the
// source itself, with the owner's Facebook session in it, never comes here.
// What comes is one signed fbcdn.net link (an MP4 with sound) or two (a picture
// stream and a sound stream, joined with ffmpeg). Nothing but https *.fbcdn.net
// is fetched, so this cannot be used to make the panel download anything else.

const DIRECT_KINDS = ["av", "video", "audio"];
const MAX_DIRECT_BYTES = 4 * 1024 ** 3;
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

const isFbCdn = (raw) => {
    try {
        const u = new URL(raw);
        return u.protocol === "https:" && !u.username && !u.password && (u.hostname === "fbcdn.net" || u.hostname.endsWith(".fbcdn.net"));
    } catch {
        return false;
    }
};

/** [{ url, kind }] as sent by the page: one stream, or one picture + one sound. */
const checkParts = (parts) => {
    if (!Array.isArray(parts) || !parts.length || parts.length > 2) throw _err("Pick one of the videos found in the page source");
    const clean = parts.map((p) => ({ url: String(p?.url || ""), kind: String(p?.kind || "") }));
    for (const p of clean) {
        if (!DIRECT_KINDS.includes(p.kind)) throw _err("Unknown stream kind");
        if (p.url.length > 4000 || !isFbCdn(p.url)) throw _err("Only Facebook video links (https://…fbcdn.net) can be downloaded from a page source");
    }
    if (clean.length === 2 && !(clean.some((p) => p.kind === "video") && clean.some((p) => p.kind === "audio"))) {
        throw _err("Two streams must be one picture and one sound");
    }
    return clean;
};

/** One stream to `dest`, with progress on the job. */
const fetchPart = async (j, url, dest, signal) => {
    const cancelled = () => _err("Cancelled", 499, { cancelled: true });
    let res;
    try {
        res = await fetch(url, { headers: { "User-Agent": BROWSER_UA, Referer: "https://www.facebook.com/" }, signal });
    } catch (err) {
        if (signal.aborted) throw cancelled();
        throw _err(`Could not reach Facebook's video server (${err.message})`, 502);
    }
    if (res.status === 403 || res.status === 410) {
        throw _err(`Facebook refused the link (HTTP ${res.status}). Links in a page source stop working after a few hours — copy the page source again`, 422);
    }
    if (!res.ok || !res.body) throw _err(`Facebook's video server answered HTTP ${res.status}`, 502);
    const total = Number(res.headers.get("content-length")) || null;
    if (total && total > MAX_DIRECT_BYTES) throw _err("The file is larger than 4 GB", 422);
    j.progress = { ...j.progress, downloaded: 0, total, speed: null, eta: null };
    const out = fs.createWriteStream(dest);
    const t0 = Date.now();
    let got = 0;
    try {
        for await (const chunk of Readable.fromWeb(res.body)) {
            got += chunk.length;
            if (got > MAX_DIRECT_BYTES) throw _err("The file is larger than 4 GB", 422);
            if (!out.write(chunk)) await once(out, "drain");
            const secs = (Date.now() - t0) / 1000;
            const speed = secs > 0.2 ? got / secs : null;
            j.progress = { ...j.progress, downloaded: got, speed, eta: total && speed ? Math.round((total - got) / speed) : null };
        }
        out.end();
        await once(out, "finish");
    } catch (err) {
        out.destroy();
        if (signal.aborted) throw cancelled();
        throw err.status ? err : _err(`The download broke off (${err.message})`, 502);
    }
};

/** Download the streams of a direct job, join picture + sound: the file, or null. */
const runDirect = async (j) => {
    const dir = path.join(bins.DOWNLOADS, j.id);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const ctrl = new AbortController();
    aborts.set(j.id, ctrl);
    const timer = setTimeout(() => ctrl.abort(), JOB_TIMEOUT_MS);
    try {
        j.progress = { part: 0, parts: j.parts.length, downloaded: 0, total: null, speed: null, eta: null };
        const files = [];
        for (const [i, p] of j.parts.entries()) {
            j.progress = { ...j.progress, part: i + 1 };
            const dest = path.join(dir, `part${i}.${p.kind === "audio" ? "m4a" : "mp4"}`);
            await fetchPart(j, p.url, dest, ctrl.signal);
            files.push({ ...p, path: dest });
        }
        if (files.length === 2) {
            j.status = "processing";
            const v = files.find((f) => f.kind === "video");
            const a = files.find((f) => f.kind === "audio");
            // Facebook's DASH streams are already H.264 / AAC: copied, not re-encoded.
            const r = await bins.run(
                bins.FFMPEG,
                ["-hide_banner", "-loglevel", "error", "-y", "-i", v.path, "-i", a.path, "-map", "0:v:0", "-map", "1:a:0", "-c", "copy", "-movflags", "+faststart", path.join(dir, "media.mp4")],
                { timeoutMs: 30 * 60 * 1000 },
            );
            if (j.status === "cancelled") throw _err("Cancelled", 499, { cancelled: true });
            if (r.code !== 0) throw _err(`ffmpeg could not join the picture and the sound (${(r.stderr || "").trim().split("\n").pop() || `exit ${r.code}`})`, 422);
            for (const f of files) fs.rmSync(f.path, { force: true });
        } else {
            const only = files[0];
            fs.renameSync(only.path, path.join(dir, `media.${only.kind === "audio" ? "m4a" : "mp4"}`));
        }
        return resultFile(dir);
    } finally {
        clearTimeout(timer);
        aborts.delete(j.id);
    }
};

const runJob = async (j) => {
    j.status = "downloading";
    try {
        let file;
        if (j.mode === "direct") {
            file = await runDirect(j);
            if (!file) throw _err("Nothing was downloaded", 422);
        } else {
            const r = await withRoutes(j.url, { startWithProxy: j.useProxy }, (route) => {
                j.via = route ? route.label : null;
                return runOnce(j, route);
            });
            file = r.result;
            j.via = r.via;
        }
        j.file = { ...file, name: fileName(j.title, j.label, file.ext) };
        j.ticket = crypto.randomBytes(24).toString("hex");
        j.status = "done";
    } catch (err) {
        if (j.status !== "cancelled") {
            j.status = "failed";
            j.error = err.message;
        }
        removeFiles(j);
    } finally {
        j.finishedAt = Date.now();
    }
};

const pump = () => {
    while (active < MAX_RUNNING && queue.length) {
        const j = queue.shift();
        if (j.status !== "queued") continue;
        active++;
        runJob(j).finally(() => {
            active--;
            pump();
        });
    }
};

const freeBytes = () => {
    try {
        const s = fs.statfsSync(bins.ROOT);
        return s.bavail * s.bsize;
    } catch {
        return Infinity;
    }
};

/** A new download. `info` = { title, site } from the probe, only for its name. `who` started it. */
const create = async (body = {}, who) => {
    const url = checkUrl(body.url);
    await bins.ensure();
    fs.mkdirSync(bins.DOWNLOADS, { recursive: true });
    if (freeBytes() < MIN_FREE_BYTES) throw _err("Less than 5 GB is free on the panel's disk — nothing was started", 507);
    const id = crypto.randomBytes(8).toString("hex");
    const { kind, label, args } = optionsToArgs(body, path.join(bins.DOWNLOADS, id));
    const j = {
        id,
        url,
        title: String(body.title || "").slice(0, 300) || new URL(url).hostname,
        site: String(body.site || "").slice(0, 60) || null,
        kind,
        label,
        args,
        useProxy: !!body.useProxy,
        status: "queued",
        progress: null,
        via: null,
        error: null,
        file: null,
        ticket: null,
        by: byOf(who),
        createdAt: Date.now(),
        finishedAt: null,
    };
    return enqueue(j, who);
};

const enqueue = (j, who) => {
    jobs.set(j.id, j);
    // Keep the list short: drop the oldest finished ones (and their files).
    for (const old of [...jobs.values()]) {
        if (jobs.size <= MAX_JOBS_LISTED) break;
        if (old.finishedAt) {
            removeFiles(old);
            jobs.delete(old.id);
        }
    }
    queue.push(j);
    pump();
    return shapeJob(j, who);
};

/**
 * A download of links read out of a page source: { parts: [{ url, kind }],
 * title, label }. kind = av (one MP4 with sound) | video | audio.
 */
const createDirect = async (body = {}, who) => {
    const parts = checkParts(body.parts);
    if (parts.length === 2) await bins.ensure(); // ffmpeg joins them
    fs.mkdirSync(bins.DOWNLOADS, { recursive: true });
    if (freeBytes() < MIN_FREE_BYTES) throw _err("Less than 5 GB is free on the panel's disk — nothing was started", 507);
    const id = crypto.randomBytes(8).toString("hex");
    return enqueue({
        id,
        mode: "direct",
        url: null,
        parts,
        title: String(body.title || "").slice(0, 300) || "Facebook video",
        site: "Facebook",
        kind: parts.length === 1 && parts[0].kind === "audio" ? "audio" : "video",
        label: String(body.label || "").slice(0, 40) || "from page source",
        args: null,
        useProxy: false,
        status: "queued",
        progress: null,
        via: null,
        error: null,
        file: null,
        ticket: null,
        by: byOf(who),
        createdAt: Date.now(),
        finishedAt: null,
    }, who);
};

/** Stop a download, or forget a finished one (its file goes too). Staff: their own only. */
const remove = (id, who) => {
    const j = own(id, who, "No such download");
    if (j.status === "queued" || j.status === "downloading" || j.status === "processing") {
        j.status = "cancelled";
        j.error = "Cancelled";
        bins.killTree(children.get(id));
        aborts.get(id)?.abort();
        if (!children.has(id) && !aborts.has(id)) {
            j.finishedAt = Date.now();
            removeFiles(j);
        }
        return shapeJob(j, who);
    }
    removeFiles(j);
    jobs.delete(id);
    return { removed: true };
};

/** The finished file for a ticket, or null. */
const fileFor = (id, ticket) => {
    const j = jobs.get(String(id || ""));
    if (!j || j.status !== "done" || !j.file || !j.ticket || typeof ticket !== "string") return null;
    const a = Buffer.from(ticket);
    const b = Buffer.from(j.ticket);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    if (!fs.existsSync(j.file.path)) return null;
    return { path: j.file.path, name: j.file.name };
};

const busy = () => active > 0;

/** The daily yt-dlp check, only while nothing is using yt-dlp. */
const maybeUpdate = async () => {
    if (busy()) return;
    await bins.update().catch((err) => console.warn(`[Tools] yt-dlp update check failed: ${err.message}`));
};

const tools = () => ({ ...bins.status(), running: active, queued: queue.filter((j) => j.status === "queued").length });

/** The page's "Check for updates": refused while a download runs (the binary is replaced). */
const updateNow = async () => {
    if (busy()) throw _err("Wait until the downloads finish", 409);
    return bins.update({ force: true });
};

// ── Housekeeping ─────────────────────────────────────────────────────────────

/** Finished files older than KEEP_MS go; so does anything no job knows (a restart). */
const sweep = () => {
    const now = Date.now();
    for (const j of [...jobs.values()]) {
        if (j.finishedAt && now - j.finishedAt > KEEP_MS) {
            removeFiles(j);
            jobs.delete(j.id);
        }
    }
    if (fs.existsSync(bins.DOWNLOADS)) {
        for (const name of fs.readdirSync(bins.DOWNLOADS)) {
            if (!jobs.has(name)) fs.rmSync(path.join(bins.DOWNLOADS, name), { recursive: true, force: true });
        }
    }
    if (fs.existsSync(bins.TMP) && !bins.isBusy()) {
        for (const name of fs.readdirSync(bins.TMP)) {
            if (name.endsWith(".conf") && active > 0) continue; // a running download's proxy
            fs.rmSync(path.join(bins.TMP, name), { recursive: true, force: true });
        }
    }
};

let timer = null;
const start = () => {
    try {
        sweep();
    } catch (err) {
        console.warn(`[Tools] download sweep failed: ${err.message}`);
    }
    if (!timer) {
        timer = setInterval(lifecycle.guard(() => {
            try {
                sweep();
            } catch {
                /* next time */
            }
        }), 10 * 60 * 1000);
        timer.unref?.();
    }
};

/** Kill every download and delete data/tools — the panel no longer runs on this machine. */
const leaveMachine = () => {
    for (const j of jobs.values()) {
        if (j.status === "queued" || j.status === "downloading" || j.status === "processing") j.status = "cancelled";
    }
    queue.length = 0;
    for (const child of children.values()) bins.killTree(child);
    for (const ctrl of aborts.values()) ctrl.abort();
    jobs.clear();
    // Give the killed processes a moment to let go of their files.
    setTimeout(() => {
        try {
            bins.wipe();
            console.log("[Tools] the panel left this machine — yt-dlp, ffmpeg and downloads deleted here");
        } catch (err) {
            console.error(`[Tools] could not delete data/tools: ${err.message}`);
        }
    }, children.size ? 2000 : 0).unref?.();
};
lifecycle.onFence(leaveMachine);

module.exports = {
    probe,
    create,
    createDirect,
    list,
    get,
    remove,
    fileFor,
    tools,
    updateNow,
    start,
    sweep,
    leaveMachine,
    // for tests
    checkUrl,
    optionsToArgs,
    shapeInfo,
    fileName,
    BLOCKED,
    isFbCdn,
};
