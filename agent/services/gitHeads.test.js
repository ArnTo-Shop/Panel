/**
 * Checks for POST /git/heads (services/git.js headInfo): the commit a
 * project's checkout is at, the tracked files changed since, and — for a
 * process started before HEAD last moved — the commit it still runs, read
 * from HEAD's reflog. Runs real git in a temp folder (skipped when git is not
 * on PATH), plus the route over HTTP with a temp BOTS_ROOT_DIR.
 * Run:  node agent/services/gitHeads.test.js
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { execFileSync } = require("child_process");

const git = require("./git");

let failures = 0;
const test = async (name, fn) => {
    try {
        await fn();
        console.log(`  ok  ${name}`);
    } catch (err) {
        failures++;
        console.log(`  FAIL ${name}\n       ${err.message}`);
    }
};

const hasGit = () => {
    try {
        execFileSync("git", ["--version"], { stdio: "ignore" });
        return true;
    } catch {
        return false;
    }
};

const ENV = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com",
};
const g = (dir, ...args) => execFileSync("git", args, { cwd: dir, env: ENV }).toString().trim();

/** A repo with one commit per subject; → { dir, shas[] } */
const repoWith = (subjects, parent = os.tmpdir()) => {
    const dir = fs.mkdtempSync(path.join(parent, "git-heads-"));
    g(dir, "init", "-q");
    g(dir, "config", "core.autocrlf", "false");
    const shas = [];
    subjects.forEach((s, i) => {
        fs.writeFileSync(path.join(dir, "index.js"), `// ${i}\n`);
        g(dir, "add", "index.js");
        g(dir, "commit", "-q", "-m", s);
        shas.push(g(dir, "rev-parse", "HEAD"));
    });
    return { dir, shas };
};

const reflogPath = (dir) => path.join(dir, ".git", "logs", "HEAD");
/** Rewrite the reflog's times: entry i gets times[i] (unix seconds). */
const setReflogTimes = (dir, times) => {
    const lines = fs.readFileSync(reflogPath(dir), "utf8").split("\n").filter(Boolean);
    const out = lines.map((line, i) => {
        const [left, msg] = line.split("\t");
        const f = left.split(" ");
        f[f.length - 2] = String(times[i]);
        return `${f.join(" ")}\t${msg}`;
    });
    fs.writeFileSync(reflogPath(dir), out.join("\n") + "\n");
};

