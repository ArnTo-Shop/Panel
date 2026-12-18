/**
 * questMonthly.js
 * Monthly quest subscriptions on the panel (ported from arnto-auto). arnto-auto keeps
 * payment; when a monthly plan is paid it calls activate() here. The panel then runs
 * ALL quests for active subscribers on the schedule (default Tue/Sat 09:00) + a daily
 * enroll scan (default 03:00), and webhooks quest events back to arnto-auto (DM the
 * buyer). The schedule, the pause switch and "run now" live in questSettings and are
 * driven from /quests.
 *
 * DB model `quest_monthly`: { _id, accountId, username, tokenEncrypted, tokenIv,
 *   tokenTag, monthlyExpiresAt, webhookUrl, webhookBotId, ref, addedAt, updatedAt }
 *
 * RETENTION — an expired plan is kept ONE WEEK so the customer can still renew
 * (activate() extends monthlyExpiresAt). Past that grace window an un-renewed plan is
 * erased by the hourly sweep: record, encrypted token and live quest state all go.
 *
 * LAST ERROR — key `quest_monthly_outcome`: { [accountId]: { status, error, at } } for
 * the accounts whose last pass failed (status "token_dead" | "error"). /quests shows
 * it until a pass gets through or the plan is activated again with a working token.
 * A dead token is told to the buyer once (key `quest_monthly_told`, see _told).
 */

const crypto = require("crypto");
const db = require("../db");
const questService = require("./questService");
const questSettings = require("./questSettings");
const proxyPool = require("./proxyPool");
const routeSlots = require("./routeSlots");
const lifecycle = require("./lifecycle");
const callbacks = require("./callbackService");
const shopOrders = require("./autoShopOrders");
const pricingStore = require("./pricingStore");
const {
    QuestAutocompleter,
    resolveDiscordAccount,
    isInvalidTokenError,
    summarizeQuest,
    _fields,
} = require("./questEngine");

const MODEL = "quest_monthly";
const MONTH_MS = 30 * 24 * 60 * 60 * 1000;
// An expired plan stays listed so the customer can still renew it; one week after it
// ended without a renewal the record (encrypted token included) is erased by the sweep.
const GRACE_DAYS = Math.max(1, parseInt(process.env.MONTHLY_GRACE_DAYS || "7", 10) || 7);
const GRACE_MS = GRACE_DAYS * 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const { isEnrolled, isCompleted, isCompletable, getQuestName, getTaskType } = _fields;

// ── token crypto (same scheme as questService) ──────────────────────────────────
const ALGO = "aes-256-gcm";
const _key = () =>
    crypto
        .createHash("sha256")
        .update(process.env.QUEST_ENC_SECRET || process.env.JWT_SECRET || "quest-fallback-secret")
        .digest();
function _encrypt(token) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv(ALGO, _key(), iv);
    const enc = Buffer.concat([c.update(String(token), "utf8"), c.final()]);
    return { tokenEncrypted: enc.toString("base64"), tokenIv: iv.toString("base64"), tokenTag: c.getAuthTag().toString("base64") };
}
function _decrypt(r) {
    try {
        const d = crypto.createDecipheriv(ALGO, _key(), Buffer.from(r.tokenIv, "base64"));
        d.setAuthTag(Buffer.from(r.tokenTag, "base64"));
        return Buffer.concat([d.update(Buffer.from(r.tokenEncrypted, "base64")), d.final()]).toString("utf8");
    } catch {
        return null;
    }
}
function _expiresMs(r) {
    return new Date(r?.monthlyExpiresAt ?? 0).getTime(); // NaN when the field is unusable
}
function _isActive(r) {
    return _expiresMs(r) > Date.now();
}
/** When an un-renewed plan gets erased: one week after it expired. */
function _purgeAt(r) {
    return _expiresMs(r) + GRACE_MS;
}
/** A record with an unreadable date is never swept; it just stays listed as expired. */
function _isPurgeable(r) {
    const at = _purgeAt(r);
    return Number.isFinite(at) && at <= Date.now();
}
// ── Last error per subscriber ────────────────────────────────────────────────────
// A token that dies mid-pass used to show only as a live event, so it was gone from
// /quests once the pass moved on or the page reloaded. It is kept here instead —
// beside the plans, not in them, so this write can never race a renewal in
// activate(). One write at a time: accounts run in parallel and each write rewrites
// the whole map.
const OUTCOME_KEY = "quest_monthly_outcome";
const TOKEN_DEAD_TEXT = "Discord rejected the token (invalid or expired) — the buyer needs to send a new one.";
let _outcomeChain = Promise.resolve();

/** Record why this account's pass failed ({ status, error }), or clear it (null). */
function _setOutcome(accountId, outcome) {
    _outcomeChain = _outcomeChain
        .then(async () => {
            const map = (await db.get(OUTCOME_KEY)) || {};
            if (outcome) map[accountId] = { status: outcome.status, error: outcome.error ?? null, at: Date.now() };
            else if (map[accountId]) delete map[accountId];
            else return;
            await db.set(OUTCOME_KEY, map);
        })
        .catch((e) => console.warn(`[Monthly] last error ${accountId}: ${e.message}`));
    return _outcomeChain;
}

// ── Dead token: the buyer is told once ───────────────────────────────────────────
// A dead token used to DM the buyer on every pass (twice a week) until they sent a
// new one. Key `quest_monthly_told`: { [accountId]: at } — the buyer heard about the
// dead token; later passes, scans and checks keep it on /quests only. Kept apart from
// the last error: a pass whose first call works clears that error, but a token that
// then dies mid-pass (a 403 on the quest calls) would be told again every pass. The
// mark goes only once the token is shown to work — a new token (activate), a pass
// that gets through, a check that passes — so a token that dies after that is news.
const TOLD_KEY = "quest_monthly_told";

