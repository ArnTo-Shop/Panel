// Pure script builders for Tools → Discord DevTools scripts.
// Generates self-contained browser/Electron Console snippets (zero external
// dependencies) matching the Discord API payloads in server/services/badgeEngine.js,
// badgeReader.js and questEngine.js.

export const VARIETY_TIERS = [
    { key: "sampler", name: "Sampler", threshold: 2 },
    { key: "dabbler", name: "Dabbler", threshold: 5 },
    { key: "enthusiast", name: "Enthusiast", threshold: 10 },
    { key: "ranger", name: "Ranger", threshold: 15 },
    { key: "explorer", name: "Explorer", threshold: 20 },
    { key: "adventurer", name: "Adventurer", threshold: 30 },
    { key: "voyager", name: "Voyager", threshold: 40 },
    { key: "maverick", name: "Maverick", threshold: 60 },
    { key: "polymath", name: "Polymath", threshold: 80 },
    { key: "universalist", name: "Universalist", threshold: 100 },
];

export const HYPESQUAD_HOUSES = [
    { id: 1, key: "bravery", name: "Bravery" },
    { id: 2, key: "brilliance", name: "Brilliance" },
    { id: 3, key: "balance", name: "Balance" },
];

export const DEVTOOLS_SCRIPTS = [
    {
        id: "variety",
        name: "Game Variety",
        filename: "discord-game-variety.js",
        description: "Send 1-minute game sessions to /api/v9/science to unlock Game Variety badge tiers.",
        keywords: ["game variety", "badge", "sampler", "universalist", "science"],
    },
    {
        id: "hypesquad",
        name: "HypeSquad",
        filename: "discord-hypesquad.js",
        description: "Switch your HypeSquad house (Bravery, Brilliance, or Balance) immediately.",
        keywords: ["hypesquad", "bravery", "brilliance", "balance", "badge"],
    },
    {
        id: "quest",
        name: "Quest completer",
        filename: "discord-quests.js",
        description: "Auto-enroll and complete active video, game, and activity Quests from DevTools Console.",
        keywords: ["quest", "orbs", "video", "heartbeat", "activity"],
    },
    {
        id: "token",
        name: "Token & User-Agent",
        filename: "discord-token-ua.js",
        description: "Extract your Discord token and browser User-Agent and print them in DevTools Console.",
        keywords: ["token", "user-agent", "useragent", "ua", "webpack", "localstorage"],
    },
];

export const scriptById = (id) => DEVTOOLS_SCRIPTS.find((s) => s.id === id) || null;

