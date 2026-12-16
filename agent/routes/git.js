const express = require("express");
const fs = require("fs");
const router = express.Router();
const git = require("../services/git");
const { resolveSafe, resolveTarget, allowedRoots, isInside } = require("../utils/paths");

/**
 * POST /git/clone
 * body: { repoUrl, branch, root, dir }
 * Clones into {root}/{dir} — parent directories are created automatically.
 * Deliberately does NOT accept absPath: a fresh clone always belongs under a
 * configured root, and EXTRA_ROOTS exists for pre-existing folders only.
 */
router.post("/clone", async (req, res, next) => {
    try {
        const { repoUrl, branch, root, dir } = req.body;
        if (!repoUrl || !dir) return res.status(400).json({ error: "repoUrl and dir are required" });

        const targetPath = resolveSafe(root, dir);
        if (fs.existsSync(targetPath)) {
            return res.status(409).json({ error: "Target directory already exists" });
        }
        fs.mkdirSync(require("path").dirname(targetPath), { recursive: true });

        const output = await git.cloneRepo(repoUrl, targetPath, branch || "main");
        res.json({ output });
    } catch (err) {
        next(err);
    }
});

/**
 * POST /git/pull
 * body: { root, dir } | { absPath }
 */
router.post("/pull", async (req, res, next) => {
    try {
        const { dir, absPath } = req.body;
        if (!dir && !absPath) return res.status(400).json({ error: "dir or absPath is required" });

        const botPath = resolveTarget(req.body);
        if (!fs.existsSync(botPath)) return res.status(404).json({ error: "Directory not found" });

        const output = await git.pullRepo(botPath);
        res.json({ output });
    } catch (err) {
        next(err);
    }
});

/**
 * POST /git/remote
 * body: { root, dir } | { absPath }, from: "owner/name", to: "owner/name"
 * Points origin at a renamed repo (services/git.js setOrigin): only when it
 * now points at `from`; the URL keeps its form and host alias.
 */
router.post("/remote", async (req, res, next) => {
    try {
        const { dir, absPath, from, to } = req.body;
        if (!dir && !absPath) return res.status(400).json({ error: "dir or absPath is required" });

        const botPath = resolveTarget(req.body);
        if (!fs.existsSync(botPath)) return res.status(404).json({ error: "Directory not found" });

        res.json(await git.setOrigin(botPath, from, to));
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        next(err);
    }
});

/**
 * POST /git/install
 * body: { root, dir, installCommand, nodeVersion } | { absPath, installCommand, nodeVersion }
 * installCommand === null/"" skips the install (pre-built projects).
 * nodeVersion runs the command under that pinned Node (see services/nodeVersions).
 */
router.post("/install", async (req, res, next) => {
    try {
        const { dir, absPath, installCommand, nodeVersion } = req.body;
        if (!dir && !absPath) return res.status(400).json({ error: "dir or absPath is required" });

        const botPath = resolveTarget(req.body);
        if (!fs.existsSync(botPath)) return res.status(404).json({ error: "Directory not found" });

        const output = await git.installDeps(botPath, installCommand, nodeVersion || null);
        res.json({ output });
    } catch (err) {
        next(err);
    }
});

/**
 * GET /git/info?root&dir  |  ?absPath
 * origin URL + current branch of a checkout. Nulls when it is not a git repo.
 */
router.get("/info", async (req, res, next) => {
    try {
        const botPath = resolveTarget(req.query);
        if (!fs.existsSync(botPath)) return res.status(404).json({ error: "Directory not found" });
        res.json(await git.repoInfo(botPath));
    } catch (err) {
        next(err);
    }
});

const MAX_HEADS = 500;
const HEADS_AT_ONCE = 4;

/** The root a project's git may not climb above: the narrowest allowed root holding it. */
const ceilingOf = (botPath) =>
    allowedRoots()
        .filter((r) => isInside(botPath, r))
        .sort((a, b) => b.length - a.length)[0] || null;

/**
 * POST /git/heads   (1.18.0+)
 * body: { projects: [{ id, root, dir, startedAt } | { id, absPath, startedAt }] }
 * The commit each checkout is at and, for a process started (startedAt, ms)
 * before HEAD last moved, the commit it still runs — services/git.js headInfo.
 * Many projects per call: the Bots page asks each node once.
 * → { heads: { [id]: { sha, short, subject, committedAt, changedCount, changed, running } | { error } } }
 */
router.post("/heads", async (req, res, next) => {
    try {
        const projects = req.body?.projects;
        if (!Array.isArray(projects) || projects.length > MAX_HEADS) {
            return res.status(400).json({ error: `projects must be a list of at most ${MAX_HEADS}` });
        }
        const heads = new Map();
        const queue = projects.filter((p) => p && typeof p.id === "string" && p.id);
        const worker = async () => {
            for (let p = queue.shift(); p; p = queue.shift()) {
                try {
                    const botPath = resolveTarget(p);
                    if (!fs.existsSync(botPath)) {
                        heads.set(p.id, { error: "Directory not found" });
                        continue;
                    }
                    const startedAt = Number(p.startedAt) || null;
                    heads.set(p.id, await git.headInfo(botPath, { startedAt, ceiling: ceilingOf(botPath) }));
                } catch (err) {
                    heads.set(p.id, { error: err.message });
                }
            }
        };
        await Promise.all(Array.from({ length: HEADS_AT_ONCE }, worker));
        res.json({ heads: Object.fromEntries(heads) });
    } catch (err) {
        next(err);
    }
});

module.exports = router;