/**
 * `mark` true: resolves true when the buyer had not been told yet (tell them now).
 * `mark` false: forget it. Same one-write-at-a-time chain as the last error. A mark
 * that cannot be saved still tells: hearing twice beats never hearing.
 */
function _told(accountId, mark) {
    let first = false;
    _outcomeChain = _outcomeChain
        .then(async () => {
            const map = (await db.get(TOLD_KEY)) || {};
            if (mark) {
                if (map[accountId]) return;
                first = true;
                map[accountId] = Date.now();
            } else if (map[accountId]) delete map[accountId];
            else return;
            await db.set(TOLD_KEY, map);
        })
        .catch((e) => console.warn(`[Monthly] token told ${accountId}: ${e.message}`));
    return _outcomeChain.then(() => first);
}

function _webhook(rec, event) {
    if (!rec.webhookUrl && !rec.webhookBotId) return;
    // Address and x-api-key follow the project that registered it (callbackService).
    // username + plan let arnto-auto say whose account this is in the
    // notification it posts, without asking the panel for the record.
    callbacks.send(rec.webhookUrl, rec.webhookBotId ?? null, {
        ...event,
        accountId: rec.accountId,
        ref: rec.ref ?? null,
        username: rec.username,
        plan: "monthly",
    }, "quest.event");
}

// ── Public API ───────────────────────────────────────────────────────────────────
/**
 * Activate or extend a plan: `months` whole months go on top of an active plan (or
 * start now). `expiresAt` hands over a plan that ran somewhere else instead — when
 * this call failed at payment time, arnto-auto ran the plan itself and moves it here
 * later. Its time left (until expiresAt) is added the same way, so the buyer keeps
 * the exact end date. An older panel ignores expiresAt, which is why the caller also
 * sends `months` rounded up.
 *
 * Each purchase is also a completed order in the shop's books (autoShopOrders):
 * `order` ({ id, price, reseller }) is ArnTo-Auto's payment; without one (added by
 * hand on /quests, or an older ArnTo-Auto) it counts months × the regular monthly
 * price. A plan handed over with expiresAt is no purchase itself, but it brings the
 * payments made while ArnTo-Auto ran it (`orders`, each with its months and paidAt):
 * those never reached the books otherwise (2026-12-19: two plans paid while Discord
 * refused the token at the panel sat outside Orders). The shop is idempotent on the
 * order id, so a move sent again after a lost answer books nothing twice.
 * `ordersBooked` in the answer = how many of order/orders the books now hold.
 */
async function activate({ token, userAgent = null, months = 1, ref, webhookUrl, webhookBotId = null, expiresAt = null, order = null, orders = [], manual = false }) {
    const untilMs = expiresAt == null ? null : new Date(expiresAt).getTime();
    if (untilMs !== null && !(untilMs > Date.now())) {
        const e = new Error("expiresAt must be a date in the future.");
        e.vi = "Hạn gói (expiresAt) không hợp lệ hoặc đã qua.";
        e.status = 400;
        throw e;
    }
    const resolved = await resolveDiscordAccount(token, await proxyPool.agentForKey(token), userAgent);
    if (!resolved.ok) {
        const e = new Error(resolved.reason);
        e.vi = resolved.reasonVi; // what /api/external/quests answers (shown to the buyer)
        e.status = resolved.invalidToken ? 401 : 502;
        throw e;
    }
    const m = untilMs === null ? Math.max(0, parseInt(months, 10) || 0) : 0;
    const accountId = resolved.accountId;
    // The one-time backfill estimates the plans already here: it must not see this one.
    await shopOrders.ready();
    const existing = await db.findOne(MODEL, { accountId });
    // Time left is taken after Discord answered, so a slow resolve costs the buyer nothing.
    const now = Date.now();
    const base = _isActive(existing) ? new Date(existing.monthlyExpiresAt).getTime() : now;
    const added = untilMs === null ? m * MONTH_MS : Math.max(0, untilMs - now);
    const monthlyExpiresAt = new Date(base + added).toISOString();
    const rec = {
        accountId,
        username: resolved.username,
        ..._encrypt(token),
        // Blank → null → the built-in desktop UA (the decision: optional everywhere).
        // The account's own Discord client UA, used for every request of this token.
        userAgent: (userAgent && String(userAgent).trim()) || null,
        monthlyExpiresAt,
        webhookUrl: webhookUrl ?? existing?.webhookUrl ?? null,
        // The owner goes with the URL: a new URL brings its caller's project.
        webhookBotId: webhookUrl || webhookBotId ? webhookBotId : (existing?.webhookBotId ?? null),
        ref: ref ?? existing?.ref ?? null,
        addedAt: existing?.addedAt ?? Date.now(),
        updatedAt: Date.now(),
    };
    if (existing) await db.findOneAndUpdate(MODEL, { accountId }, rec);
    else await db.create(MODEL, rec);
    // The token just resolved, so an old token error no longer applies.
    await _setOutcome(accountId, null);
    await _told(accountId, false);
    const paid = [...(order ? [order] : []), ...(orders || [])];
    let ordersBooked = 0;
    for (const o of paid) {
        const row = await shopOrders.open({
            externalId: `questMonthly:${o.id}`,
            source: shopOrders.SOURCE.monthly,
            buyerId: rec.ref || accountId,
            name: shopOrders.monthlyName(o.months ?? Math.max(1, m)),
            price: o.price,
            reseller: o.reseller === true,
            // A handed-over payment keeps the day it was paid, not the day of the move.
            orderDate: o.paidAt ?? now,
            want: "completed", // a plan is complete when paid
        });
        if (row) ordersBooked++;
    }
    if (!paid.length && untilMs === null && m > 0) {
        const { autoQuest } = await pricingStore.getPricing();
        await shopOrders.open({
            externalId: `questMonthly:${manual ? "manual" : "auto"}:${accountId}:${now}`,
            source: shopOrders.SOURCE.monthly,
            buyerId: rec.ref || accountId,
            name: shopOrders.monthlyName(m),
            price: m * autoQuest.monthlyPrice,
            reseller: false,
            orderDate: now,
            want: "completed",
        });
    }
    return { accountId, username: resolved.username, monthlyExpiresAt, months: m, ordersBooked };
}