// Shared browser/Electron Console preamble: token auto-detection (webpack +
// localStorage + prompt fallback), super-properties and timezone headers.
function sharedPreamble(token = "") {
    const tokenLiteral = JSON.stringify(String(token || "").trim());
    return `    const TOKEN = ${tokenLiteral};
    const API = "https://discord.com/api/v9";
    const BUILD_FALLBACK = 539951;
    const LOCALE_TZ = {
        vi: "Asia/Ho_Chi_Minh", th: "Asia/Bangkok", id: "Asia/Jakarta",
        ja: "Asia/Tokyo", ko: "Asia/Seoul", "zh-CN": "Asia/Shanghai",
        "zh-TW": "Asia/Taipei", "en-US": "America/New_York", "en-GB": "Europe/London",
        de: "Europe/Berlin", fr: "Europe/Paris", "es-ES": "Europe/Madrid",
        it: "Europe/Rome", nl: "Europe/Amsterdam", pl: "Europe/Warsaw",
        "pt-BR": "America/Sao_Paulo", ru: "Europe/Moscow", tr: "Europe/Istanbul",
    };

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const toBase64 = (obj) => btoa(unescape(encodeURIComponent(JSON.stringify(obj))));

    function getToken() {
        if (TOKEN) return TOKEN;
        let token = null;

        try {
            window.webpackChunkdiscord_app?.push([[Symbol()], {}, (o) => {
                const cache = o?.c;
                if (!cache || typeof cache !== "object") return;

                for (const mod of Object.values(cache)) {
                    try {
                        const exportsObj = mod?.exports;
                        if (!exportsObj || exportsObj === window || typeof exportsObj !== "object") continue;

                        if (typeof exportsObj.getToken === "function") {
                            token = exportsObj.getToken();
                            if (token) break;
                        }

                        for (const key of Object.keys(exportsObj)) {
                            const val = exportsObj[key];
                            if (
                                val &&
                                typeof val === "object" &&
                                typeof val.getToken === "function" &&
                                val[Symbol.toStringTag] !== "IntlMessagesProxy"
                            ) {
                                token = val.getToken();
                                if (token) break;
                            }
                        }
                        if (token) break;
                    } catch {}
                }
            }]);
            window.webpackChunkdiscord_app?.pop();
        } catch (err) {
            console.warn("Webpack lookup error:", err);
        }

        if (!token) {
            try {
                const raw = localStorage.getItem("token");
                if (raw) token = raw.replace(/^"+|"+$/g, "").replace(/^'+|'+$/g, "");
            } catch {}
        }

        return token || prompt("Could not auto-detect Discord token. Paste your token:")?.trim() || null;
    }

    const token = getToken();
    if (!token) return console.error("[DevTools] No Discord token provided. Aborted.");

    const heartbeatSession = crypto.randomUUID();
    const launchSignature = crypto.randomUUID();
    const buildNumber = Number(window.GLOBAL_ENV?.SENTRY_TAGS?.buildNumber) || BUILD_FALLBACK;

    const makeSuperProps = (locale = "en-US") => toBase64({
        os: "Windows",
        browser: "Discord Client",
        release_channel: "stable",
        client_version: "1.0.9253",
        os_version: "10.0.26200",
        os_arch: "x64",
        app_arch: "x64",
        system_locale: locale,
        has_client_mods: false,
        browser_user_agent: navigator.userAgent,
        browser_version: "42.7.1",
        os_sdk_version: "26200",
        client_build_number: buildNumber,
        native_build_number: 88414,
        client_event_source: null,
        client_app_state: "focused",
        client_launch_id: crypto.randomUUID(),
        launch_signature: launchSignature,
        client_heartbeat_session_id: heartbeatSession,
    });

    const baseHeaders = (locale = "en-US") => ({
        authorization: token,
        "content-type": "application/json",
        "x-debug-options": "bugReporterEnabled",
        "x-discord-locale": locale,
        "x-discord-timezone": LOCALE_TZ[locale] ?? "Asia/Ho_Chi_Minh",
        "x-super-properties": makeSuperProps(locale),
    });`;
}

