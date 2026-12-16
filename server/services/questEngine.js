/**
 * questEngine.js
 * Standalone Discord Quest engine (ported from the ArnTo-Auto bot). Pure Discord
 * API logic: build-number, DiscordAPI client, and QuestAutocompleter (enroll +
 * complete WATCH_VIDEO / PLAY_ON_* / PLAY_ACTIVITY / ACHIEVEMENT_IN_ACTIVITY).
 *
 * No panel DB / storage here — questService.js owns accounts, the run loop and
 * realtime events. The completer takes an optional `onEvent` callback so progress
 * can be streamed to the UI.
 */

const axios = require("axios");
const { randomUUID } = require("crypto");
const { SUPPORTED_TASKS } = require("./questTasks");

const API_BASE = "https://discord.com/api/v9";
const HEARTBEAT_INTERVAL = 20;
const GAME_HEARTBEAT_TASKS = ["PLAY_ON_DESKTOP", "PLAY_ON_XBOX", "PLAY_ON_PLAYSTATION"];
const DESKTOP_USER_AGENT =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) discord/1.0.9236 Chrome/138.0.7204.251 Electron/37.6.0 Safari/537.36";
const ANDROID_USER_AGENT = "Discord-Android/316011;RNA";

// The user-agent to present for a token. When the owner/buyer entered the real UA of
// the account's own Discord client with the token, Discord sees a login from a UA it
// already knows and is far less likely to kill the token; a blank one (every older
// stored account, or anyone who left it empty) falls back to DESKTOP_USER_AGENT. It
// replaces the UA in BOTH the `User-Agent` header and the `browser_user_agent` field
// of x-super-properties, which carry it too; the other super-props fields are left.
function _desktopUA(userAgent) {
    const ua = userAgent == null ? "" : String(userAgent).trim();
    return ua || DESKTOP_USER_AGENT;
}

const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));

function _throwIfUnauthorized(res, ctx) {
    if (
        res?.status === 401 ||
        res?.status === 403 ||
        /unauthorized/i.test(res?.data?.message ?? "")
    ) {
        const e = new Error(`${ctx} (${res?.status ?? 401})`);
        e.invalidToken = true;
        throw e;
    }
}

// Vòng hoàn thành quest BẮT BUỘC phải tiến triển. Nếu Discord ngừng tăng counter
// (quest hết hạn giữa chừng, heartbeat bị từ chối, task không còn hợp lệ) thì phải
// bỏ cuộc — trước đây vòng lặp không có đường thoát nào ngoài "done >= needed".
const NO_PROGRESS_TIMEOUT_MS = 5 * 60_000;

function _stalled(msg) {
    const e = new Error(msg);
    e.questStalled = true;
    return e;
}

function _throwIfExpired(quest, name) {
    const exp = _getExpiresAt(quest);
    if (exp && new Date(exp) <= new Date())
        throw _stalled(`"${name}" expired at ${exp}`);
}

// What the last progress request got back, for the skip line. The loops swallow
// network errors (and the video loop odd answers) to keep going, so a stall used to
// say nothing about why — embeo._. sat at 0s through 7 quests on 2026-10-31 with
// no clue whether Discord, the proxy or the account was at fault.
const _answerOf = (res) => `HTTP ${res.status}: ${JSON.stringify(res.data ?? "").slice(0, 200)}`;
const _failureOf = (err) => `request failed: ${String(err?.message ?? err).slice(0, 200)}`;

// No answer at all for this long inside one quest = the egress route (proxy) is down,
// not the quest. Skipping quest after quest at 5 min each spent the rest of a pass on
// a dead proxy (embeo._., 2026-10-31: "Proxy connection ended before receiving CONNECT
// response" for 11 min). The loop throws `egressDown` instead; the caller ends the
// account's run, gives the lease back as failed (a fresh IP) and runs it once more.
const EGRESS_DOWN_MS = 60_000;

function _throwIfStalled(name, { lastProgressAt, startedAt, maxRunMs, done, needed, lastAnswer = null }) {
    const now = Date.now();
    const why = lastAnswer ? ` — last answer: ${lastAnswer}` : "";
    if (now - lastProgressAt > NO_PROGRESS_TIMEOUT_MS)
        throw _stalled(
            `"${name}" made no progress for ${Math.round((now - lastProgressAt) / 60000)} min at ${done}/${needed}s${why}`,
        );
    if (now - startedAt > maxRunMs)
        throw _stalled(
            `"${name}" still not done after ${Math.round(maxRunMs / 60000)} min (${done}/${needed}s)${why}`,
        );
}