/**
 * Owner-only "Add time" on /quests (routes/quests.js): add whole months to a monthly
 * plan ALREADY here, using the token already stored — nothing to re-paste, no Discord
 * call. Free: unlike activate's manual add it books NO shop order (the owner is topping
 * up / comping time, not making a sale). The months go on top of an active plan, or
 * start from now for one that has expired but is still inside its renew week (so this
 * revives it). The stored token and any token error are left untouched — a dead token
 * still shows as such, and the next pass clears it if it now works. The record must
 * still exist (not past its grace window). Returns the same shape as activate().
 */
async function extend(accountId, { months = 1 } = {}) {
    const m = Math.max(0, parseInt(months, 10) || 0);
    if (m < 1) throw _conflict("Add at least one month.", 400);
    const rec = await db.findOne(MODEL, { accountId });
    if (!rec || _isPurgeable(rec)) throw _conflict("This account has no monthly plan.", 404);
    const now = Date.now();
    const base = _isActive(rec) ? new Date(rec.monthlyExpiresAt).getTime() : now;
    const monthlyExpiresAt = new Date(base + m * MONTH_MS).toISOString();
    await db.findOneAndUpdate(MODEL, { accountId }, { monthlyExpiresAt, updatedAt: Date.now() });
    return { accountId, username: rec.username, monthlyExpiresAt, months: m };
}

async function listActive() {
    return ((await db.get(MODEL)) || []).filter(_isActive);
}

function _publicRec(r, lastError = null) {
    return {
        accountId: r.accountId,
        username: r.username,
        monthlyExpiresAt: r.monthlyExpiresAt,
        active: _isActive(r),
        purgeAt: _purgeAt(r),
        ref: r.ref ?? null,
        userAgent: r.userAgent ?? null,
        lastError,
    };
}
/** Plans past their grace window are hidden right away, before the sweep erases them. */
async function list() {
    const errors = (await db.get(OUTCOME_KEY)) || {};
    return ((await db.get(MODEL)) || [])
        .filter((r) => !_isPurgeable(r))
        .map((r) => _publicRec(r, errors[r.accountId] ?? null));
}
async function remove(accountId) {
    await db.findOneAndDelete(MODEL, { accountId });
    await _setOutcome(accountId, null);
    await _told(accountId, false);
    return true;
}

// ── Retention sweep: erase plans a week past expiry (no renewal) ─────────────────
/**
 * Deletes the record (encrypted token included), drops its live quest state and tells
 * the panel + arnto-auto the account is gone. A renewal pushes monthlyExpiresAt
 * forward, so a renewed plan never reaches this.
 */
async function purgeExpired() {
    const recs = (await db.get(MODEL)) || [];
    let purged = 0;
    for (const rec of recs) {
        if (!_isPurgeable(rec)) continue;
        try {
            await db.findOneAndDelete(MODEL, { accountId: rec.accountId });
            await _setOutcome(rec.accountId, null);
            await _told(rec.accountId, false);
            questService.clearLive(rec.accountId);
            questService.emitExternalEvent(rec.accountId, { type: "removed" });
            _webhook(rec, { type: "removed", reason: "monthly_expired" });
            purged++;
        } catch (e) {
            console.warn(`[Monthly] retention purge ${rec.accountId} error: ${e.message}`);
        }
    }
    if (purged)
        console.log(`[Monthly] Retention: erased ${purged} plan(s) expired for more than ${GRACE_DAYS}d.`);
    return purged;
}

/** Purge now, then keep checking hourly. */
function startRetentionSweep() {
    purgeExpired().catch((e) => console.warn("[Monthly] retention sweep:", e.message));
    const timer = setInterval(
        lifecycle.guard(() => purgeExpired().catch((e) => console.warn("[Monthly] retention sweep:", e.message))),
        SWEEP_INTERVAL_MS,
    );
    timer.unref?.();
    return timer;
}

// ── Run: complete ALL quests for every active subscriber (one pass) ──────────────
// `abort.stopped` ends the pass early (paused, stopped from /quests, or the panel is
// moving to another node); a scheduled run is then not recorded as done, so the next
// check starts it over — quests already completed are skipped by isCompleted.

// accountId -> username for the accounts a pass is working on right now. The list on
// /quests shows them as running instead of the idle "monthly" badge.
const activeIds = new Map();
const isRunning = (accountId) => activeIds.has(accountId);

/** Wait `sec` seconds, but give up as soon as the pass is stopped. */
async function _gap(sec, abort) {
    const until = Date.now() + sec * 1000;
    while (!abort.stopped && Date.now() < until)
        await new Promise((r) => setTimeout(r, Math.min(1000, until - Date.now())));
}