export function buildVarietyScript({
    targetGames = 100,
    overshoot = true,
    skipExisting = true,
    token = "",
} = {}) {
    const target = Math.max(1, Math.min(5000, Math.round(Number(targetGames) || 100)));
    const mult = overshoot ? 1.1 : 1;
    const skip = Boolean(skipExisting);

    return `(async () => {
    const TARGET_GAMES = ${target};
    const OVERSHOOT = ${mult};
    const SKIP_EXISTING = ${skip};
    const BATCH_SIZE = 50;
    const BATCH_DELAY = 300;
    const RETRY_DELAYS = [2000, 5000, 15000, 30000];
    const DURATION_MS = 60_000;
    const MAX_BACKDATE_MS = 365 * 24 * 60 * 60_000;

${sharedPreamble(token)}

    console.log("[Variety] Fetching account & analytics_token...");
    const meRes = await fetch(\`\${API}/users/@me?with_analytics_token=true\`, {
        headers: baseHeaders("en-US"),
    });
    if (meRes.status === 401 || meRes.status === 403) {
        return console.error(\`[Variety] Invalid or dead token (HTTP \${meRes.status}).\`);
    }
    if (!meRes.ok) return console.error(\`[Variety] /users/@me failed (HTTP \${meRes.status}).\`);
    const me = await meRes.json();
    if (!me.analytics_token) return console.error("[Variety] Could not get analytics_token.");

    const locale = me.locale || "en-US";
    const analyticsToken = me.analytics_token;
    console.log(\`[Variety] Account: \${me.username} (\${me.id}) | Locale: \${locale}\`);

    let currentVariety = 0;
    const playedIds = new Set();
    if (SKIP_EXISTING) {
        const badgeHeaders = { ...baseHeaders("en-US"), "x-discord-locale": "en-US" };
        let bRes = await fetch(\`\${API}/users/@me/badges\`, { headers: badgeHeaders });
        if (bRes.status === 404) bRes = await fetch(\`\${API}/users/\${me.id}/badges\`, { headers: badgeHeaders });
        if (bRes.ok) {
            let data = await bRes.json();
            let hit = (data?.badges || []).find((b) => b.badge_id === 21);
            if (!hit) {
                await sleep(900);
                const again = await fetch(\`\${API}/users/@me/badges\`, { headers: badgeHeaders });
                if (again.ok) data = await again.json();
                hit = (data?.badges || []).find((b) => b.badge_id === 21);
            }
            if (hit) {
                currentVariety = Number.isFinite(hit.progress?.[0]?.current)
                    ? hit.progress[0].current
                    : Number(String(hit.info_label || "").replace(/[^\\d]/g, "")) || 0;
            }
        }
        try {
            const statsRes = await fetch(\`\${API}/users/@me/activities/statistics/applications\`, {
                headers: baseHeaders(locale),
            });
            if (statsRes.ok) {
                const stats = await statsRes.json();
                for (const s of stats || []) {
                    if (s?.application_id) playedIds.add(String(s.application_id));
                }
            }
        } catch {}
    }

    console.log(\`[Variety] Current: \${currentVariety} | Target: \${TARGET_GAMES}\`);
    const need = Math.ceil(Math.max(0, TARGET_GAMES - currentVariety) * OVERSHOOT);
    if (need <= 0) return console.log("[Variety] Target already reached!");

    console.log("[Variety] Loading detectable games...");
    const gRes = await fetch(\`\${API}/applications/detectable\`);
    if (!gRes.ok) return console.error(\`[Variety] Failed to load games (HTTP \${gRes.status}).\`);
    const rawGames = await gRes.json();

    const seen = new Set();
    const freshGames = [];
    for (const entry of rawGames) {
        const id = String(entry?.id ?? "");
        if (!/^\\d+$/.test(id) || seen.has(id) || playedIds.has(id)) continue;
        const exe = (entry.executables || []).find((e) => e.os === "win32" && e.name);
        if (!exe) continue;
        seen.add(id);
        freshGames.push({ id, name: entry.name ?? "Unknown", exe: exe.name });
    }

    if (freshGames.length < need) {
        return console.error(\`[Variety] Not enough new games: need \${need}, found \${freshGames.length}.\`);
    }

    const picked = freshGames.slice(0, need);
    console.log(\`[Variety] Sending \${picked.length} games across \${Math.ceil(picked.length / BATCH_SIZE)} batches...\`);

    let seq = 0;
    const nextSeq = () => ++seq;

    const buildSessionEvents = (game, index) => {
        const sessionId = crypto.randomUUID();
        const back = (index * DURATION_MS) % MAX_BACKDATE_MS;
        const now = Date.now() - back;
        const start = now - DURATION_MS < 0 ? now : now - DURATION_MS;

        const heartbeat = (durationMs, initial, final, ts) => ({
            type: "running_game_heartbeat",
            properties: {
                client_track_timestamp: ts,
                client_heartbeat_session_id: heartbeatSession,
                event_sequence_number: nextSeq(),
                game_id: game.id,
                game_name: game.name,
                game_metadata: null,
                game_executable: game.exe,
                game_detection_enabled: true,
                initial_heartbeat: initial,
                final_heartbeat: final,
                game_session_id: sessionId,
                duration_tracked_ms: durationMs,
                rtc_connection_id: null,
                media_session_id: null,
                launch_signature: launchSignature,
                client_app_state: "focused",
                client_send_timestamp: ts,
            },
        });

        const launch = {
            type: "launch_game",
            properties: {
                client_track_timestamp: now,
                client_heartbeat_session_id: heartbeatSession,
                event_sequence_number: nextSeq(),
                game: game.name,
                game_id: game.id,
                verified: true,
                elevated: false,
                is_launcher: false,
                game_platform: "desktop",
                detection_method: "verified_game",
                is_overlay_enabled: false,
                is_overlay_game_enabled: true,
                is_overlay_game_source: "OOP_DEFAULT_DATABASE",
                fullscreen_type: "UNKNOWN",
                hardware_display_count: 1,
                overlay_method: "Disabled",
                activity_status_enabled: true,
                activity_status_shared_guilds: [],
                current_user_status: "online",
                game_detection_enabled: true,
                executable_path: game.exe,
                voice_channel_id: null,
                voice_channel_type: null,
                voice_channel_bitrate: null,
                voice_channel_guild_id: null,
                hidden_by_distributor: false,
                game_metadata: null,
                client_performance_cpu: null,
                client_performance_memory: null,
                cpu_core_count: null,
                accessibility_features: 0,
                rendered_locale: locale,
                launch_signature: launchSignature,
                client_rtc_state: null,
                client_app_state: "focused",
                client_send_timestamp: now,
            },
        };

        return [heartbeat(0, true, false, start), launch, heartbeat(DURATION_MS, false, true, now)];
    };

    async function postBatch(events) {
        let retryAfterMs = 0;
        const sendOnce = async () => {
            try {
                const res = await fetch(\`\${API}/science\`, {
                    method: "POST",
                    headers: baseHeaders(locale),
                    body: JSON.stringify({ token: analyticsToken, events }),
                });
                if (res.status === 429) {
                    const body = await res.clone().json().catch(() => ({}));
                    const sec = Number(body?.retry_after ?? res.headers.get("retry-after"));
                    retryAfterMs = Number.isFinite(sec) && sec > 0 ? Math.ceil(sec * 1000) : 0;
                }
                return res.status;
            } catch {
                return 0;
            }
        };

        let status = await sendOnce();
        for (let r = 0; status !== 204 && status !== 401 && status !== 403 && r < RETRY_DELAYS.length; r++) {
            const wait = Math.max(RETRY_DELAYS[r], retryAfterMs);
            console.warn(\`[Variety] HTTP \${status}, retrying in \${wait}ms...\`);
            await sleep(wait);
            status = await sendOnce();
        }
        return status;
    }

    let sent = 0;
    let failedInARow = 0;
    for (let i = 0; i < picked.length; i += BATCH_SIZE) {
        const chunk = picked.slice(i, i + BATCH_SIZE);
        const batchNo = Math.floor(i / BATCH_SIZE) + 1;
        const events = chunk.flatMap((game, k) => buildSessionEvents(game, i + k));
        const status = await postBatch(events);

        if (status === 204) {
            sent += chunk.length;
            failedInARow = 0;
            console.log(\`[Variety] Batch \${batchNo}: \${sent}/\${picked.length} games\`);
        } else if (status === 401 || status === 403) {
            return console.error(\`[Variety] Aborted: HTTP \${status}. Sent \${sent}/\${picked.length}.\`);
        } else {
            failedInARow++;
            console.error(\`[Variety] Batch \${batchNo} failed (HTTP \${status}).\`);
            if (failedInARow >= 3) {
                return console.error(\`[Variety] Stopped after 3 failed batches. Sent \${sent}/\${picked.length}.\`);
            }
        }
        if (i + BATCH_SIZE < picked.length) await sleep(BATCH_DELAY);
    }

    console.log(\`[Variety] Done! Sent \${sent}/\${picked.length} games. Badge progress updates in ~24h.\`);
})();`;
}