(async () => {
    if (!hasGit()) {
        console.log("  skip git heads checks — git is not on PATH");
        return;
    }

    await test("HEAD: sha, short, subject, commit time; no process → running null", async () => {
        const { dir, shas } = repoWith(["first", "Fix the thing: ünïcode ✓"]);
        const h = await git.headInfo(dir);
        assert.strictEqual(h.sha, shas[1]);
        assert.ok(shas[1].startsWith(h.short) && h.short.length >= 7);
        assert.strictEqual(h.subject, "Fix the thing: ünïcode ✓");
        assert.ok(Math.abs(h.committedAt - Date.now()) < 120_000);
        assert.strictEqual(h.changedCount, 0);
        assert.deepStrictEqual(h.changed, []);
        assert.strictEqual(h.running, null);
    });

    await test("tracked files changed since the commit are listed; untracked ones are not", async () => {
        const { dir } = repoWith(["first"]);
        fs.writeFileSync(path.join(dir, "index.js"), "// edited\n");
        fs.writeFileSync(path.join(dir, "data.json"), "{}");
        const h = await git.headInfo(dir);
        assert.strictEqual(h.changedCount, 1);
        assert.deepStrictEqual(h.changed, ["index.js"]);
    });

    await test("process started before the last pull → running is the commit it started on", async () => {
        const { dir, shas } = repoWith(["one", "two", "three"]);
        // commit one at t=1000, two at t=2000, three at t=3000 (seconds)
        setReflogTimes(dir, [1000, 2000, 3000]);
        const h = await git.headInfo(dir, { startedAt: 2500 * 1000 });
        assert.strictEqual(h.sha, shas[2]);
        assert.ok(h.running, "running should be set");
        assert.strictEqual(h.running.sha, shas[1]);
        assert.strictEqual(h.running.subject, "two");
        assert.strictEqual(h.running.committedAt > 0, true);
    });

    await test("process started after the last move → it runs HEAD (running null)", async () => {
        const { dir } = repoWith(["one", "two"]);
        setReflogTimes(dir, [1000, 2000]);
        assert.strictEqual((await git.headInfo(dir, { startedAt: 2000 * 1000 + 800 })).running, null);
        assert.strictEqual((await git.headInfo(dir, { startedAt: 9999 * 1000 })).running, null);
    });

    await test("a move in the same second as the start counts as before it", async () => {
        const { dir } = repoWith(["one", "two"]);
        setReflogTimes(dir, [1000, 2000]);
        // pull at 2000.x, restart at 2000.3 → runs HEAD
        assert.strictEqual((await git.headInfo(dir, { startedAt: 2000 * 1000 + 300 })).running, null);
    });

    await test("moved away and back since the start → it runs HEAD", async () => {
        const { dir, shas } = repoWith(["one", "two"]);
        g(dir, "reset", "-q", "--hard", shas[0]);
        g(dir, "reset", "-q", "--hard", shas[1]);
        setReflogTimes(dir, [1000, 2000, 3000, 4000]);
        assert.strictEqual((await git.headInfo(dir, { startedAt: 2500 * 1000 })).running, null);
    });

    await test("no reflog → HEAD only, no error", async () => {
        const { dir, shas } = repoWith(["one", "two"]);
        fs.rmSync(reflogPath(dir));
        const h = await git.headInfo(dir, { startedAt: 1 });
        assert.strictEqual(h.sha, shas[1]);
        assert.strictEqual(h.running, null);
    });

    await test("a reflog sha that is not a sha never reaches git", () => {
        const line = (old, ts) => `${old} ${"b".repeat(40)} Test <t@e.x> ${ts} +0700\tpull: Fast-forward`;
        assert.strictEqual(git.shaAtStart(line("--output=/tmp/x", 3000), 1000), null);
        assert.strictEqual(git.shaAtStart(line("0".repeat(40), 3000), 1000), null);
        assert.strictEqual(git.shaAtStart(line("A".repeat(40), 3000), 1000), "a".repeat(40));
        assert.strictEqual(git.shaAtStart(line("a".repeat(40), 3000), 3000 * 1000), null);
        assert.strictEqual(git.shaAtStart("garbage\n\n", 1), null);
    });

    await test("not a repo → { error } in English; git does not climb above the ceiling", async () => {
        const outer = repoWith(["outer"]);
        const inner = path.join(outer.dir, "plain");
        fs.mkdirSync(inner);
        const h = await git.headInfo(inner, { ceiling: outer.dir });
        assert.ok(h.error && /not a git repository/i.test(h.error), JSON.stringify(h));
        // Without the ceiling git would have found the outer repo:
        assert.strictEqual((await git.headInfo(inner)).sha, outer.shas[0]);
    });

    await test("empty repo → { error }", async () => {
        const { dir } = repoWith([]);
        const h = await git.headInfo(dir);
        assert.ok(h.error && !h.sha, JSON.stringify(h));
    });

    // ── The route ────────────────────────────────────────────────────────────
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-heads-root-"));
    process.env.BOTS_ROOT_DIR = root;
    const express = require("express");
    const app = express();
    app.use(express.json());
    app.use("/git", require("../routes/git"));
    const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    const post = (body) =>
        new Promise((resolve, reject) => {
            const data = JSON.stringify(body);
            const req = http.request(
                { host: "127.0.0.1", port: server.address().port, method: "POST", path: "/git/heads", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) } },
                (res) => {
                    let s = "";
                    res.on("data", (c) => (s += c));
                    res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(s) }));
                },
            );
            req.on("error", reject);
            req.end(data);
        });

    await test("route: one call answers several projects, each on its own", async () => {
        fs.mkdirSync(path.join(root, "buyer1"));
        const a = repoWith(["a1", "a2"], path.join(root, "buyer1"));
        const plain = path.join(root, "buyer1", "plain");
        fs.mkdirSync(plain);
        const r = await post({
            projects: [
                { id: "a", root: "bots", dir: `buyer1/${path.basename(a.dir)}`, startedAt: null },
                { id: "plain", root: "bots", dir: "buyer1/plain" },
                { id: "gone", root: "bots", dir: "buyer1/nope" },
                { id: "escape", root: "bots", dir: "../../etc" },
                { id: "outside", absPath: os.tmpdir() },
                { root: "bots", dir: "buyer1/plain" }, // no id → skipped
            ],
        });
        assert.strictEqual(r.status, 200);
        const h = r.body.heads;
        assert.deepStrictEqual(Object.keys(h).sort(), ["a", "escape", "gone", "outside", "plain"]);
        assert.strictEqual(h.a.sha, a.shas[1]);
        assert.ok(/not a git repository/i.test(h.plain.error), JSON.stringify(h.plain));
        assert.strictEqual(h.gone.error, "Directory not found");
        assert.strictEqual(h.escape.error, "Invalid path");
        assert.ok(/outside every allowed root/.test(h.outside.error), JSON.stringify(h.outside));
    });

    await test("route: projects must be a list", async () => {
        assert.strictEqual((await post({})).status, 400);
        assert.strictEqual((await post({ projects: "x" })).status, 400);
        assert.strictEqual((await post({ projects: new Array(501).fill({ id: "x" }) })).status, 400);
    });

    server.close();
})().then(() => {
    console.log(failures ? `\n${failures} failed` : "\nall passed");
    process.exit(failures ? 1 : 0);
});