/**
 * Keep an account's failure on /quests: stored, shown live, and a dead token is told
 * to arnto-auto (`notify` false when it is the panel's fault, not the buyer's) — once
 * per dead token (_told). True when arnto-auto was told this time.
 */
async function _fail(rec, failure, { notify = true } = {}) {
    await _setOutcome(rec.accountId, failure);
    questService.emitExternalEvent(rec.accountId, { type: "status", ...failure });
    const canTell = notify && failure.status === "token_dead" && !!(rec.webhookUrl || rec.webhookBotId);
    const tell = canTell && (await _told(rec.accountId, true));
    if (tell) _webhook(rec, { type: "status", status: "token_dead" });
    return tell;
}

/**
 * The "Check token" action on /quests for a subscriber — questService.tokenVerdict
 * (one GET /users/@me, no lease). A dead token on an active plan is kept like a pass
 * keeps one (_fail → the badge on /quests) and `notify` decides whether arnto-auto is
 * told (it DMs the buyer to send a new token) — not when the buyer already heard about
 * this dead token. An expired plan is only reported. A token that works clears an
 * earlier token error, as a pass that gets through does; any other stored error stays.
 * Same result shape as questService.checkToken.
 */
async function checkToken(accountId, { notify = false } = {}) {
    const rec = await db.findOne(MODEL, { accountId });
    if (!rec || _isPurgeable(rec)) throw _conflict("Account not found.", 404);
    const verdict = await questService.tokenVerdict(_decrypt(rec), rec.userAgent ?? null);
    await _outcomeChain;
    const last = ((await db.get(OUTCOME_KEY)) || {})[accountId] ?? null;
    const busy = isRunning(accountId);
    const active = _isActive(rec);
    const out = {
        accountId,
        username: rec.username,
        plan: "monthly",
        state: verdict.state,
        reason: verdict.reason,
        status: busy ? "running" : last && active ? last.status : active ? "monthly" : "expired",
        notified: false,
        note: null,
    };

    if (verdict.state === "valid") {
        if (last?.status === "token_dead") {
            await _setOutcome(accountId, null);
            if (!busy) questService.emitExternalEvent(accountId, { type: "status", status: active ? "monthly" : "expired", error: null });
            if (!busy) out.status = active ? "monthly" : "expired";
            out.note = "The token works again — the earlier token error is cleared.";
        }
        await _told(accountId, false);
        return out;
    }
    if (verdict.state === "unknown") {
        out.note = "Discord gave no verdict — nothing was changed.";
        return out;
    }
    if (!active) {
        out.note = "The plan has expired — nothing was changed and the buyer is not told.";
        return out;
    }

    const canTell = !!((rec.webhookUrl || rec.webhookBotId) && rec.ref);
    const tell = notify && canTell && !verdict.unreadable;
    const told = await _fail(rec, { status: "token_dead", error: `Token check: ${verdict.reason}` }, { notify: tell });
    if (!busy) out.status = "token_dead";
    out.notified = told;
    if (notify && !tell) {
        out.note = verdict.unreadable
            ? "The panel cannot read its own copy of the token — not the buyer's to fix, so they are not told."
            : "No buyer is linked to this plan — nobody to tell.";
    } else if (tell && !told) {
        out.note = "The buyer was already told about this dead token — not told again.";
    }
    return out;
}

/**
 * The "Update token" action on /quests for a subscriber (`resolved` from
 * questService.resolveReplacement — the token logs into this account). What the buyer
 * re-entering a token through ArnTo-Auto does (activate with no months), without the
 * end date or the shop's books moving. A token error the plan was showing is cleared,
 * the buyer counts as not told; any other stored error stays, as after a check that
 * passes. Nothing runs now: the next pass (or Run now) uses it. Null when this
 * account has no plan. Same result shape as questService.replaceToken.
 */
async function replaceToken(accountId, token, resolved, userAgent = null) {
    const rec = await db.findOne(MODEL, { accountId });
    if (!rec || _isPurgeable(rec)) return null;
    // Blank → null → the built-in desktop UA, same rule as a fresh activate.
    const ua = (userAgent && String(userAgent).trim()) || null;
    await db.findOneAndUpdate(MODEL, { accountId }, { ..._encrypt(token), userAgent: ua, username: resolved.username, updatedAt: Date.now() });
    await _outcomeChain;
    let last = ((await db.get(OUTCOME_KEY)) || {})[accountId] ?? null;
    const busy = isRunning(accountId);
    const active = _isActive(rec);
    if (last?.status === "token_dead") {
        await _setOutcome(accountId, null);
        last = null;
        if (!busy) questService.emitExternalEvent(accountId, { type: "status", status: active ? "monthly" : "expired", error: null });
    }
    await _told(accountId, false);
    return {
        plan: "monthly",
        status: busy ? "running" : last && active ? last.status : active ? "monthly" : "expired",
        restarted: false,
        note: busy
            ? "A pass is working on this account right now with the old token — the next pass uses the new one."
            : active
              ? "The next pass uses it — Run now runs it straight away."
              : "The plan has expired — the token is kept in case it is renewed.",
    };
}

// Seconds before an account whose egress route died runs again (end of the pass),
// so a rotating proxy has a moment to come back on its fresh IP.
const EGRESS_RETRY_DELAY_SEC = 60;

/**
 * One subscriber: enroll everything, then complete every quest. `retry` in the result:
 * the egress route died — mid-run (`egressDown`), or on the very first call — and
 * `canRetry` allowed one more go — nothing is recorded as failed, the caller runs the
 * account again.
 * arnto-auto hears run_start (every quest about to run), quest_done, then run_end —
 * all with the pass's `runId`, so its order feed keeps one message per account per
 * pass, and the run again after an egress retry lands in the same message.
 * `route` is the egress route runBatch gave this account (null = the sticky pick).
 */