export function buildHypesquadScript({ houseId = 3, token = "" } = {}) {
    const house = HYPESQUAD_HOUSES.find((h) => h.id === Number(houseId)) || HYPESQUAD_HOUSES[2];

    return `(async () => {
    const HOUSE_ID = ${house.id};
    const HOUSE_NAME = ${JSON.stringify(house.name)};

${sharedPreamble(token)}

    console.log(\`[HypeSquad] Switching house to \${HOUSE_NAME} (#\${HOUSE_ID})...\`);
    let locale = "en-US";
    try {
        const meRes = await fetch(\`\${API}/users/@me\`, { headers: baseHeaders("en-US") });
        if (meRes.status === 401 || meRes.status === 403) {
            return console.error(\`[HypeSquad] Invalid or dead token (HTTP \${meRes.status}).\`);
        }
        if (meRes.ok) {
            const me = await meRes.json();
            if (me?.locale) locale = me.locale;
        }
    } catch {}

    const res = await fetch(\`\${API}/hypesquad/online\`, {
        method: "POST",
        headers: baseHeaders(locale),
        body: JSON.stringify({ house_id: HOUSE_ID }),
    });

    if (res.status === 401 || res.status === 403) {
        return console.error(\`[HypeSquad] Invalid or dead token (HTTP \${res.status}).\`);
    }
    if (res.status !== 204 && res.status !== 200) {
        const body = await res.json().catch(() => ({}));
        return console.error(\`[HypeSquad] Failed (HTTP \${res.status}): \${body?.message || "Unknown error"}\`);
    }

    console.log(\`[HypeSquad] Done! Your account is now in House of \${HOUSE_NAME}.\`);
})();`;
}