const BUILD_FALLBACK = 539951;
async function fetchLatestBuildNumber() {
    try {
        const res = await axios.get("https://discord.com/app", {
            headers: { "User-Agent": DESKTOP_USER_AGENT },
            timeout: 15000,
        });
        if (res.status !== 200) return BUILD_FALLBACK;
        const scripts = [
            ...new Set(
                [...res.data.matchAll(/\/assets\/web\.([a-f0-9]+)\.js/g)].map(
                    (m) => m[0],
                ),
            ),
        ];
        for (const scriptPath of scripts.slice(0, 5)) {
            try {
                const ar = await axios.get(`https://discord.com${scriptPath}`, {
                    headers: { "User-Agent": DESKTOP_USER_AGENT },
                    timeout: 15000,
                });
                const match = ar.data.match(/buildNumber["'\s:]+["'\s]*(\d{5,7})/);
                if (match) return parseInt(match[1], 10);
            } catch {}
        }
        return BUILD_FALLBACK;
    } catch {
        return BUILD_FALLBACK;
    }
}

// Cache the build number for 6 hours; it changes rarely and a stale value works.
const BUILD_CACHE_TTL = 6 * 60 * 60_000;
let buildCache = { value: null, fetchedAt: 0 };
async function getBuildNumber() {
    if (buildCache.value && Date.now() - buildCache.fetchedAt < BUILD_CACHE_TTL)
        return buildCache.value;
    const v = await fetchLatestBuildNumber();
    buildCache = { value: v, fetchedAt: Date.now() };
    return v;
}
async function warmBuildNumber() {
    try {
        await getBuildNumber();
    } catch {}
}

function _makeSuperProperties(buildNumber, isAndroid, userAgent = DESKTOP_USER_AGENT) {
    if (isAndroid) {
        return Buffer.from(
            JSON.stringify({
                os: "Android",
                browser: "Discord Android",
                device: "b0q",
                system_locale: "en-US",
                has_client_mods: false,
                client_version: "316.11 - rn",
                release_channel: "googleRelease",
                device_vendor_id: randomUUID(),
                design_id: 2,
                browser_user_agent: "",
                browser_version: "",
                os_version: "28",
                client_build_number: 5169,
                client_event_source: null,
                client_launch_id: randomUUID(),
                launch_signature: randomUUID(),
                client_app_state: "active",
                client_heartbeat_session_id: randomUUID(),
            }),
        ).toString("base64");
    }
    return Buffer.from(
        JSON.stringify({
            os: "Windows",
            browser: "Discord Client",
            release_channel: "stable",
            client_version: "1.0.9236",
            os_version: "10.0.19045",
            os_arch: "x64",
            app_arch: "x64",
            system_locale: "en-US",
            has_client_mods: false,
            client_launch_id: randomUUID(),
            browser_user_agent: userAgent,
            browser_version: "37.6.0",
            os_sdk_version: "19045",
            client_build_number: buildNumber,
            native_build_number: 81687,
            client_event_source: null,
            launch_signature: randomUUID(),
            client_heartbeat_session_id: randomUUID(),
            client_app_state: "focused",
        }),
    ).toString("base64");
}

class DiscordAPI {
    constructor(token, buildNumber, httpsAgent = null, userAgent = null) {
        this.token = token;
        this.buildNumber = buildNumber;
        // Optional egress proxy (agent VPS). Kept on the instance so the few direct
        // discordsays.com calls can reuse the same IP.
        this.httpsAgent = httpsAgent || null;
        // The UA this account presents (see _desktopUA); kept on the instance so the
        // discordsays.com activity calls can reuse it, and blank falls back here.
        this.userAgent = _desktopUA(userAgent);
        this.client = axios.create({
            baseURL: API_BASE,
            timeout: 20000,
            ...(httpsAgent ? { httpsAgent, proxy: false } : {}),
            headers: {
                Authorization: token,
                "Content-Type": "application/json",
                Accept: "*/*",
                "Accept-Language": "en-US,en;q=0.9",
                "User-Agent": this.userAgent,
                "X-Super-Properties": _makeSuperProperties(buildNumber, false, this.userAgent),
                "X-Discord-Locale": "en-US",
                "X-Discord-Timezone": "Asia/Ho_Chi_Minh",
                "X-Debug-Options": "bugReporterEnabled",
                "sec-ch-ua": '"Not)A;Brand";v="8", "Chromium";v="138"',
                "sec-ch-ua-mobile": "?0",
                "sec-ch-ua-platform": '"Windows"',
                "sec-fetch-dest": "empty",
                "sec-fetch-mode": "cors",
                "sec-fetch-site": "same-origin",
                Origin: "https://discord.com",
                Referer: "https://discord.com/channels/@me",
            },
        });
    }
    async get(path, config = {}) {
        return this.client.get(path, { validateStatus: () => true, ...config });
    }
    async post(path, payload = null, config = {}) {
        return this.client.post(path, payload, {
            validateStatus: () => true,
            ...config,
        });
    }
    async delete(path, config = {}) {
        return this.client.delete(path, { validateStatus: () => true, ...config });
    }
    androidEnrollHeaders() {
        return {
            "User-Agent": ANDROID_USER_AGENT,
            "X-Super-Properties": _makeSuperProperties(this.buildNumber, true),
            "sec-ch-ua": undefined,
            "sec-ch-ua-mobile": undefined,
            "sec-ch-ua-platform": undefined,
        };
    }
}

// ── Quest field helpers ─────────────────────────────────────────────────────────
function _getValue(d, ...keys) {
    if (!d) return undefined;
    for (const k of keys) if (k in d) return d[k];
    return undefined;
}
function _getTaskConfig(q) {
    return _getValue(
        q.config ?? {},
        "taskConfig",
        "task_config",
        "taskConfigV2",
        "task_config_v2",
    );
}
function _getUserStatus(q) {
    const us = _getValue(q, "userStatus", "user_status");
    return us && typeof us === "object" ? us : {};
}
function _getExpiresAt(q) {
    return _getValue(q.config ?? {}, "expiresAt", "expires_at");
}
function _isEnrolled(q) {
    return Boolean(_getValue(_getUserStatus(q), "enrolledAt", "enrolled_at"));
}
function _isCompleted(q) {
    return Boolean(_getValue(_getUserStatus(q), "completedAt", "completed_at"));
}
function _isCompletable(q) {
    const exp = _getExpiresAt(q);
    if (exp && new Date(exp) <= new Date()) return false;
    const tc = _getTaskConfig(q);
    return !!(tc?.tasks && SUPPORTED_TASKS.some((t) => tc.tasks[t] != null));
}
function _getQuestName(q) {
    const m = (q.config ?? {}).messages ?? {};
    return (
        _getValue(m, "questName", "quest_name", "gameTitle", "game_title")?.trim?.() ||
        (q.config ?? {}).application?.name ||
        `Quest#${q.id ?? "?"}`
    );
}
function _getTaskType(q) {
    const tc = _getTaskConfig(q);
    return (tc?.tasks && SUPPORTED_TASKS.find((t) => tc.tasks[t] != null)) ?? null;
}
function _getSecondsNeeded(q) {
    const tc = _getTaskConfig(q),
        t = _getTaskType(q);
    return !tc || !t ? 0 : tc.tasks[t]?.target ?? 0;
}
function _getSecondsDone(q) {
    const t = _getTaskType(q);
    return t ? _getUserStatus(q).progress?.[t]?.value ?? 0 : 0;
}
function _getEnrolledAt(q) {
    return _getValue(_getUserStatus(q), "enrolledAt", "enrolled_at");
}
function _getApplicationId(q) {
    const tc = _getTaskConfig(q);
    return (
        (q.config ?? {}).application?.id ??
        tc?.tasks?.ACHIEVEMENT_IN_ACTIVITY?.applications?.[0]?.id ??
        null
    );
}
function _makeActivityHeaders(questId, authToken = "", activityReferrer = null, userAgent = DESKTOP_USER_AGENT) {
    const headers = {
        "Accept-Language": "vi,en-US;q=0.9,en;q=0.8",
        "User-Agent": userAgent,
        Pragma: "no-cache",
        Priority: "u=1, i",
        "sec-ch-ua": '"Not)A;Brand";v="8", "Chromium";v="138"',
        "sec-ch-ua-mobile": "?0",
        "sec-ch-ua-platform": '"Windows"',
        "sec-fetch-dest": "empty",
        "sec-fetch-mode": "cors",
        "sec-fetch-site": "same-origin",
        "Content-Type": "application/json",
        "X-Auth-Token": authToken,
        "X-Discord-Quest-ID": String(questId),
    };
    if (activityReferrer) headers.Referer = activityReferrer;
    return headers;
}
function _isMobileOnlyTask(q) {
    const tc = _getTaskConfig(q);
    return Boolean(tc?.tasks?.WATCH_VIDEO_ON_MOBILE) && !tc?.tasks?.WATCH_VIDEO;
}

// Asset values in config.assets ALREADY contain the full path (e.g.
// "quests/{id}/{file}.jpg"), so just prefix the CDN host. Some assets are the
// literal string "PLACEHOLDER" — treat those as absent.
function _questAssetUrl(asset) {
    if (!asset || asset === "PLACEHOLDER") return null;
    if (/^https?:\/\//.test(asset)) return asset;
    return `https://cdn.discordapp.com/${String(asset).replace(/^\/+/, "")}`;
}

/** Extract the rich media + branding of a quest so the UI can render a card that
 *  looks like Discord's original. Field access is defensive (snake/camel + theme
 *  variants; base logotype/game_tile are often "PLACEHOLDER").*/
function _questMedia(q) {
    const cfg = q.config ?? {};
    const a = cfg.assets ?? {};
    const messages = cfg.messages ?? {};
    const app = cfg.application ?? {};
    const rewardsCfg = cfg.rewards_config ?? cfg.rewardsConfig ?? {};
    const rewards = Array.isArray(rewardsCfg.rewards)
        ? rewardsCfg.rewards
        : Array.isArray(cfg.rewards)
          ? cfg.rewards
          : [];
    const r0 = rewards[0] ?? null;
    const u = _questAssetUrl;
    const heroIsVideo = a.hero && /\.(mp4|webm)/i.test(a.hero);

    // The compact quest CARD uses the "quest bar hero" banner; fall back to hero.
    const bannerVideo =
        u(a.quest_bar_hero_video ?? a.questBarHeroVideo) ||
        (heroIsVideo ? u(a.hero) : u(a.hero_video ?? a.heroVideo));
    const bannerImage =
        u(a.quest_bar_hero ?? a.questBarHero) || (heroIsVideo ? null : u(a.hero));

    return {
        heroImage: bannerImage,
        heroVideo: bannerVideo,
        fullHero: heroIsVideo ? null : u(a.hero),
        fullHeroVideo: heroIsVideo ? u(a.hero) : u(a.hero_video ?? a.heroVideo),
        gameTile: u(a.game_tile_dark) || u(a.game_tile_light) || u(a.game_tile),
        logotype: u(a.logotype_dark) || u(a.logotype_light) || u(a.logotype),
        colors: cfg.colors ?? cfg.gradient ?? null,
        gameTitle: messages.game_title ?? messages.gameTitle ?? app.name ?? null,
        gamePublisher: messages.game_publisher ?? messages.gamePublisher ?? null,
        questName: messages.quest_name ?? messages.questName ?? null,
        expiresAt: cfg.expires_at ?? cfg.expiresAt ?? null,
        startsAt: cfg.starts_at ?? cfg.startsAt ?? null,
        applicationId: app.id ?? null,
        reward: r0
            ? {
                  name:
                      r0.messages?.name ??
                      r0.messages?.name_with_article ??
                      r0.name ??
                      null,
                  orbs: r0.orb_quantity ?? r0.orbQuantity ?? null,
              }
            : null,
    };
}

function summarizeQuest(q) {
    return {
        id: String(q.id),
        name: _getQuestName(q),
        taskType: _getTaskType(q),
        needed: _getSecondsNeeded(q),
        done: _getSecondsDone(q),
        enrolled: _isEnrolled(q),
        completed: _isCompleted(q),
        media: _questMedia(q),
    };
}

class QuestAutocompleter {
    /** @param {DiscordAPI} api  @param {{label?:string,onEvent?:Function,abort?:{stopped:boolean}}} opts */
    constructor(api, opts = {}) {
        this.api = api;
        this.label = opts.label ?? "";
        this.onEvent = typeof opts.onEvent === "function" ? opts.onEvent : null;
        // Task types the owner turned off on /quests (questSettings.disabledTaskTypes):
        // such a quest is never enrolled or run, so a type that keeps failing no
        // longer burns five minutes per pass stalling.
        this.skipTaskTypes = new Set(opts.skipTaskTypes ?? []);
        // Shared with the caller's run loop so a stop/remove can break an in-flight
        // completion loop, not just the gap between two quests.
        this.abort = opts.abort ?? null;
        this._httpPost = typeof opts.httpPost === "function" ? opts.httpPost : axios.post;
        this.completedIds = new Set();
        this._unreachableSince = null;
        this._cachedChannelId = null;
        this._lastFetched = null;
    }

    _log(msg) {
        console.log(`[Quest]${this.label ? ` ${this.label}` : ""} ${msg}`);
    }
    _throwIfAborted() {
        if (this.abort?.stopped) {
            const e = new Error("Stopped on request.");
            e.aborted = true;
            throw e;
        }
    }
    /** A progress request got no HTTP answer (axios gives no response); throws
     *  `egressDown` once that has lasted EGRESS_DOWN_MS. Any answer clears it. */
    _throwIfUnreachable(err) {
        if (!axios.isAxiosError(err) || err.response) return;
        const now = Date.now();
        this._unreachableSince ??= now;
        if (now - this._unreachableSince < EGRESS_DOWN_MS) return;
        const e = new Error(
            `Discord unreachable for ${Math.round((now - this._unreachableSince) / 1000)}s: ${String(err.message).slice(0, 200)}`,
        );
        e.egressDown = true;
        throw e;
    }
    /** Whether this quest's task type is allowed to run (the owner can disable a type
     *  that keeps failing). A quest with no supported task type is left to the other
     *  checks (`_isCompletable` already rejects it). */
    taskAllowed(q) {
        const t = _getTaskType(q);
        return !t || !this.skipTaskTypes.has(t);
    }
    _emit(event) {
        if (this.onEvent) {
            try {
                this.onEvent(event);
            } catch {}
        }
    }

    async _getValidChannelId() {
        if (this._cachedChannelId) return this._cachedChannelId;
        try {
            const dmRes = await this.api.get("/users/@me/channels");
            if (dmRes.status === 200 && Array.isArray(dmRes.data) && dmRes.data.length) {
                this._cachedChannelId = dmRes.data[0].id;
                return this._cachedChannelId;
            }
        } catch {}
        try {
            const guildRes = await this.api.get("/users/@me/guilds");
            if (guildRes.status === 200 && Array.isArray(guildRes.data)) {
                for (const guild of guildRes.data) {
                    try {
                        const chRes = await this.api.get(`/guilds/${guild.id}/channels`);
                        if (chRes.status === 200 && Array.isArray(chRes.data)) {
                            const vc = chRes.data.find((c) => c.type === 2);
                            if (vc) {
                                this._cachedChannelId = vc.id;
                                return this._cachedChannelId;
                            }
                        }
                    } catch {}
                }
            }
        } catch {}
        return "1";
    }

    async fetchQuests() {
        try {
            const res = await this.api.get("/quests/@me");
            if (res.status === 200) {
                const d = res.data;
                const list = Array.isArray(d) ? d : d?.quests ?? [];
                this._lastFetched = list;
                return list;
            }
            _throwIfUnauthorized(res, "Fetching the quest list failed");
            if (res.status === 429) {
                await sleep(res.data?.retry_after ?? 10);
                return this.fetchQuests();
            }
            return [];
        } catch (err) {
            if (err?.invalidToken) throw err;
            return [];
        }
    }

    async _enrollAll(questObjs) {
        if (!questObjs.length) return;
        const enrollOne = async (q) => {
            try {
                const isAndroid = _isMobileOnlyTask(q);
                for (let i = 1; i <= 3; i++) {
                    const res = await this.api.post(
                        `/quests/${q.id}/enroll`,
                        {
                            location: isAndroid ? 12 : 11,
                            is_targeted: false,
                            metadata_sealed: null,
                            traffic_metadata_raw: q.traffic_metadata_raw ?? null,
                            traffic_metadata_sealed: q.traffic_metadata_sealed ?? null,
                        },
                        isAndroid ? { headers: this.api.androidEnrollHeaders() } : {},
                    );
                    if (res.status === 401) {
                        const e = new Error("Discord rejected the token on enroll (401)");
                        e.invalidToken = true;
                        throw e;
                    }
                    if (res.status === 429) {
                        await sleep((res.data?.retry_after ?? 5) + 1);
                        continue;
                    }
                    if (![200, 201, 204].includes(res.status))
                        this._log(
                            `⚠ Could not enroll "${_getQuestName(q)}" (HTTP ${res.status}) — skipped.`,
                        );
                    break;
                }
            } catch (err) {
                if (err?.invalidToken) throw err;
            }
        };
        const CONCURRENCY = 5;
        for (let i = 0; i < questObjs.length; i += CONCURRENCY) {
            const batch = questObjs.slice(i, i + CONCURRENCY);
            const results = await Promise.allSettled(batch.map(enrollOne));
            const invalid = results.find(
                (r) => r.status === "rejected" && r.reason?.invalidToken,
            );
            if (invalid) throw invalid.reason;
        }
    }

    async autoAccept(quests) {
        const unaccepted = quests.filter(
            (q) => !_isEnrolled(q) && !_isCompleted(q) && _isCompletable(q) && this.taskAllowed(q),
        );
        if (!unaccepted.length) return quests;
        await this._enrollAll(unaccepted);
        await sleep(1);
        return this.fetchQuests();
    }

    async enrollSelected(ids) {
        const idSet = new Set((ids ?? []).map(String));
        if (!idSet.size) return;
        const quests = this._lastFetched ?? (await this.fetchQuests());
        const toEnroll = quests.filter(
            (q) =>
                idSet.has(String(q.id)) &&
                !_isEnrolled(q) &&
                !_isCompleted(q) &&
                _isCompletable(q) &&
                this.taskAllowed(q),
        );
        await this._enrollAll(toEnroll);
    }

    async processQuest(quest) {
        const taskType = _getTaskType(quest);
        if (!taskType || this.completedIds.has(quest.id)) return;
        const name = _getQuestName(quest);
        const needed = _getSecondsNeeded(quest);
        const startedAt = Date.now();
        this._log(`▶ Started "${name}" (${taskType})${needed ? ` — needs ${needed}s` : ""}`);
        this._emit({
            type: "quest_start",
            questId: String(quest.id),
            name,
            taskType,
            needed,
            media: _questMedia(quest),
        });
        try {
            if (["WATCH_VIDEO", "WATCH_VIDEO_ON_MOBILE"].includes(taskType))
                await this._completeVideo(quest);
            else if (GAME_HEARTBEAT_TASKS.includes(taskType))
                await this._completeGameHeartbeat(quest, taskType);
            else if (taskType === "PLAY_ACTIVITY") await this._completeActivity(quest);
            else if (taskType === "ACHIEVEMENT_IN_ACTIVITY")
                await this._completeAchievement(quest);
        } catch (err) {
            // A stalled quest is this quest's problem, not the account's: skip it and
            // move on. invalidToken / aborted / egressDown still bubble up to the caller's loop.
            if (!err?.questStalled) throw err;
            this.completedIds.add(quest.id); // don't retry it in the same session
            this._log(`⏭ Skipped ${err.message}`);
            this._emit({
                type: "quest_skipped",
                questId: String(quest.id),
                name,
                reason: err.message,
            });
            return { skipped: true, reason: err.message };
        }
        this.completedIds.add(quest.id);
        const secs = Math.round((Date.now() - startedAt) / 1000);
        this._log(`✓ Completed "${name}" (took ${secs}s)`);
        this._emit({ type: "quest_done", questId: String(quest.id), name, took: secs });
        return { skipped: false };
    }

    _emitProgress(questId, name, done, needed) {
        this._emit({
            type: "quest_progress",
            questId: String(questId),
            name,
            done: Math.round(done),
            needed,
            percent: needed ? Math.round((done / needed) * 100) : 0,
        });
    }

    async _completeVideo(quest) {
        const qid = quest.id,
            needed = _getSecondsNeeded(quest);
        const name = _getQuestName(quest);
        let done = _getSecondsDone(quest);
        let lastLog = 0;
        const enrolledTs =
            (_getEnrolledAt(quest) ? new Date(_getEnrolledAt(quest)).getTime() : Date.now()) /
            1000;
        const startedAt = Date.now();
        const maxRunMs = needed * 2000 + 10 * 60_000;
        let lastDone = done,
            lastProgressAt = startedAt,
            lastAnswer = null;
        this._unreachableSince = null;

        while (done < needed) {
            this._throwIfAborted();
            _throwIfExpired(quest, name);
            const maxAllowed = Date.now() / 1000 - enrolledTs + 10;
            if (maxAllowed - done >= 7) {
                try {
                    const res = await this.api.post(`/quests/${qid}/video-progress`, {
                        timestamp: Math.min(needed, done + 7 + Math.random()),
                    });
                    this._unreachableSince = null;
                    _throwIfUnauthorized(res, "Video progress failed");
                    if (res.status === 200) {
                        if (res.data.completed_at) return;
                        done = Math.min(needed, done + 7);
                        lastAnswer = null;
                    } else if (res.status === 429) {
                        lastAnswer = _answerOf(res);
                        await sleep((res.data?.retry_after ?? 5) + 1);
                        // `continue` skips the check at the bottom of the loop, so a
                        // permanent rate-limit needs its own way out.
                        _throwIfStalled(name, {
                            lastProgressAt,
                            startedAt,
                            maxRunMs,
                            done,
                            needed,
                            lastAnswer,
                        });
                        continue;
                    } else {
                        // Not logged here: this loop posts every second.
                        lastAnswer = _answerOf(res);
                    }
                } catch (err) {
                    // Never swallow control-flow errors — that is what kept this loop alive.
                    if (err?.invalidToken || err?.questStalled || err?.aborted) throw err;
                    lastAnswer = _failureOf(err);
                    this._throwIfUnreachable(err);
                }
            }
            if (done > lastDone) {
                lastDone = done;
                lastProgressAt = Date.now();
            }
            _throwIfStalled(name, { lastProgressAt, startedAt, maxRunMs, done, needed, lastAnswer });
            if (Date.now() - lastLog > 30000) {
                this._log(`   "${name}": ${Math.round(done)}/${needed}s`);
                this._emitProgress(qid, name, done, needed);
                lastLog = Date.now();
            }
            if (done + 7 >= needed) break;
            await sleep(1);
        }
        try {
            const res = await this.api.post(`/quests/${qid}/video-progress`, {
                timestamp: needed,
            });
            _throwIfUnauthorized(res, "Video finish failed");
        } catch (err) {
            if (err?.invalidToken) throw err;
        }
    }

    async _completeGameHeartbeat(quest, taskType) {
        const qid = quest.id,
            needed = _getSecondsNeeded(quest);
        const name = _getQuestName(quest);
        let done = _getSecondsDone(quest);
        let lastLog = 0;
        const applicationId = _getApplicationId(quest);
        const startedAt = Date.now();
        const maxRunMs = needed * 2000 + 10 * 60_000; // 900s -> 40 phút
        let lastDone = done,
            lastProgressAt = startedAt,
            lastAnswer = null;
        this._unreachableSince = null;

        while (done < needed) {
            this._throwIfAborted();
            _throwIfExpired(quest, name);
            try {
                const res = await this.api.post(`/quests/${qid}/heartbeat`, {
                    application_id: applicationId,
                    terminal: false,
                });
                this._unreachableSince = null;
                _throwIfUnauthorized(res, "Heartbeat failed");
                if (res.status === 200) {
                    done = res.data.progress?.[taskType]?.value ?? done;
                    if (res.data.completed_at || done >= needed) break;
                    lastAnswer = `HTTP 200, progress ${res.data.progress?.[taskType]?.value ?? "missing"}`;
                } else if (res.status === 429) {
                    lastAnswer = _answerOf(res);
                    await sleep((res.data?.retry_after ?? 10) + 1);
                    // `continue` skips the check at the bottom of the loop, so a
                    // permanent rate-limit needs its own way out.
                    _throwIfStalled(name, { lastProgressAt, startedAt, maxRunMs, done, needed, lastAnswer });
                    continue;
                } else {
                    // This branch used to fall through silently — that was the livelock.
                    lastAnswer = _answerOf(res);
                    this._log(`⚠ "${name}" heartbeat ${lastAnswer}`);
                }
            } catch (err) {
                // Never swallow control-flow errors — that is what kept this loop alive.
                if (err?.invalidToken || err?.questStalled || err?.aborted) throw err;
                lastAnswer = _failureOf(err);
                this._throwIfUnreachable(err);
            }
            if (done > lastDone) {
                lastDone = done;
                lastProgressAt = Date.now();
            }
            _throwIfStalled(name, { lastProgressAt, startedAt, maxRunMs, done, needed, lastAnswer });
            if (Date.now() - lastLog > 30000) {
                this._log(`   "${name}": ${Math.round(done)}/${needed}s`);
                this._emitProgress(qid, name, done, needed);
                lastLog = Date.now();
            }
            await sleep(HEARTBEAT_INTERVAL);
        }
        try {
            const res = await this.api.post(`/quests/${qid}/heartbeat`, {
                application_id: applicationId,
                terminal: true,
            });
            _throwIfUnauthorized(res, "Terminal heartbeat failed");
        } catch (err) {
            if (err?.invalidToken) throw err;
        }
    }

    async _completeActivity(quest) {
        const qid = quest.id,
            needed = _getSecondsNeeded(quest);
        const name = _getQuestName(quest);
        let done = _getSecondsDone(quest);
        let lastLog = 0;
        const channelId = await this._getValidChannelId();
        const streamKey = `call:${channelId}:1`;
        const startedAt = Date.now();
        const maxRunMs = needed * 2000 + 10 * 60_000;
        let lastDone = done,
            lastProgressAt = startedAt,
            lastAnswer = null;
        this._unreachableSince = null;

        while (done < needed) {
            this._throwIfAborted();
            _throwIfExpired(quest, name);
            try {
                const res = await this.api.post(`/quests/${qid}/heartbeat`, {
                    stream_key: streamKey,
                    terminal: false,
                });
                this._unreachableSince = null;
                _throwIfUnauthorized(res, "Activity heartbeat failed");
                if (res.status === 200) {
                    done = res.data.progress?.PLAY_ACTIVITY?.value ?? done;
                    if (res.data.completed_at || done >= needed) break;
                    lastAnswer = `HTTP 200, progress ${res.data.progress?.PLAY_ACTIVITY?.value ?? "missing"}`;
                } else if (res.status === 429) {
                    lastAnswer = _answerOf(res);
                    await sleep((res.data?.retry_after ?? 10) + 1);
                    // `continue` skips the check at the bottom of the loop, so a
                    // permanent rate-limit needs its own way out.
                    _throwIfStalled(name, { lastProgressAt, startedAt, maxRunMs, done, needed, lastAnswer });
                    continue;
                } else {
                    lastAnswer = _answerOf(res);
                    this._log(`⚠ "${name}" activity heartbeat ${lastAnswer}`);
                }
            } catch (err) {
                // Never swallow control-flow errors — that is what kept this loop alive.
                if (err?.invalidToken || err?.questStalled || err?.aborted) throw err;
                lastAnswer = _failureOf(err);
                this._throwIfUnreachable(err);
            }
            if (done > lastDone) {
                lastDone = done;
                lastProgressAt = Date.now();
            }
            _throwIfStalled(name, { lastProgressAt, startedAt, maxRunMs, done, needed, lastAnswer });
            if (Date.now() - lastLog > 30000) {
                this._log(`   "${name}": ${Math.round(done)}/${needed}s`);
                this._emitProgress(qid, name, done, needed);
                lastLog = Date.now();
            }
            await sleep(HEARTBEAT_INTERVAL);
        }
        try {
            const res = await this.api.post(`/quests/${qid}/heartbeat`, {
                stream_key: streamKey,
                terminal: true,
            });
            _throwIfUnauthorized(res, "Terminal activity heartbeat failed");
        } catch (err) {
            if (err?.invalidToken) throw err;
        }
    }

    _failQuest(msg) {
        this._log(`⚠ ${msg}`);
        throw _stalled(msg);
    }

    async _postWithRetry(questName, step, send, { maxAttempts = 3, checkDiscordAuth = true } = {}) {
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            this._throwIfAborted();
            let res;
            try {
                res = await send();
                this._unreachableSince = null;
            } catch (err) {
                if (err?.invalidToken || err?.questStalled || err?.aborted) throw err;
                this._throwIfUnreachable(err);
                this._failQuest(`"${questName}" ${step} ${_failureOf(err)}`);
            }
            if (checkDiscordAuth) _throwIfUnauthorized(res, `${questName} ${step} failed`);
            if (res.status === 429 && attempt < maxAttempts) {
                const waitSec = (res.data?.retry_after ?? 5) + 1;
                this._log(`⚠ "${questName}" ${step} rate-limited (429) — retrying in ${waitSec}s`);
                await sleep(waitSec);
                continue;
            }
            return res;
        }
    }

    async _getActivityReferrer(applicationId, questName = "") {
        const res = await this._postWithRetry(questName || applicationId, "proxy-ticket", () =>
            this.api.post(`/applications/${applicationId}/proxy-tickets`, {}),
        );
        if (res.status < 200 || res.status >= 300 || !res.data?.ticket) {
            this._failQuest(`"${questName || applicationId}" proxy-ticket failed — ${_answerOf(res)}`);
        }
        const referrer = new URL(`https://${applicationId}.discordsays.com/`);
        referrer.searchParams.set("instance_id", "example-cl-instance");
        referrer.searchParams.set("platform", "desktop");
        referrer.searchParams.set("discord_proxy_ticket", res.data.ticket);
        return referrer.toString();
    }

    async _deauthorizeApplication(applicationId) {
        if (typeof this.api.get !== "function") return;
        try {
            const tokensRes = await this.api.get("/oauth2/tokens");
            if (tokensRes?.status === 200 && Array.isArray(tokensRes.data)) {
                const tokenInfo = tokensRes.data.find(
                    (t) => t.application?.id === applicationId,
                );
                if (tokenInfo && typeof this.api.delete === "function")
                    await this.api.delete(`/oauth2/tokens/${tokenInfo.id}`).catch(() => null);
            }
        } catch {}
    }

    async _verifyAchievementCompleted(qid, name, questTarget) {
        if (typeof this.api.get !== "function") return;
        for (let check = 1; check <= 2; check++) {
            this._throwIfAborted();
            const quests = await this.fetchQuests();
            const updated = quests.find((q) => String(q.id) === String(qid));
            if (!updated) return;
            if (_isCompleted(updated)) return;
            const done = _getSecondsDone(updated);
            if (questTarget > 0 && done >= questTarget) return;
            if (check === 1) {
                await sleep(2);
                continue;
            }
            this._failQuest(
                `"${name}" did not complete on Discord after progress update (${done}/${questTarget})`,
            );
        }
    }

    async _completeAchievement(quest) {
        const qid = quest.id;
        const name = _getQuestName(quest);
        const applicationId = _getApplicationId(quest);
        if (!applicationId) {
            this._failQuest(`"${name}" has no application id for ACHIEVEMENT_IN_ACTIVITY`);
        }
        const tc = _getTaskConfig(quest);
        const questTarget = tc?.tasks?.ACHIEVEMENT_IN_ACTIVITY?.target ?? 0;
        const proxyCfg = this.api.httpsAgent
            ? { httpsAgent: this.api.httpsAgent, proxy: false }
            : {};

        let authorized = false;
        try {
            const authRes = await this._postWithRetry(name, "OAuth authorize", () =>
                this.api.post(
                    `/oauth2/authorize`,
                    {
                        permissions: "0",
                        authorize: true,
                        integration_type: 1,
                        location_context: {
                            guild_id: "10000",
                            channel_id: "10000",
                            channel_type: 10000,
                        },
                    },
                    {
                        params: {
                            response_type: "code",
                            client_id: applicationId,
                            scope: "identify applications.commands applications.entitlements",
                            state: "",
                        },
                    },
                ),
            );
            if (authRes.status < 200 || authRes.status >= 300) {
                this._failQuest(`"${name}" OAuth authorize failed — ${_answerOf(authRes)}`);
            }
            const location = authRes.data?.location;
            let authCode = null;
            if (location) {
                try {
                    authCode = new URL(location).searchParams.get("code");
                } catch {}
            }
            if (!authCode) {
                this._failQuest(`"${name}" OAuth authorize returned no code — ${_answerOf(authRes)}`);
            }
            authorized = true;

            const activityReferrer = await this._getActivityReferrer(applicationId, name);
            const discordsaysOpts = (authToken) => ({
                headers: _makeActivityHeaders(qid, authToken, activityReferrer, this.api.userAgent),
                timeout: 20000,
                validateStatus: () => true,
                ...proxyCfg,
            });

            const authorizeRes = await this._postWithRetry(
                name,
                "discordsays authorize",
                () =>
                    this._httpPost(
                        `https://${applicationId}.discordsays.com/.proxy/acf/authorize`,
                        { code: authCode },
                        discordsaysOpts(""),
                    ),
                { checkDiscordAuth: false },
            );
            const activityToken = authorizeRes.data?.token;
            if (authorizeRes.status < 200 || authorizeRes.status >= 300 || !activityToken) {
                this._failQuest(`"${name}" discordsays authorize failed — ${_answerOf(authorizeRes)}`);
            }

            const progressRes = await this._postWithRetry(
                name,
                "discordsays progress",
                () =>
                    this._httpPost(
                        `https://${applicationId}.discordsays.com/.proxy/acf/quest/progress`,
                        { progress: questTarget, quest_id: qid },
                        discordsaysOpts(activityToken),
                    ),
                { checkDiscordAuth: false },
            );
            if (progressRes.status < 200 || progressRes.status >= 300) {
                this._failQuest(`"${name}" discordsays progress failed — ${_answerOf(progressRes)}`);
            }
        } finally {
            if (authorized && !this.abort?.stopped) {
                await this._deauthorizeApplication(applicationId);
            }
        }

        await this._verifyAchievementCompleted(qid, name, questTarget);
    }
}

/** Validate a token and resolve its Discord account (id + username).
 *  Pass an httpsAgent to route this account's traffic through an egress proxy — the
 *  resolved `api` reuses it for the whole run loop.
 *  A failure has two texts: `reason` (English) is what the panel stores and shows;
 *  `reasonVi` is what /api/external/quests answers, because arnto-auto puts that
 *  error straight into the buyer's "Kích hoạt thất bại" embed. */
async function resolveDiscordAccount(rawToken, httpsAgent = null, userAgent = null) {
    const token = String(rawToken ?? "").trim();
    if (!token) return { ok: false, invalidToken: false, reason: "The token is empty.", reasonVi: "Token trống." };
    const buildNumber = await getBuildNumber();
    const api = new DiscordAPI(token, buildNumber, httpsAgent, userAgent);
    try {
        const res = await api.get("/users/@me");
        if (res.status !== 200)
            return {
                ok: false,
                invalidToken: res.status === 401 || res.status === 403,
                reason: `Discord did not accept the token (HTTP ${res.status})`,
                reasonVi: `Token không hợp lệ (HTTP ${res.status})`,
            };
        return {
            ok: true,
            api,
            buildNumber,
            accountId: String(res.data.id),
            username: res.data.username ?? "Unknown",
        };
    } catch (err) {
        return {
            ok: false,
            invalidToken: false,
            reason: `Could not reach Discord: ${err.message}`,
            reasonVi: `Không kết nối được Discord: ${err.message}`,
        };
    }
}

module.exports = {
    DiscordAPI,
    QuestAutocompleter,
    resolveDiscordAccount,
    getBuildNumber,
    warmBuildNumber,
    summarizeQuest,
    SUPPORTED_TASKS,
    isInvalidTokenError: (err) =>
        err?.invalidToken || /401|403|unauthorized/i.test(err?.message ?? ""),
    // quest field helpers used by questService
    _fields: {
        isEnrolled: _isEnrolled,
        isCompleted: _isCompleted,
        isCompletable: _isCompletable,
        getQuestName: _getQuestName,
        getTaskType: _getTaskType,
    },
};