async function _runAccount(rec, abort, { canRetry = false, runId = null, route = null } = {}) {
    const token = _decrypt(rec);
    if (!token) {
        const failure = { status: "token_dead", error: "Could not decrypt the stored token (secret changed?)." };
        await _fail(rec, failure, { notify: false });
        return { ok: false, completed: 0, failure };
    }
    // Hold the egress lease for the whole pass — the pool will not rotate this
    // proxy's IP while it is out (see proxyPool.acquire).
    const lease = await proxyPool.acquire(token, { route });
    let egressFailed = false;
    let ok = false;
    let completed = 0;
    let started = false;
    let retry = false;
    let announced = false; // arnto-auto was told about this pass (run_start / quest_done)
    let failure = null; // { status, error } when this account's pass failed
    activeIds.set(rec.accountId, rec.username);
    try {
        const resolved = await resolveDiscordAccount(token, lease.agent, rec.userAgent ?? null);
        if (!resolved.ok) {
            egressFailed = !resolved.invalidToken;
            if (resolved.invalidToken) {
                failure = { status: "token_dead", error: TOKEN_DEAD_TEXT };
            } else if (canRetry) {
                // The very first call never got an answer — the proxy dropped it
                // (a rotating proxy mid-rotation: "Client network socket disconnected
                // before secure TLS connection was established"). The same as a route
                // that dies mid-run: a fresh IP and once more at the end of the pass.
                // This used to be recorded as an error on the spot, silently, and
                // the account lost the whole pass (foolluvlie, 15 + 17 Nov 2026).
                retry = true;
                console.warn(`[Monthly] ${rec.username}: ${resolved.reason} — running it again at the end of the pass`);
            } else {
                failure = { status: "error", error: resolved.reason };
                console.error(`[Monthly] ${rec.username} error: ${resolved.reason}`);
            }
            return { ok, completed, failure, retry };
        }
        // The token works, so whatever the last pass hit no longer stands.
        await _setOutcome(rec.accountId, null);
        // Reset this account's live state so /quests shows the current batch, then
        // feed quest_start/progress/done (with media) into the shared realtime bus
        // — this is what makes monthly accounts render quest cards like single ones.
        questService.clearLive(rec.accountId);
        questService.emitExternalEvent(rec.accountId, { type: "status", status: "running", error: null });
        started = true;
        const completer = new QuestAutocompleter(resolved.api, {
            label: rec.username,
            abort,
            skipTaskTypes: questSettings.peek().disabledTaskTypes,
            onEvent: (e) => questService.emitExternalEvent(rec.accountId, e),
        });

        // Pre-scan: enroll everything up front, then emit a "pending" card for
        // every quest that will run — so the panel shows the FULL set immediately
        // (before completing them one by one). Enroll is idempotent, so the loop
        // below re-enrolling is harmless.
        let scan = await completer.fetchQuests();
        if (scan.length) {
            await completer.autoAccept(scan);
            scan = await completer.fetchQuests();
            const queued = [];
            for (const q of scan) {
                if (isEnrolled(q) && !isCompleted(q) && isCompletable(q) && completer.taskAllowed(q)) {
                    const s = summarizeQuest(q);
                    questService.emitExternalEvent(rec.accountId, {
                        type: "quest_pending",
                        questId: s.id,
                        name: s.name,
                        taskType: s.taskType,
                        needed: s.needed,
                        media: s.media,
                    });
                    queued.push({ questId: String(s.id), name: s.name, taskType: s.taskType ?? null });
                }
            }
            if (queued.length) {
                _webhook(rec, { type: "run_start", runId, quests: queued });
                announced = true;
            }
        }

        let guard = 0;
        while (!abort.stopped && guard++ < 10) {
            let quests = await completer.fetchQuests();
            if (!quests.length) break;
            quests = await completer.autoAccept(quests);
            const actionable = quests.filter(
                (q) => isEnrolled(q) && !isCompleted(q) && isCompletable(q) && completer.taskAllowed(q) && !completer.completedIds.has(q.id),
            );
            if (!actionable.length) break;
            // The batch runs for hours, so take the soonest-expiring quest first —
            // otherwise a quest can expire while it is still waiting its turn.
            actionable.sort((a, b) => {
                const ea = new Date(a.config?.expires_at ?? a.config?.expiresAt ?? 8.64e15).getTime();
                const eb = new Date(b.config?.expires_at ?? b.config?.expiresAt ?? 8.64e15).getTime();
                return ea - eb;
            });
            for (const q of actionable) {
                if (abort.stopped) break;
                const r = await completer.processQuest(q);
                if (r?.skipped) continue;
                completed++;
                _webhook(rec, { type: "quest_done", runId, questId: String(q.id), questName: getQuestName(q), taskType: getTaskType(q) });
                announced = true;
            }
        }
        ok = true;
    } catch (e) {
        if (e?.aborted) {
            // Stopped (pause / Stop / panel move) — not the egress route's fault.
        } else if (e?.egressDown && canRetry) {
            // The route died, not the account: the lease goes back as failed (a fresh
            // IP) and runBatch runs this account again after the others.
            egressFailed = true;
            retry = true;
            console.warn(`[Monthly] ${rec.username}: ${e.message} — running it again at the end of the pass`);
        } else if (!e?.egressDown && isInvalidTokenError(e)) {
            failure = { status: "token_dead", error: TOKEN_DEAD_TEXT };
        } else {
            egressFailed = true;
            failure = { status: "error", error: e.message };
            console.error(`[Monthly] ${rec.username} error: ${e.message}`);
        }
    } finally {
        lease.release({ failed: egressFailed });
        activeIds.delete(rec.accountId);
        // A failure keeps its badge; otherwise back to the idle "monthly" one once
        // this account's pass is over, finished or stopped.
        if (failure) await _fail(rec, failure);
        else if (started) questService.emitExternalEvent(rec.accountId, { type: "status", status: "monthly", error: null });
        // The pass got through: the token works, so a death after this is told again.
        if (ok) await _told(rec.accountId, false);
        // The pass is over for this account. Not when it will run again (retry: same
        // runId), was stopped (the next pass starts a new message), or the token died
        // (token_dead says so already).
        if (announced && !retry && !abort.stopped && failure?.status !== "token_dead") {
            _webhook(rec, { type: "run_end", runId, completed, ok: ok && !failure });
        }
    }
    return { ok, completed, failure, retry };
}