export function buildQuestScript({
    autoEnroll = true,
    questId = "",
    token = "",
} = {}) {
    const cleanQuestId = String(questId || "").replace(/\D/g, "");
    const enroll = Boolean(autoEnroll);

    return `(async () => {
    const AUTO_ENROLL = ${enroll};
    const ONLY_QUEST_ID = ${JSON.stringify(cleanQuestId)};
    const HEARTBEAT_INTERVAL_MS = 20_000;
    const SUPPORTED_TASKS = [
        "WATCH_VIDEO",
        "WATCH_VIDEO_ON_MOBILE",
        "PLAY_ON_DESKTOP",
        "PLAY_ON_XBOX",
        "PLAY_ON_PLAYSTATION",
        "PLAY_ACTIVITY",
    ];

${sharedPreamble(token)}

    window.__STOP_QUEST_SCRIPT__ = false;
    console.log("[Quest] Tip: set window.__STOP_QUEST_SCRIPT__ = true in Console to stop early.");

    const androidSuperProps = () => toBase64({
        os: "Android",
        browser: "Discord Android",
        device: "b0q",
        system_locale: "en-US",
        has_client_mods: false,
        client_version: "316.11 - rn",
        release_channel: "googleRelease",
        device_vendor_id: crypto.randomUUID(),
        design_id: 2,
        browser_user_agent: "",
        browser_version: "",
        os_version: "28",
        client_build_number: 5169,
        client_event_source: null,
        client_launch_id: crypto.randomUUID(),
        launch_signature: crypto.randomUUID(),
        client_app_state: "active",
        client_heartbeat_session_id: crypto.randomUUID(),
    });

    const val = (obj, ...keys) => {
        if (!obj) return undefined;
        for (const k of keys) if (k in obj) return obj[k];
        return undefined;
    };
    const taskCfg = (q) => val(q.config ?? {}, "taskConfig", "task_config", "taskConfigV2", "task_config_v2");
    const userStatus = (q) => val(q, "userStatus", "user_status") || {};
    const expiresAt = (q) => val(q.config ?? {}, "expiresAt", "expires_at");
    const isEnrolled = (q) => Boolean(val(userStatus(q), "enrolledAt", "enrolled_at"));
    const isCompleted = (q) => Boolean(val(userStatus(q), "completedAt", "completed_at"));
    const enrolledAt = (q) => val(userStatus(q), "enrolledAt", "enrolled_at");
    const taskTypeOf = (q) => {
        const tasks = taskCfg(q)?.tasks;
        if (!tasks) return null;
        return SUPPORTED_TASKS.find((t) => tasks[t] != null) || (tasks.ACHIEVEMENT_IN_ACTIVITY ? "ACHIEVEMENT_IN_ACTIVITY" : null);
    };
    const questName = (q) => {
        const m = q.config?.messages ?? {};
        return val(m, "questName", "quest_name", "gameTitle", "game_title")?.trim?.() || q.config?.application?.name || \`Quest#\${q.id}\`;
    };
    const isMobileOnly = (q) => {
        const tasks = taskCfg(q)?.tasks;
        return Boolean(tasks?.WATCH_VIDEO_ON_MOBILE) && !tasks?.WATCH_VIDEO;
    };
    const isExpired = (q) => {
        const exp = expiresAt(q);
        return Boolean(exp && new Date(exp) <= new Date());
    };

    let locale = "en-US";
    try {
        const meRes = await fetch(\`\${API}/users/@me\`, { headers: baseHeaders("en-US") });
        if (meRes.status === 401 || meRes.status === 403) {
            return console.error(\`[Quest] Invalid or dead token (HTTP \${meRes.status}).\`);
        }
        if (meRes.ok) {
            const me = await meRes.json();
            if (me?.locale) locale = me.locale;
        }
    } catch {}

    async function apiGet(path) {
        const res = await fetch(\`\${API}\${path}\`, { headers: baseHeaders(locale) });
        const data = await res.json().catch(() => null);
        return { status: res.status, data };
    }

    async function apiPost(path, body, extraHeaders = {}) {
        const res = await fetch(\`\${API}\${path}\`, {
            method: "POST",
            headers: { ...baseHeaders(locale), ...extraHeaders },
            body: JSON.stringify(body ?? {}),
        });
        const data = await res.json().catch(() => null);
        return { status: res.status, data };
    }

    async function fetchQuests() {
        const res = await apiGet("/quests/@me");
        if (res.status === 401 || res.status === 403) throw new Error(\`Unauthorized (HTTP \${res.status})\`);
        if (res.status === 429) {
            await sleep(((res.data?.retry_after ?? 10) + 1) * 1000);
            return fetchQuests();
        }
        if (res.status !== 200) return [];
        return Array.isArray(res.data) ? res.data : (res.data?.quests ?? []);
    }

    async function getChannelId() {
        try {
            const dm = await apiGet("/users/@me/channels");
            if (dm.status === 200 && Array.isArray(dm.data) && dm.data.length) return dm.data[0].id;
            const guilds = await apiGet("/users/@me/guilds");
            if (guilds.status === 200 && Array.isArray(guilds.data)) {
                for (const g of guilds.data) {
                    const ch = await apiGet(\`/guilds/\${g.id}/channels\`);
                    const vc = ch.status === 200 && Array.isArray(ch.data) ? ch.data.find((c) => c.type === 2) : null;
                    if (vc) return vc.id;
                }
            }
        } catch {}
        return "1";
    }

    console.log("[Quest] Fetching quests...");
    let quests = await fetchQuests();
    if (ONLY_QUEST_ID) quests = quests.filter((q) => String(q.id) === ONLY_QUEST_ID);

    if (AUTO_ENROLL) {
        const toEnroll = quests.filter((q) => !isEnrolled(q) && !isCompleted(q) && !isExpired(q) && taskTypeOf(q));
        if (toEnroll.length) {
            console.log(\`[Quest] Enrolling \${toEnroll.length} quest(s)...\`);
            for (const q of toEnroll) {
                const mobile = isMobileOnly(q);
                const extra = mobile ? { "x-super-properties": androidSuperProps() } : {};
                for (let attempt = 0; attempt < 3; attempt++) {
                    const res = await apiPost(\`/quests/\${q.id}/enroll\`, {
                        location: mobile ? 12 : 11,
                        is_targeted: false,
                        metadata_sealed: null,
                        traffic_metadata_raw: q.traffic_metadata_raw ?? null,
                        traffic_metadata_sealed: q.traffic_metadata_sealed ?? null,
                    }, extra);
                    if (res.status === 401 || res.status === 403) throw new Error(\`Enroll unauthorized (\${res.status})\`);
                    if (res.status === 429) {
                        await sleep(((res.data?.retry_after ?? 5) + 1) * 1000);
                        continue;
                    }
                    if (![200, 201, 204].includes(res.status)) {
                        console.warn(\`[Quest] Could not enroll "\${questName(q)}" (HTTP \${res.status}).\`);
                    }
                    break;
                }
            }
            await sleep(1000);
            quests = await fetchQuests();
            if (ONLY_QUEST_ID) quests = quests.filter((q) => String(q.id) === ONLY_QUEST_ID);
        }
    }

    const active = quests.filter((q) => isEnrolled(q) && !isCompleted(q) && !isExpired(q));
    if (!active.length) {
        return console.log("[Quest] No active enrolled quests to complete.");
    }
    console.log(\`[Quest] Found \${active.length} active quest(s).\`);

    for (const q of active) {
        if (window.__STOP_QUEST_SCRIPT__) break;
        const type = taskTypeOf(q);
        const name = questName(q);
        if (!type) {
            console.log(\`[Quest] Skipping "\${name}" (unsupported task type).\`);
            continue;
        }
        if (type === "ACHIEVEMENT_IN_ACTIVITY") {
            console.warn(\`[Quest] Skipping "\${name}" (ACHIEVEMENT_IN_ACTIVITY requires server-side runner; blocked by browser CORS).\`);
            continue;
        }

        const needed = taskCfg(q)?.tasks?.[type]?.target ?? 0;
        let done = userStatus(q).progress?.[type]?.value ?? 0;
        console.log(\`[Quest] Starting "\${name}" (\${type}) — \${Math.round(done)}/\${needed}s\`);

        if (type === "WATCH_VIDEO" || type === "WATCH_VIDEO_ON_MOBILE") {
            const enrolledSec = (enrolledAt(q) ? new Date(enrolledAt(q)).getTime() : Date.now()) / 1000;
            while (done < needed && !window.__STOP_QUEST_SCRIPT__) {
                if (isExpired(q)) { console.warn(\`[Quest] "\${name}" expired.\`); break; }
                const maxAllowed = Date.now() / 1000 - enrolledSec + 10;
                if (maxAllowed - done >= 7) {
                    const res = await apiPost(\`/quests/\${q.id}/video-progress\`, {
                        timestamp: Math.min(needed, done + 7 + Math.random()),
                    });
                    if (res.status === 401 || res.status === 403) return console.error("[Quest] Token rejected.");
                    if (res.status === 429) {
                        await sleep(((res.data?.retry_after ?? 5) + 1) * 1000);
                        continue;
                    }
                    if (res.status === 200) {
                        if (res.data?.completed_at) { done = needed; break; }
                        done = Math.min(needed, done + 7);
                        console.log(\`[Quest] "\${name}": \${Math.round(done)}/\${needed}s\`);
                    }
                }
                if (done + 7 >= needed) break;
                await sleep(1000);
            }
            if (!window.__STOP_QUEST_SCRIPT__) {
                await apiPost(\`/quests/\${q.id}/video-progress\`, { timestamp: needed });
            }
        } else {
            const appId = q.config?.application?.id ?? null;
            const streamKey = type === "PLAY_ACTIVITY" ? \`call:\${await getChannelId()}:1\` : null;
            const payload = (terminal) => streamKey ? { stream_key: streamKey, terminal } : { application_id: appId, terminal };

            while (done < needed && !window.__STOP_QUEST_SCRIPT__) {
                if (isExpired(q)) { console.warn(\`[Quest] "\${name}" expired.\`); break; }
                const res = await apiPost(\`/quests/\${q.id}/heartbeat\`, payload(false));
                if (res.status === 401 || res.status === 403) return console.error("[Quest] Token rejected.");
                if (res.status === 429) {
                    await sleep(((res.data?.retry_after ?? 10) + 1) * 1000);
                    continue;
                }
                if (res.status === 200) {
                    done = res.data?.progress?.[type]?.value ?? done;
                    console.log(\`[Quest] "\${name}": \${Math.round(done)}/\${needed}s\`);
                    if (res.data?.completed_at || done >= needed) break;
                } else {
                    console.warn(\`[Quest] "\${name}" heartbeat HTTP \${res.status}\`);
                }
                await sleep(HEARTBEAT_INTERVAL_MS);
            }
            if (!window.__STOP_QUEST_SCRIPT__) {
                await apiPost(\`/quests/\${q.id}/heartbeat\`, payload(true));
            }
        }
        console.log(\`[Quest] Finished "\${name}".\`);
    }

    console.log(window.__STOP_QUEST_SCRIPT__ ? "[Quest] Stopped by user." : "[Quest] All done!");
})();`;
}

