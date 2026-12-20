#!/usr/bin/env node
/**
 * Checks for Tools → Video downloader (server/services/videoDownloader.js + the video
 * routes in routes/tools.js): links to private hosts are refused; download options become
 * the right yt-dlp arguments; a link's formats are shaped (portrait quality = short side,
 * Facebook's codec-less sd/hd = video + audio); a site refusing the panel's IP is asked
 * again through the Proxy Pool (feature "download", never the panel's own node), with the
 * proxy in a 0600 config file that is gone afterwards and the lease released; downloads
 * queue two at a time, report progress, can be cancelled, and hand out a ticket that opens
 * only their own file; a fence kills everything and wipes data/tools. yt-dlp, the Proxy
 * Pool and the lifecycle are stubbed.
 * Run:  node scripts/videoDownloader.test.js
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const assert = require("assert");
const express = require("express");
const { EventEmitter } = require("events");
const { PassThrough } = require("stream");

const stub = (rel, exports) => {
    const p = require.resolve(path.join(__dirname, "..", "server", rel));
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
};

const TMPROOT = fs.mkdtempSync(path.join(os.tmpdir(), "video-dl-test-"));
const ROOT = path.join(TMPROOT, "tools");
process.env.PANEL_NODE_ID = "node-panel";

// ── yt-dlp, scripted ─────────────────────────────────────────────────────────
// probeScript(args, route) → { code, stdout, stderr }; jobScript(child, args, dir) drives a download.
let probeScript = null;
let jobScript = null;
const runs = [];
const ffmpegRuns = [];
let wiped = 0;

// Facebook's video CDN for downloads from a page source: path → { status, bytes, slow }.
const { Response, ReadableStream } = globalThis;
const cdnFiles = {};
const fetched = [];
global.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    fetched.push({ url: String(url), ua: opts.headers?.["User-Agent"] });
    const f = cdnFiles[u.pathname];
    if (!f) return new Response("nope", { status: 404 });
    if (f.status && f.status !== 200) return new Response("denied", { status: f.status });
    if (f.slow) {
        // Bytes that keep coming until the download is aborted.
        const body = new ReadableStream({
            pull: (c) => new Promise((resolve) => setTimeout(() => (opts.signal?.aborted ? c.error(Object.assign(new Error("aborted"), { name: "AbortError" })) : c.enqueue(new Uint8Array(1000)), resolve()), 20)),
        });
        return new Response(body, { status: 200 });
    }
    return new Response(Buffer.alloc(f.bytes, 7), { status: 200, headers: { "content-length": String(f.bytes) } });
};
const fbcdn = (p) => `https://video.fsgn2-9.fna.fbcdn.net${p}?_nc_cat=1&oh=00_x&oe=6760a1b2`;
const bins = {
    ROOT,
    BIN: path.join(ROOT, "bin"),
    DOWNLOADS: path.join(ROOT, "downloads"),
    CACHE: path.join(ROOT, "cache"),
    TMP: path.join(ROOT, "tmp"),
    YTDLP: "yt-dlp",
    FFMPEG: "ffmpeg",
    ensure: async () => {},
    update: async () => ({ updated: false }),
    status: () => ({ installed: true }),
    isBusy: () => false,
    run: async (file, args) => {
        if (file === "ffmpeg") {
            ffmpegRuns.push(args);
            fs.writeFileSync(args[args.length - 1], "joined");
            return { code: 0, stdout: "", stderr: "" };
        }
        const conf = args.includes("--config-locations") ? args[args.indexOf("--config-locations") + 1] : null;
        const route = conf ? { file: conf, text: fs.readFileSync(conf, "utf8"), mode: fs.statSync(conf).mode & 0o777 } : null;
        runs.push({ args, route });
        return probeScript(args, route);
    },
    start: (file, args, { cwd }) => {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.exitCode = null;
        child.pid = 4242;
        child.finish = (code) => {
            child.exitCode = code;
            setImmediate(() => child.emit("close", code));
        };
        const conf = args.includes("--config-locations") ? args[args.indexOf("--config-locations") + 1] : null;
        runs.push({ args, route: conf ? { text: fs.readFileSync(conf, "utf8") } : null, child });
        const script = jobScript; // this test's script, even if the next test swaps it
        setImmediate(() => script(child, args, cwd));
        return child;
    },
    killTree: (child) => {
        if (child && child.exitCode === null) child.finish(137);
    },
    wipe: () => {
        wiped++;
        fs.rmSync(ROOT, { recursive: true, force: true });
    },
};
stub("services/videoBinaries", bins);

// ── Proxy Pool ───────────────────────────────────────────────────────────────
const ROUTES = [
    { id: "node-panel", label: "panel node", url: "http://proxy:k0@10.0.0.1:4200" },
    { id: "p1", label: "proxy.vn", url: "http://user:s3cret@1.2.3.4:8000" },
    { id: "n2", label: "VPS dio", url: "http://proxy:k2@5.6.7.8:4200" },
];
let poolRoutes = ROUTES;
const leases = [];
stub("services/proxyPool", {
    acquire: async (key, { feature, exclude = [] } = {}) => {
        const r = poolRoutes.find((x) => !exclude.includes(x.id));
        const lease = { key, feature, exclude: [...exclude], id: r?.id, released: null };
        leases.push(lease);
        if (!r) return { agent: null, source: null, proxyUrl: () => null, release: () => {} };
        return { source: { kind: "proxy", id: r.id, label: r.label }, proxyUrl: () => r.url, release: (o = {}) => (lease.released = o) };
    },
});
let fenceHook = null;
stub("services/lifecycle", { onFence: (fn) => (fenceHook = fn), guard: (fn) => fn });

const video = require("../server/services/videoDownloader");
const { panel, videoFile } = require("../server/routes/tools");

// ── Helpers ──────────────────────────────────────────────────────────────────
let failures = 0;
const test = async (name, fn) => {
    try {
        await fn();
        console.log(`  ✓ ${name}`);
    } catch (err) {
        failures++;
        console.log(`  ✗ ${name}\n    ${err.stack}`);
    }
};
const rejects = async (fn, status, re) => {
    try {
        await fn();
    } catch (err) {
        assert.strictEqual(err.status, status, `expected ${status}, got ${err.status}: ${err.message}`);
        if (re) assert.match(err.message, re);
        return err;
    }
    throw new Error(`expected HTTP ${status}, nothing was thrown`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms = 3000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (fn()) return;
        await sleep(10);
    }
    throw new Error("timed out waiting");
};
const argAfter = (args, flag) => args[args.indexOf(flag) + 1];

const YT = {
    id: "abc",
    extractor_key: "Youtube",
    title: "A / video: with *bad* chars?",
    uploader: "Someone",
    duration: 125,
    webpage_url: "https://www.youtube.com/watch?v=abc",
    thumbnail: "https://i.ytimg.com/vi/abc/hq.jpg",
    formats: [
        { format_id: "sb0", ext: "mhtml", protocol: "mhtml", vcodec: "none", acodec: "none" },
        { format_id: "140", ext: "m4a", vcodec: "none", acodec: "mp4a.40.2", resolution: "audio only", filesize: 1000 },
        { format_id: "137", ext: "mp4", vcodec: "avc1", acodec: "none", width: 1920, height: 1080, fps: 30 },
        { format_id: "18", ext: "mp4", vcodec: "avc1", acodec: "mp4a", width: 640, height: 360 },
    ],
    subtitles: { en: [{ name: "English", ext: "vtt" }], live_chat: [{}] },
    automatic_captions: { vi: [{ name: "Vietnamese" }], "en-orig": [{ name: "English (Original)" }] },
};

(async () => {
    console.log("Video downloader");

    await test("links: public http(s) only", async () => {
        assert.strictEqual(video.checkUrl(" https://youtu.be/abc "), "https://youtu.be/abc");
        await rejects(async () => video.checkUrl(""), 400, /Paste/);
        await rejects(async () => video.checkUrl("ftp://x.com/a"), 400, /http/);
        await rejects(async () => video.checkUrl("nonsense"), 400, /not a link/);
        for (const bad of ["http://localhost:4201/x", "http://127.0.0.1/a", "http://10.8.0.2/a", "http://192.168.1.5/", "http://172.20.0.1/", "http://[::1]/", "http://100.64.1.1/", "http://agent.internal/"]) {
            await rejects(async () => video.checkUrl(bad), 400, /private or local/);
        }
    });

    await test("options → yt-dlp arguments", async () => {
        const dir = "/d";
        const v = video.optionsToArgs({ kind: "video", quality: "1080", container: "mp4" }, dir);
        assert.strictEqual(argAfter(v.args, "-f"), "bv*+ba/b");
        assert.strictEqual(argAfter(v.args, "-S"), "res:1080,vcodec:h264,ext:mp4:m4a");
        assert.strictEqual(argAfter(v.args, "--merge-output-format"), "mp4");
        assert.strictEqual(argAfter(v.args, "--remux-video"), "mp4");
        assert.strictEqual(v.label, "1080p");
        const w = video.optionsToArgs({ kind: "video", container: "webm" }, dir);
        assert.strictEqual(argAfter(w.args, "-S"), "res,ext:webm:webm");
        assert.ok(!w.args.includes("--remux-video"), "WebM is never forced (H.264 cannot go in WebM)");
        const m = video.optionsToArgs({ kind: "videoOnly", quality: 720, container: "mkv" }, dir);
        assert.strictEqual(argAfter(m.args, "-f"), "bv/bv*");
        assert.strictEqual(argAfter(m.args, "-S"), "res:720");
        const a = video.optionsToArgs({ kind: "audio", audioFormat: "mp3", mp3Kbps: 320 }, dir);
        assert.deepStrictEqual(a.args.slice(0, 7), ["-f", "ba/b", "-x", "--audio-format", "mp3", "--audio-quality", "320K"]);
        assert.strictEqual(a.label, "audio 320k");
        const o = video.optionsToArgs({ kind: "audio", audioFormat: "best" }, dir);
        assert.ok(!o.args.includes("--audio-quality"));
        const t = video.optionsToArgs({ kind: "thumbnail", imageFormat: "png" }, dir);
        assert.ok(t.args.includes("--skip-download") && argAfter(t.args, "--convert-thumbnails") === "png");
        const s = video.optionsToArgs({ kind: "subtitles", subLang: "zh.Hans", subFormat: "vtt" }, dir);
        assert.strictEqual(argAfter(s.args, "--sub-langs"), "zh\\.Hans", "a code is matched literally, not as a regex");
        const f = video.optionsToArgs({ kind: "format", formatId: "137", withAudio: true }, dir);
        assert.strictEqual(argAfter(f.args, "-f"), "137+ba/137");
        for (const bad of [{ kind: "x" }, { kind: "video", quality: "999999" }, { kind: "video", container: "avi" }, { kind: "audio", audioFormat: "mp3", mp3Kbps: 64 }, { kind: "subtitles", subLang: "a b" }, { kind: "format", formatId: "1;rm" }]) {
            await rejects(async () => video.optionsToArgs(bad, dir), 400);
        }
    });

    await test("formats: shaped, portrait = short side, codec-less = video + audio", async () => {
        const info = video.shapeInfo(YT, null);
        assert.deepStrictEqual(info.formats.map((f) => f.id), ["18", "137", "140"], "storyboards out, best first");
        assert.deepStrictEqual(info.heights, [1080, 360]);
        assert.strictEqual(info.hasVideoOnly, true);
        assert.deepStrictEqual(info.subtitles.map((s) => s.code), ["en", "en-orig", "vi"]);
        const tt = video.shapeInfo({ formats: [{ format_id: "h264_720", ext: "mp4", vcodec: "h264", acodec: "aac", width: 720, height: 1280 }] });
        assert.deepStrictEqual(tt.heights, [720]);
        const fb = video.shapeInfo({ formats: [{ format_id: "sd", ext: "mp4" }, { format_id: "hd", ext: "mp4" }] });
        assert.ok(fb.formats.every((f) => f.video && f.audio));
        assert.strictEqual(fb.hasVideoOnly, false);
    });

    await test("probe: straight from the panel when the site answers", async () => {
        runs.length = 0;
        leases.length = 0;
        probeScript = () => ({ code: 0, stdout: JSON.stringify(YT), stderr: "" });
        const info = await video.probe("https://www.youtube.com/watch?v=abc");
        assert.strictEqual(info.title, YT.title);
        assert.strictEqual(info.via, null);
        assert.strictEqual(runs.length, 1);
        assert.strictEqual(runs[0].route, null);
        const a = runs[0].args;
        assert.deepStrictEqual(a.slice(-2), ["--", "https://www.youtube.com/watch?v=abc"], "the link comes after --, never read as an option");
        assert.ok(a.includes("--ignore-config") && a.includes("--no-playlist") && a.includes("--flat-playlist"));
        assert.match(argAfter(a, "--js-runtimes"), /^node:/);
        assert.strictEqual(leases.length, 0);
    });

    await test("probe: a bot check → asked again through the Proxy Pool, proxy in a 0600 file", async () => {
        runs.length = 0;
        leases.length = 0;
        probeScript = (args, route) =>
            route ? { code: 0, stdout: JSON.stringify(YT), stderr: "" } : { code: 1, stdout: "", stderr: "ERROR: [youtube] abc: Sign in to confirm you’re not a bot. Use --cookies…" };
        const info = await video.probe("https://www.youtube.com/watch?v=abc");
        assert.strictEqual(info.via, "proxy.vn");
        assert.strictEqual(runs.length, 2);
        assert.strictEqual(leases[0].feature, "download");
        assert.deepStrictEqual(leases[0].exclude, ["node-panel"], "never the panel's own node");
        assert.deepStrictEqual(leases[0].released, { failed: false });
        const route = runs[1].route;
        assert.strictEqual(route.text, '--proxy "http://user:s3cret@1.2.3.4:8000"\n');
        if (process.platform !== "win32") assert.strictEqual(route.mode, 0o600);
        assert.ok(!runs[1].args.some((x) => x.includes("s3cret")), "the password is not on the command line");
        assert.ok(!fs.existsSync(route.file), "the config file is removed");
    });

    await test("probe: every route refused → says so; a broken proxy moves on; credentials hidden", async () => {
        runs.length = 0;
        leases.length = 0;
        probeScript = (args, route) =>
            !route
                ? { code: 1, stdout: "", stderr: "ERROR: HTTP Error 429: Too Many Requests" }
                : route.text.includes("1.2.3.4")
                  ? { code: 1, stdout: "", stderr: "ERROR: Unable to download: Failed to connect over proxy http://user:s3cret@1.2.3.4:8000" }
                  : { code: 1, stdout: "", stderr: "ERROR: HTTP Error 429: Too Many Requests" };
        const err = await rejects(() => video.probe("https://www.youtube.com/watch?v=abc"), 422, /also refused through 2 proxy routes/);
        assert.ok(!err.message.includes("s3cret"));
        assert.strictEqual(runs.length, 3);
        assert.deepStrictEqual(leases.map((l) => l.released), [{ failed: true }, { failed: true }]);
        assert.deepStrictEqual(leases[1].exclude, ["node-panel", "p1"]);
    });

    await test("probe: no proxy for downloads, other errors, playlists", async () => {
        poolRoutes = [ROUTES[0]]; // only the panel's own node — excluded
        probeScript = () => ({ code: 1, stdout: "", stderr: "ERROR: Sign in to confirm you're not a bot" });
        await rejects(() => video.probe("https://www.youtube.com/watch?v=abc"), 422, /no proxy is set up for video downloads/);
        poolRoutes = ROUTES;
        runs.length = 0;
        probeScript = () => ({ code: 1, stdout: "", stderr: "WARNING: x\nERROR: [generic] Unsupported URL: https://example.com/" });
        await rejects(() => video.probe("https://example.com/"), 422, /^\[generic\] Unsupported URL/);
        assert.strictEqual(runs.length, 1, "not retried through a proxy");
        probeScript = () => ({ code: 0, stdout: JSON.stringify({ _type: "playlist", entries: [] }), stderr: "" });
        await rejects(() => video.probe("https://www.youtube.com/playlist?list=x"), 422, /playlist/);
    });

    // ── Downloads ────────────────────────────────────────────────────────────
    const finishWith = (name, bytes = 10, lines = []) => (child, args, dir) => {
        for (const l of lines) child.stdout.write(`${l}\n`);
        fs.writeFileSync(path.join(dir, name), Buffer.alloc(bytes, 1));
        fs.writeFileSync(path.join(dir, "media.f137.mp4.part"), "x");
        child.finish(0);
    };

    let doneJob = null;
    await test("download: progress, the file, its name and ticket", async () => {
        runs.length = 0;
        const seen = [];
        jobScript = (child, args, dir) => {
            child.stdout.write("[info] abc: Downloading 1 format(s): 137+140\n");
            child.stdout.write(`[download] Destination: ${dir}/media.f137.mp4\n`);
            child.stdout.write("VDL downloading 500 1000 NA 250.5 2\n");
            setTimeout(() => {
                seen.push(JSON.stringify(video.get(job.id).progress), video.get(job.id).status);
                child.stdout.write(`[download] Destination: ${dir}/media.f140.m4a\n`);
                child.stdout.write("VDL finished 1000 NA 1100 NA NA\n");
                child.stdout.write(`[Merger] Merging formats into "${dir}/media.mp4"\n`);
                setTimeout(() => {
                    seen.push(video.get(job.id).status, JSON.stringify(video.get(job.id).progress));
                    finishWith("media.mp4", 2048)(child, args, dir);
                }, 30);
            }, 30);
        };
        const job = await video.create({ url: "https://www.youtube.com/watch?v=abc", title: YT.title, site: "Youtube", kind: "video", quality: 1080, container: "mp4" });
        assert.ok(["queued", "downloading"].includes(job.status), job.status);
        await waitFor(() => video.get(job.id).status === "done");
        assert.deepStrictEqual(JSON.parse(seen[0]), { part: 1, parts: 2, downloaded: 500, total: 1000, speed: 250.5, eta: 2 });
        assert.strictEqual(seen[1], "downloading");
        assert.strictEqual(seen[2], "processing");
        assert.deepStrictEqual(JSON.parse(seen[3]), { part: 2, parts: 2, downloaded: 1000, total: 1100, speed: null, eta: null });
        const j = video.get(job.id);
        assert.strictEqual(j.file.name, "A video with bad chars (1080p).mp4");
        assert.strictEqual(j.file.size, 2048);
        assert.match(j.downloadUrl, new RegExp(`^/api/tools/video/file/${job.id}\\?t=[0-9a-f]{48}$`));
        assert.ok(j.expiresAt - j.finishedAt === 60 * 60 * 1000);
        const a = runs[0].args;
        assert.strictEqual(argAfter(a, "--max-filesize"), "4G");
        assert.strictEqual(argAfter(a, "--match-filter"), "!is_live");
        assert.strictEqual(argAfter(a, "--playlist-items"), "1");
        assert.deepStrictEqual(a.slice(-2), ["--", "https://www.youtube.com/watch?v=abc"]);
        const ticket = j.downloadUrl.split("t=")[1];
        assert.ok(video.fileFor(job.id, ticket));
        assert.strictEqual(video.fileFor(job.id, ticket.replace(/^./, (c) => (c === "a" ? "b" : "a"))), null);
        assert.strictEqual(video.fileFor(job.id, undefined), null);
        assert.strictEqual(video.fileFor("nope", ticket), null);
        doneJob = j;
    });

    await test("download: two at a time, the rest wait", async () => {
        const held = [];
        jobScript = (child, args, dir) => held.push({ child, args, dir });
        const mk = () => video.create({ url: "https://www.tiktok.com/@a/video/1", title: "t", kind: "audio" });
        const [a, b, c] = [await mk(), await mk(), await mk()];
        await waitFor(() => held.length === 2);
        await sleep(30);
        assert.strictEqual(held.length, 2);
        assert.strictEqual(video.get(c.id).status, "queued");
        finishWith("media.mp3")(held[0].child, held[0].args, held[0].dir);
        await waitFor(() => held.length === 3);
        for (const h of held.slice(1)) finishWith("media.mp3")(h.child, h.args, h.dir);
        await waitFor(() => [a, b, c].every((x) => video.get(x.id).status === "done"));
    });

    await test("download: cancel stops it and deletes its folder", async () => {
        let held = null;
        jobScript = (child, args, dir) => {
            held = { child, dir };
            child.stdout.write("VDL downloading 10 100 NA 5 18\n");
        };
        const j = await video.create({ url: "https://www.youtube.com/watch?v=abc", title: "x", kind: "video" });
        await waitFor(() => held && video.get(j.id).status === "downloading");
        video.remove(j.id);
        await waitFor(() => video.get(j.id).finishedAt);
        assert.strictEqual(video.get(j.id).status, "cancelled");
        assert.ok(!fs.existsSync(held.dir));
        // A finished one is forgotten with its file.
        const r = video.remove(j.id);
        assert.deepStrictEqual(r, { removed: true });
        await rejects(async () => video.get(j.id), 404);
    });

    // Tools is open to staff (user, 2026-12-20): who started a job decides who sees it.
    const LAN = { kind: "staff", staff: { userId: "953525563878948914", userTag: "lan" }, session: { id: 1 } };
    const MINH = { kind: "staff", staff: { userId: "612880338590498816", userTag: null }, session: { id: 2 } };
    const OWNER = { kind: "owner", username: "admin" };

    await test("download: staff see and remove only their own; the owner sees all, with who", async () => {
        jobScript = finishWith("media.mp3");
        const mk = (title, who) => video.create({ url: "https://www.tiktok.com/@a/video/1", title, kind: "audio" }, who);
        const a = await mk("lan's", LAN);
        const b = await mk("minh's", MINH);
        const o = await mk("owner's", OWNER);
        await waitFor(() => [a, b, o].every((x) => video.get(x.id).status === "done"));
        assert.strictEqual(a.by, null, "the one who started it is not told it was them");
        const ids = (who) => video.list(who).map((j) => j.id);
        assert.deepStrictEqual(ids(LAN), [a.id]);
        assert.deepStrictEqual(ids(MINH), [b.id]);
        assert.ok([a.id, b.id, o.id].every((id) => ids(OWNER).includes(id)));
        assert.ok(ids(OWNER).includes(doneJob.id), "jobs from before (no who) are the owner's");
        assert.deepStrictEqual(ids(undefined), ids(OWNER));
        const byOwner = Object.fromEntries(video.list(OWNER).map((j) => [j.id, j.by]));
        assert.strictEqual(byOwner[a.id], "lan");
        assert.strictEqual(byOwner[b.id], MINH.staff.userId); // no tag yet: the ID
        assert.strictEqual(byOwner[o.id], null);
        assert.strictEqual(video.get(a.id, LAN).by, null);
        assert.ok(video.get(a.id, LAN).downloadUrl);
        // Someone else's job is no job at all, for reading and for removing.
        await rejects(async () => video.get(b.id, LAN), 404);
        await rejects(async () => video.get(o.id, LAN), 404);
        await rejects(async () => video.remove(b.id, LAN), 404);
        assert.strictEqual(video.get(b.id, OWNER).status, "done");
        // A staff identity without an ID owns nothing.
        assert.deepStrictEqual(video.list({ kind: "staff", staff: {} }), []);
        assert.deepStrictEqual(video.remove(a.id, LAN), { removed: true });
        assert.deepStrictEqual(video.remove(b.id, OWNER), { removed: true });
        assert.deepStrictEqual(ids(MINH), []);
        video.remove(o.id, OWNER);
    });

    await test("download: failures say why and leave nothing", async () => {
        let dir = null;
        jobScript = (child, args, d) => {
            dir = d;
            child.stderr.write("ERROR: [TikTok] 1: Video not available, status code 10204\n");
            child.finish(1);
        };
        const j = await video.create({ url: "https://www.tiktok.com/@a/video/1", title: "x", kind: "video" });
        await waitFor(() => video.get(j.id).status === "failed");
        assert.strictEqual(video.get(j.id).error, "[TikTok] 1: Video not available, status code 10204");
        assert.ok(!fs.existsSync(dir));
        jobScript = (child) => {
            child.stdout.write("[download] abc does not pass filter (!is_live), skipping ..\n");
            child.stderr.write("abc does not pass filter (!is_live)\n");
            child.finish(0);
        };
        const live = await video.create({ url: "https://www.youtube.com/watch?v=live", title: "x", kind: "video" });
        await waitFor(() => video.get(live.id).status === "failed");
        assert.match(video.get(live.id).error, /Live streams/);
    });

    await test("download: refused → the whole download goes through the leased proxy", async () => {
        runs.length = 0;
        leases.length = 0;
        jobScript = (child, args, dir) => {
            if (!args.includes("--config-locations")) {
                child.stderr.write("ERROR: [youtube] abc: Sign in to confirm you're not a bot\n");
                return child.finish(1);
            }
            assert.strictEqual(leases[leases.length - 1].released, null, "the lease is held while downloading");
            finishWith("media.mp4")(child, args, dir);
        };
        const j = await video.create({ url: "https://www.youtube.com/watch?v=abc", title: "x", kind: "video" });
        await waitFor(() => ["done", "failed"].includes(video.get(j.id).status));
        assert.strictEqual(video.get(j.id).status, "done", video.get(j.id).error);
        assert.strictEqual(video.get(j.id).via, "proxy.vn");
        assert.deepStrictEqual(leases[0].released, { failed: false });
        // useProxy (the probe needed one): no direct try first.
        runs.length = 0;
        const k = await video.create({ url: "https://www.youtube.com/watch?v=abc", title: "x", kind: "video", useProxy: true });
        await waitFor(() => video.get(k.id).status === "done");
        assert.strictEqual(runs.length, 1);
        assert.ok(runs[0].route);
    });

    // ── Links from a page source (Facebook private posts) ────────────────────
    await test("page source: one MP4 with sound, fetched and named", async () => {
        cdnFiles["/v/t42/hd_n.mp4"] = { bytes: 5000 };
        fetched.length = 0;
        const j = await video.createDirect({ parts: [{ url: fbcdn("/v/t42/hd_n.mp4"), kind: "av" }], title: "Group clip", label: "HD MP4" });
        assert.strictEqual(j.site, "Facebook");
        await waitFor(() => ["done", "failed"].includes(video.get(j.id).status));
        const d = video.get(j.id);
        assert.strictEqual(d.status, "done", d.error);
        assert.strictEqual(d.file.name, "Group clip (HD MP4).mp4");
        assert.strictEqual(d.file.size, 5000);
        assert.match(fetched[0].ua, /Mozilla/);
        assert.ok(!JSON.stringify(video.list()).includes("fbcdn"), "the signed links are never sent back to the page");
    });

    await test("page source: picture + sound joined by ffmpeg, the parts removed", async () => {
        cdnFiles["/v/t42/v1080_n.mp4"] = { bytes: 9000 };
        cdnFiles["/v/t42/a_n.mp4"] = { bytes: 1000 };
        ffmpegRuns.length = 0;
        const j = await video.createDirect({ parts: [{ url: fbcdn("/v/t42/v1080_n.mp4"), kind: "video" }, { url: fbcdn("/v/t42/a_n.mp4"), kind: "audio" }], title: "Clip", label: "1080p with sound" });
        await waitFor(() => ["done", "failed"].includes(video.get(j.id).status));
        const d = video.get(j.id);
        assert.strictEqual(d.status, "done", d.error);
        const a = ffmpegRuns[0];
        assert.deepStrictEqual(a.filter((x) => x === "-i").length, 2);
        assert.match(a[a.indexOf("-i") + 1], /part0\.mp4$/);
        assert.match(a[a.lastIndexOf("-i") + 1], /part1\.m4a$/);
        assert.deepStrictEqual(a.slice(a.indexOf("-map"), a.indexOf("-map") + 4), ["-map", "0:v:0", "-map", "1:a:0"]);
        assert.strictEqual(a[a.indexOf("-c") + 1], "copy", "copied, not re-encoded");
        assert.deepStrictEqual(fs.readdirSync(path.join(bins.DOWNLOADS, j.id)), ["media.mp4"]);
        assert.strictEqual(d.file.name, "Clip (1080p with sound).mp4");
    });

    await test("page source: only https fbcdn.net, one or a picture + sound pair", async () => {
        const bad = async (parts, re) => rejects(() => video.createDirect({ parts }), 400, re);
        await bad([{ url: "https://evil.example/v.mp4", kind: "av" }], /fbcdn\.net/);
        await bad([{ url: "http://video.fbcdn.net/v.mp4", kind: "av" }], /fbcdn\.net/);
        await bad([{ url: "https://fbcdn.net.evil.example/v.mp4", kind: "av" }], /fbcdn\.net/);
        await bad([{ url: "https://user:pw@video.fbcdn.net/v.mp4", kind: "av" }], /fbcdn\.net/);
        await bad([{ url: fbcdn("/a"), kind: "video" }, { url: fbcdn("/b"), kind: "video" }], /one picture and one sound/);
        await bad([{ url: fbcdn("/a"), kind: "av" }, { url: fbcdn("/b"), kind: "av" }, { url: fbcdn("/c"), kind: "av" }], /Pick one/);
        await bad([], /Pick one/);
        await bad([{ url: fbcdn("/a"), kind: "exe" }], /Unknown stream kind/);
    });

    await test("page source: an expired link says to copy the page again", async () => {
        cdnFiles["/v/t42/old_n.mp4"] = { status: 403 };
        const j = await video.createDirect({ parts: [{ url: fbcdn("/v/t42/old_n.mp4"), kind: "av" }] });
        await waitFor(() => video.get(j.id).status === "failed");
        assert.match(video.get(j.id).error, /refused the link \(HTTP 403\).*copy the page source again/);
        assert.ok(!fs.existsSync(path.join(bins.DOWNLOADS, j.id)));
    });

    await test("page source: cancel stops the transfer and deletes its folder", async () => {
        cdnFiles["/v/t42/slow_n.mp4"] = { slow: true };
        const j = await video.createDirect({ parts: [{ url: fbcdn("/v/t42/slow_n.mp4"), kind: "av" }] });
        await waitFor(() => (video.get(j.id).progress?.downloaded || 0) > 0);
        video.remove(j.id);
        await waitFor(() => video.get(j.id).finishedAt);
        await sleep(100);
        assert.strictEqual(video.get(j.id).status, "cancelled");
        assert.ok(!fs.existsSync(path.join(bins.DOWNLOADS, j.id)));
    });

    // ── Routes ───────────────────────────────────────────────────────────────
    const app = express();
    app.use(express.json());
    app.use("/api/tools/video/file", videoFile);
    // signedInAuth's stand-in: the owner, or the staff member named in x-test-as.
    const AS = { lan: LAN, minh: MINH };
    app.use("/api/tools", (req, res, next) => ((req.auth = AS[req.headers["x-test-as"]] || OWNER), next()), panel);
    const server = await new Promise((res) => {
        const s = app.listen(0, () => res(s));
    });
    const { port } = server.address();
    const call = (method, p, body, as) =>
        new Promise((resolve, reject) => {
            const data = body ? JSON.stringify(body) : null;
            const headers = { ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}), ...(as ? { "x-test-as": as } : {}) };
            const req = http.request({ port, path: p, method, headers }, (res) => {
                const chunks = [];
                res.on("data", (c) => chunks.push(c));
                res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, raw: Buffer.concat(chunks) }));
            });
            req.on("error", reject);
            if (data) req.write(data);
            req.end();
        });

    await test("route: the file with its ticket, nothing without", async () => {
        const ok = await call("GET", doneJob.downloadUrl);
        assert.strictEqual(ok.status, 200);
        assert.strictEqual(ok.raw.length, 2048);
        assert.match(ok.headers["content-disposition"], /attachment; filename="A video with bad chars \(1080p\)\.mp4"/);
        assert.strictEqual(ok.headers["cache-control"], "no-store");
        const bad = await call("GET", `/api/tools/video/file/${doneJob.id}?t=nope`);
        assert.strictEqual(bad.status, 404);
        const none = await call("GET", `/api/tools/video/file/${doneJob.id}`);
        assert.strictEqual(none.status, 404);
    });

    await test("route: probe / jobs answer, errors are { error }", async () => {
        probeScript = () => ({ code: 0, stdout: JSON.stringify(YT), stderr: "" });
        const p = await call("POST", "/api/tools/video/probe", { url: "https://www.youtube.com/watch?v=abc" });
        assert.strictEqual(p.status, 200);
        assert.strictEqual(JSON.parse(p.raw).title, YT.title);
        const bad = await call("POST", "/api/tools/video/probe", { url: "http://127.0.0.1:4201/" });
        assert.strictEqual(bad.status, 400);
        assert.match(JSON.parse(bad.raw).error, /private or local/);
        const list = await call("GET", "/api/tools/video/jobs");
        assert.ok(JSON.parse(list.raw).length >= 1);
        assert.ok(!list.raw.toString().includes('"ticket"'), "the ticket only travels inside downloadUrl");
        const nf = await call("GET", "/api/tools/video/jobs/nope");
        assert.strictEqual(nf.status, 404);
        const direct = await call("POST", "/api/tools/video/direct", { parts: [{ url: "https://evil.example/v.mp4", kind: "av" }] });
        assert.strictEqual(direct.status, 400);
        assert.match(JSON.parse(direct.raw).error, /fbcdn\.net/);
    });

    await test("route: a staff member's jobs are theirs; the owner's list names them", async () => {
        jobScript = finishWith("media.mp3");
        const made = await call("POST", "/api/tools/video/jobs", { url: "https://www.tiktok.com/@a/video/1", title: "from lan", kind: "audio" }, "lan");
        assert.strictEqual(made.status, 200);
        const id = JSON.parse(made.raw).id;
        await waitFor(() => video.get(id).status === "done");
        const lan = JSON.parse((await call("GET", "/api/tools/video/jobs", null, "lan")).raw);
        assert.deepStrictEqual(lan.map((j) => j.id), [id]);
        assert.strictEqual(lan[0].by, null);
        assert.strictEqual(JSON.parse((await call("GET", "/api/tools/video/jobs", null, "minh")).raw).length, 0);
        assert.strictEqual((await call("GET", `/api/tools/video/jobs/${id}`, null, "minh")).status, 404);
        assert.strictEqual((await call("DELETE", `/api/tools/video/jobs/${id}`, null, "minh")).status, 404);
        const owner = JSON.parse((await call("GET", "/api/tools/video/jobs")).raw);
        assert.strictEqual(owner.find((j) => j.id === id).by, "lan");
        assert.ok(owner.length > 1);
        // The file itself still opens with its ticket alone (a plain link carries no login).
        assert.strictEqual((await call("GET", lan[0].downloadUrl)).status, 200);
        assert.strictEqual((await call("DELETE", `/api/tools/video/jobs/${id}`, null, "lan")).status, 200);
    });

    await test("fence: downloads are killed and data/tools is wiped", async () => {
        let held = null;
        jobScript = (child) => (held = child);
        const j = await video.create({ url: "https://www.youtube.com/watch?v=abc", title: "x", kind: "video" });
        await waitFor(() => held);
        assert.ok(fs.existsSync(ROOT));
        fenceHook({ reason: "moved" });
        await waitFor(() => wiped === 1, 4000);
        assert.ok(!fs.existsSync(ROOT));
        assert.strictEqual(held.exitCode, 137);
        await rejects(async () => video.get(j.id), 404);
        assert.deepStrictEqual(video.list(), []);
    });

    server.close();
    fs.rmSync(TMPROOT, { recursive: true, force: true });
    console.log(failures ? `\n${failures} failed` : "\nall passed");
    process.exit(failures ? 1 : 0);
})();