/**
 * One pass over the active subscribers (or just `accountIds`): one account per egress
 * route at a time (routeSlots.js — 3 nodes + 1 proxy = 4 at once), at most
 * `parallelLimit` when the owner set one. `progress` is filled in as it goes, for the
 * status on /quests (`parallel` = accounts being worked on side by side right now).
 */
// A pass or scan works from the list it took at its start and can take hours: an
// account is read again at its turn, so a token replaced meanwhile (Update token on
// /quests, or the buyer through ArnTo-Auto) is the one it runs on. Removed meanwhile:
// the listed copy, as before.
const _fresh = async (rec) => (await db.findOne(MODEL, { accountId: rec.accountId })) || rec;

async function runBatch(abort = { stopped: false }, { accountIds = null, progress = {} } = {}) {
    const settings = await questSettings.get();
    let accts = await listActive();
    if (accountIds) accts = accts.filter((r) => accountIds.includes(r.accountId));
    Object.assign(progress, { total: accts.length, done: 0, processed: 0, completed: 0, failed: [], parallel: 0 });

    // Names this pass to arnto-auto (run_start / quest_done / run_end).
    const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    await routeSlots.run({
        // Every account once; one whose egress route died is queued again at the end, once.
        jobs: accts.map((rec) => ({ rec, retried: false, notBefore: 0 })),
        routes: () => proxyPool.activeRoutes("quest"),
        // The route the account's token sticks to — the IP it goes out from on every
        // other run (single quests, the enroll scan). Worked out at each pick, against
        // the pool as it is then.
        homeOf: (job, ids) => proxyPool.homeRoute(_decrypt(job.rec) ?? job.rec.accountId, ids),
        limit: settings.parallelLimit,
        gapSec: settings.accountDelaySec,
        abort,
        onSlots: (n) => (progress.parallel = n),
        run: async (job, route) => {
            const rec = await _fresh(job.rec);
            const r = await _runAccount(rec, abort, { canRetry: !job.retried, runId, route });
            progress.completed += r.completed;
            if (r.retry) return { rec, retried: true, notBefore: Date.now() + EGRESS_RETRY_DELAY_SEC * 1000 };
            progress.done++;
            if (r.ok) progress.processed++;
            if (r.failure) progress.failed.push({ accountId: rec.accountId, username: rec.username, ...r.failure });
            return null;
        },
    });
    progress.parallel = 0;
    return {
        processed: progress.processed,
        completed: progress.completed,
        failed: progress.failed,
        total: accts.length,
        aborted: abort.stopped,
    };
}

// ── Daily enroll-only scan (no completion) ───────────────────────────────────────
async function runEnrollScan(abort = { stopped: false }, { progress = {} } = {}) {
    const settings = await questSettings.get();
    const accts = await listActive();
    Object.assign(progress, { total: accts.length, done: 0, processed: 0, failed: [] });
    // A dead token found here is kept on /quests like one found by a pass, but the
    // buyer is only told by the pass — not by every daily scan.
    const tokenDead = async (rec, error) => {
        const failure = { status: "token_dead", error };
        await _fail(rec, failure, { notify: false });
        progress.failed.push({ accountId: rec.accountId, username: rec.username, ...failure });
    };
    for (const listed of accts) {
        if (abort.stopped) break;
        const rec = await _fresh(listed);
        const token = _decrypt(rec);
        progress.done++;
        if (!token) {
            await tokenDead(rec, "Could not decrypt the stored token (secret changed?).");
            continue;
        }
        const lease = await proxyPool.acquire(token);
        try {
            const resolved = await resolveDiscordAccount(token, lease.agent, rec.userAgent ?? null);
            if (!resolved.ok) {
                if (resolved.invalidToken) await tokenDead(rec, TOKEN_DEAD_TEXT);
                continue;
            }
            const completer = new QuestAutocompleter(resolved.api, {
                label: rec.username,
                skipTaskTypes: questSettings.peek().disabledTaskTypes,
            });
            const quests = await completer.fetchQuests();
            if (quests.length) await completer.autoAccept(quests);
            progress.processed++;
        } catch (e) {
            if (isInvalidTokenError(e)) await tokenDead(rec, TOKEN_DEAD_TEXT);
            else console.error(`[MonthlyEnroll] ${rec.username}: ${e.message}`);
        } finally {
            lease.release();
        }
        await _gap(settings.accountDelaySec, abort);
    }
    return { processed: progress.processed, failed: progress.failed, total: accts.length, aborted: abort.stopped };
}