export function buildTokenScript() {
    return `(() => {
    let token = null;

    try {
        window.webpackChunkdiscord_app?.push([[Symbol()], {}, (o) => {
            const cache = o?.c;
            if (!cache || typeof cache !== "object") return;

            for (const mod of Object.values(cache)) {
                try {
                    const exportsObj = mod?.exports;
                    if (!exportsObj || exportsObj === window || typeof exportsObj !== "object") continue;

                    if (typeof exportsObj.getToken === "function") {
                        token = exportsObj.getToken();
                        if (token) break;
                    }

                    for (const key of Object.keys(exportsObj)) {
                        const val = exportsObj[key];
                        if (
                            val &&
                            typeof val === "object" &&
                            typeof val.getToken === "function" &&
                            val[Symbol.toStringTag] !== "IntlMessagesProxy"
                        ) {
                            token = val.getToken();
                            if (token) break;
                        }
                    }
                    if (token) break;
                } catch {}
            }
        }]);
        window.webpackChunkdiscord_app?.pop();
    } catch (err) {
        console.warn("Webpack lookup error:", err);
    }

    // Fallback via localStorage if needed
    if (!token) {
        try {
            const raw = localStorage.getItem("token");
            if (raw) token = raw.replace(/^"+|"+$/g, "").replace(/^'+|'+$/g, "");
        } catch {}
    }

    const userAgent = navigator.userAgent;

    console.log("Token:", token);
    console.log("User Agent:", userAgent);
})();`;
}