// ── Schedulers (Asia/Ho_Chi_Minh; catch-up + crash-safe like arnto-auto) ─────────
// The days and times come from questSettings (edited on /quests). Vietnam has no
// DST, so a fixed +7h offset is exact and lets nextAt() do plain date arithmetic.
const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const LAST_RUN_KEY = "quest_monthly_last_run";
const LAST_ENROLL_KEY = "quest_monthly_last_enroll";

function _vnParts(at = Date.now()) {
    const d = new Date(at + VN_OFFSET_MS);
    return {
        weekday: d.getUTCDay(),
        minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
        dateStr: d.toISOString().slice(0, 10),
    };
}
const _minutesOf = (hhmm) => {
    const [h, m] = String(hhmm).split(":").map(Number);
    return h * 60 + m;
};

/**
 * When the scheduler fires next: the first allowed day (today included) that has not
 * run yet, at `time`. A slot that is already past but has not run is due now — the
 * scheduler catches it up on its next check.
 */
function nextAt(days, time, lastDate) {
    const now = Date.now();
    const today = new Date(now + VN_OFFSET_MS);
    for (let off = 0; off <= 7; off++) {
        const day = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + off));
        if (!days.includes(day.getUTCDay())) continue;
        if (day.toISOString().slice(0, 10) === lastDate) continue;
        return Math.max(now, day.getTime() + _minutesOf(time) * 60_000 - VN_OFFSET_MS);
    }
    return null;
}

// The pass / enroll scan in flight: { trigger, accountId, startedAt, abort, progress, promise } | null.
// Only one of each at a time, scheduled or manual.
let currentRun = null;
let currentEnroll = null;
// What the last pass / scan ended with, for the status line on /quests — saved so
// the accounts it failed on are still listed after a restart.
const LAST_RESULT_KEY = "quest_monthly_last_result";
const lastResult = { run: null, enroll: null };
function _saveLastResult() {
    db.set(LAST_RESULT_KEY, lastResult).catch((e) => console.warn("[Monthly] last result:", e.message));
}
async function _loadLastResult() {
    const saved = await db.get(LAST_RESULT_KEY).catch(() => null);
    if (saved) Object.assign(lastResult, { run: saved.run ?? null, enroll: saved.enroll ?? null });
}

function _conflict(message, status = 409) {
    const e = new Error(message);
    e.status = status;
    return e;
}

/** Start a pass unless one is already going. Resolves with its result; null when busy. */
function _startRun(trigger, accountId = null) {
    if (currentRun) return null;
    const run = { trigger, accountId, startedAt: Date.now(), abort: { stopped: false }, progress: {} };
    currentRun = run;
    run.promise = runBatch(run.abort, { accountIds: accountId ? [accountId] : null, progress: run.progress })
        .then((res) => {
            lastResult.run = { ...res, trigger, accountId, startedAt: run.startedAt, finishedAt: Date.now() };
            _saveLastResult();
            return res;
        })
        .catch((e) => {
            lastResult.run = { error: e.message, trigger, accountId, startedAt: run.startedAt, finishedAt: Date.now() };
            _saveLastResult();
            throw e;
        })
        .finally(() => {
            if (currentRun === run) currentRun = null;
        });
    return run.promise;
}

function _startEnroll(trigger) {
    if (currentEnroll) return null;
    const scan = { trigger, startedAt: Date.now(), abort: { stopped: false }, progress: {} };
    currentEnroll = scan;
    scan.promise = runEnrollScan(scan.abort, { progress: scan.progress })
        .then((res) => {
            lastResult.enroll = { ...res, trigger, startedAt: scan.startedAt, finishedAt: Date.now() };
            _saveLastResult();
            return res;
        })
        .catch((e) => {
            lastResult.enroll = { error: e.message, trigger, startedAt: scan.startedAt, finishedAt: Date.now() };
            _saveLastResult();
            throw e;
        })
        .finally(() => {
            if (currentEnroll === scan) currentEnroll = null;
        });
    return scan.promise;
}

/**
 * Stop the monthly pass and the enroll scan if one is running (paused, or the panel
 * is handing over to another node). An aborted pass is not recorded as done, so the
 * next check starts it again. Resolves once they have stopped or after timeoutMs;
 * true when something was running.
 */
async function abortRuns({ timeoutMs = 30_000 } = {}) {
    const active = [currentRun, currentEnroll].filter(Boolean);
    for (const r of active) r.abort.stopped = true;
    await Promise.race([
        Promise.allSettled(active.map((r) => r.promise)),
        new Promise((r) => setTimeout(r, timeoutMs)),
    ]);
    return active.length > 0;
}

async function _checkRun() {
    try {
        const s = await questSettings.get();
        if (s.paused || !s.run.enabled) return;
        const { weekday, minutes, dateStr } = _vnParts();
        if (!s.run.days.includes(weekday) || minutes < _minutesOf(s.run.time)) return;
        if (currentRun) return;
        if ((await db.get(LAST_RUN_KEY)) === dateStr) return;
        const pending = _startRun("schedule");
        if (!pending) return; // a manual pass got in first; caught up after it ends
        console.log(`[Monthly] Scheduled run start (${dateStr})`);
        const res = await pending;
        if (res.aborted) {
            console.log("[Monthly] Run suspended before finishing — it restarts on the next check.");
            return;
        }
        await db.set(LAST_RUN_KEY, dateStr);
        console.log(`[Monthly] Done: ${res.processed}/${res.total} account(s), ${res.completed} quest(s).`);
    } catch (e) {
        console.warn("[Monthly] scheduler:", e.message);
    }
}

async function _checkEnroll() {
    try {
        const s = await questSettings.get();
        if (s.paused || !s.enroll.enabled) return;
        const { minutes, dateStr } = _vnParts();
        if (minutes < _minutesOf(s.enroll.time)) return;
        if (currentEnroll) return;
        if ((await db.get(LAST_ENROLL_KEY)) === dateStr) return;
        const pending = _startEnroll("schedule");
        if (!pending) return;
        console.log(`[MonthlyEnroll] Daily enroll scan start (${dateStr})`);
        const res = await pending;
        if (res.aborted) return;
        await db.set(LAST_ENROLL_KEY, dateStr);
        console.log(`[MonthlyEnroll] Done: ${res.processed}/${res.total} account(s).`);
    } catch (e) {
        console.warn("[MonthlyEnroll] scheduler:", e.message);
    }
}

/** Check both schedules now instead of on the next minute tick (after a resume or an edit). */
function kick() {
    if (!lifecycle.isActive()) return;
    _checkRun().catch(() => {});
    _checkEnroll().catch(() => {});
}

// ── Manual controls (/quests) ────────────────────────────────────────────────────

/**
 * Run a pass right now — every active subscriber, or one `accountId`. Outside the
 * schedule: it does not count as the day's scheduled run, which still fires (and
 * then only picks up whatever the manual pass left).
 */
async function runNow({ accountId = null } = {}) {
    if ((await questSettings.get()).paused) throw _conflict("Auto Quest is paused — press Resume first.");
    if (accountId) {
        const rec = await db.findOne(MODEL, { accountId });
        if (!rec) throw _conflict("This account has no monthly plan.", 404);
        if (!_isActive(rec)) throw _conflict("This account's monthly plan has expired.");
    }
    const pending = _startRun("manual", accountId);
    if (!pending) throw _conflict("A monthly run is in progress — wait for it or press Stop.");
    console.log(`[Monthly] Manual run start${accountId ? ` (${accountId})` : ""}`);
    pending
        .then((res) => console.log(`[Monthly] Manual run ${res.aborted ? "stopped" : "done"}: ${res.processed}/${res.total} account(s), ${res.completed} quest(s).`))
        .catch((e) => console.warn("[Monthly] manual run:", e.message));
    return status();
}

/** Enroll scan right now. Like runNow, it does not replace the day's scheduled scan. */
async function enrollNow() {
    if ((await questSettings.get()).paused) throw _conflict("Auto Quest is paused — press Resume first.");
    const pending = _startEnroll("manual");
    if (!pending) throw _conflict("A quest enroll is in progress — wait for it or press Stop.");
    console.log("[MonthlyEnroll] Manual enroll scan start");
    pending
        .then((res) => console.log(`[MonthlyEnroll] Manual scan ${res.aborted ? "stopped" : "done"}: ${res.processed}/${res.total} account(s).`))
        .catch((e) => console.warn("[MonthlyEnroll] manual scan:", e.message));
    return status();
}

/** Ask the pass and/or the scan to stop; does not wait for them. */
function stop({ run = true, enroll = true } = {}) {
    if (run && currentRun) currentRun.abort.stopped = true;
    if (enroll && currentEnroll) currentEnroll.abort.stopped = true;
}

/** Whether a monthly pass / enroll scan is in flight (the panel-move preflight shows it). */
const busy = () => ({ run: !!currentRun, enroll: !!currentEnroll });

/** Everything the scheduler card on /quests shows. */
async function status() {
    const s = await questSettings.get();
    const [lastRunDate, lastEnrollDate, subscribers, routes] = await Promise.all([
        db.get(LAST_RUN_KEY),
        db.get(LAST_ENROLL_KEY),
        listActive().then((l) => l.length),
        proxyPool.activeRoutes("quest").then((l) => l.length),
    ]);
    const view = (r) =>
        r && {
            trigger: r.trigger,
            accountId: r.accountId ?? null,
            startedAt: r.startedAt,
            stopping: r.abort.stopped,
            ...r.progress,
        };
    return {
        subscribers,
        run: {
            current: view(currentRun),
            accounts: [...activeIds.values()],
            // Accounts a pass works on side by side: one per egress route, no route =
            // one going out directly, capped by the owner's limit.
            parallel: Math.min(Math.max(1, routes), s.parallelLimit > 0 ? s.parallelLimit : Infinity),
            routes,
            lastDate: lastRunDate ?? null,
            last: lastResult.run,
            nextAt: s.paused || !s.run.enabled ? null : nextAt(s.run.days, s.run.time, lastRunDate),
        },
        enroll: {
            current: view(currentEnroll),
            lastDate: lastEnrollDate ?? null,
            last: lastResult.enroll,
            nextAt: s.paused || !s.enroll.enabled ? null : nextAt(ALL_DAYS, s.enroll.time, lastEnrollDate),
        },
    };
}

function start() {
    _loadLastResult().catch(() => {});
    startRetentionSweep();
    _checkRun().catch(() => {});
    _checkEnroll().catch(() => {});
    setInterval(lifecycle.guard(() => _checkRun().catch(() => {})), 60 * 1000);
    setInterval(lifecycle.guard(() => _checkEnroll().catch(() => {})), 60 * 1000);
}

module.exports = {
    abortRuns,
    busy,
    activate,
    extend,
    list,
    remove,
    checkToken,
    replaceToken,
    listActive,
    isRunning,
    runBatch,
    runEnrollScan,
    runNow,
    enrollNow,
    stop,
    kick,
    status,
    nextAt,
    purgeExpired,
    startRetentionSweep,
    GRACE_DAYS,
    start,
};
