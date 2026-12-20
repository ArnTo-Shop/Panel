// Discord DevTools scripts: pick Game Variety, HypeSquad or Quest completer,
// tune its options and copy (or download) a self-contained snippet ready to
// paste into Discord's DevTools Console. ?s=<script id> opens one directly.
import { useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Icon, Notice } from "../../components/ui";
import CopyButton from "./CopyButton";
import {
    DEVTOOLS_SCRIPTS,
    HYPESQUAD_HOUSES,
    VARIETY_TIERS,
    buildHypesquadScript,
    buildQuestScript,
    buildTokenScript,
    buildVarietyScript,
    scriptById,
} from "./devtoolsScripts";

const MUTED = { margin: 0, fontSize: 12.5, color: "var(--text-muted)" };

function downloadText(filename, content) {
    const blob = new Blob([content], { type: "text/javascript;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
}

export default function DiscordDevtools() {
    const [params, setParams] = useSearchParams();
    const active = scriptById(params.get("s")) || DEVTOOLS_SCRIPTS[0];

    const [token, setToken] = useState("");
    const [showToken, setShowToken] = useState(false);

    // Game Variety options
    const [targetGames, setTargetGames] = useState(100);
    const [overshoot, setOvershoot] = useState(true);
    const [skipExisting, setSkipExisting] = useState(true);

    // HypeSquad options
    const [houseId, setHouseId] = useState(3);

    // Quest options
    const [autoEnroll, setAutoEnroll] = useState(true);
    const [questId, setQuestId] = useState("");

    const pick = (id) => setParams(id === DEVTOOLS_SCRIPTS[0].id ? {} : { s: id }, { replace: true });

    const code = useMemo(() => {
        if (active.id === "variety") {
            return buildVarietyScript({ targetGames, overshoot, skipExisting, token });
        }
        if (active.id === "hypesquad") {
            return buildHypesquadScript({ houseId, token });
        }
        if (active.id === "token") {
            return buildTokenScript();
        }
        return buildQuestScript({ autoEnroll, questId, token });
    }, [active.id, targetGames, overshoot, skipExisting, houseId, autoEnroll, questId, token]);

    const lines = useMemo(() => code.split("\n").length, [code]);

    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <div className="card" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {DEVTOOLS_SCRIPTS.map((s) => (
                        <button
                            key={s.id}
                            type="button"
                            className={`chip${s.id === active.id ? " active" : ""}`}
                            onClick={() => pick(s.id)}
                            title={s.description}
                        >
                            {s.name}
                        </button>
                    ))}
                </div>
                <p style={MUTED}>{active.description}</p>

                {active.id === "variety" && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                        <div>
                            <span className="label" style={{ marginBottom: 6 }}>Milestone preset</span>
                            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                                {VARIETY_TIERS.map((t) => (
                                    <button
                                        key={t.key}
                                        type="button"
                                        className={`chip${Number(targetGames) === t.threshold ? " active" : ""}`}
                                        onClick={() => setTargetGames(t.threshold)}
                                    >
                                        {t.name} ({t.threshold})
                                    </button>
                                ))}
                            </div>
                        </div>

                        <div style={{ display: "flex", gap: 18, flexWrap: "wrap", alignItems: "center", fontSize: 13 }}>
                            <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                                <span style={{ color: "var(--text-muted)" }}>Target games</span>
                                <input
                                    className="input"
                                    type="number"
                                    min={1}
                                    max={5000}
                                    value={targetGames}
                                    onChange={(e) => setTargetGames(Math.max(1, Math.min(5000, Number(e.target.value) || 1)))}
                                    style={{ width: 96, padding: "4px 8px" }}
                                />
                            </label>
                            <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
                                <input
                                    type="checkbox"
                                    checked={overshoot}
                                    onChange={(e) => setOvershoot(e.target.checked)}
                                />
                                Send 10% extra (1.1x overshoot for ~94% credit rate)
                            </label>
                            <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
                                <input
                                    type="checkbox"
                                    checked={skipExisting}
                                    onChange={(e) => setSkipExisting(e.target.checked)}
                                />
                                Skip already-counted and played games
                            </label>
                        </div>

                        <Notice tone="info">
                            Discord usually takes ~24 hours to rebuild Game Variety badge progress after /api/v9/science accepts the sessions.
                        </Notice>
                    </div>
                )}

                {active.id === "hypesquad" && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                        <div>
                            <span className="label" style={{ marginBottom: 6 }}>House</span>
                            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                                {HYPESQUAD_HOUSES.map((h) => (
                                    <button
                                        key={h.id}
                                        type="button"
                                        className={`chip${Number(houseId) === h.id ? " active" : ""}`}
                                        onClick={() => setHouseId(h.id)}
                                    >
                                        {h.name} (#{h.id})
                                    </button>
                                ))}
                            </div>
                        </div>
                        <Notice tone="info">
                            Switches your HypeSquad house immediately via POST /api/v9/hypesquad/online.
                        </Notice>
                    </div>
                )}

                {active.id === "quest" && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                        <div style={{ display: "flex", gap: 18, flexWrap: "wrap", alignItems: "center", fontSize: 13 }}>
                            <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
                                <input
                                    type="checkbox"
                                    checked={autoEnroll}
                                    onChange={(e) => setAutoEnroll(e.target.checked)}
                                />
                                Auto-enroll unaccepted quests
                            </label>
                            <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                                <span style={{ color: "var(--text-muted)" }}>Only Quest ID</span>
                                <input
                                    className="input mono"
                                    value={questId}
                                    onChange={(e) => setQuestId(e.target.value.replace(/\D/g, ""))}
                                    placeholder="Leave blank for all active quests"
                                    spellCheck={false}
                                    style={{ width: 240, padding: "4px 8px" }}
                                />
                            </label>
                        </div>
                        <Notice tone="warning">
                            Supports WATCH_VIDEO, WATCH_VIDEO_ON_MOBILE, PLAY_ON_DESKTOP/XBOX/PLAYSTATION and PLAY_ACTIVITY. ACHIEVEMENT_IN_ACTIVITY is skipped in DevTools because discordsays.com blocks browser CORS — run those from the panel's Quests page.
                        </Notice>
                    </div>
                )}

                {active.id === "token" && (
                    <Notice tone="info">
                        Extracts your Discord token (via webpack cache or localStorage) and navigator.userAgent, then prints both in Console.
                    </Notice>
                )}

                {active.id !== "token" && (
                    <div style={{ borderTop: "1px solid var(--border)", paddingTop: 12, display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end" }}>
                        <label style={{ display: "flex", flexDirection: "column", gap: 4, flex: "1 1 320px", minWidth: 0 }}>
                            <span className="label" style={{ margin: 0 }}>Token override (optional)</span>
                            <input
                                className="input mono"
                                type={showToken ? "text" : "password"}
                                value={token}
                                onChange={(e) => setToken(e.target.value)}
                                placeholder="Leave blank to auto-detect from the open Discord client"
                                spellCheck={false}
                                autoComplete="off"
                            />
                        </label>
                        <button
                            type="button"
                            className="btn-ghost btn-sm"
                            onClick={() => setShowToken((v) => !v)}
                            title={showToken ? "Hide token" : "Show token"}
                        >
                            <Icon name={showToken ? "eyeOff" : "eye"} size={13} />
                            <span>{showToken ? "Hide" : "Show"}</span>
                        </button>
                        {token && (
                            <button type="button" className="btn-ghost btn-sm" onClick={() => setToken("")}>
                                <Icon name="x" size={13} />
                                <span>Clear</span>
                            </button>
                        )}
                    </div>
                )}
            </div>

            <div className="card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span className="label" style={{ margin: 0, flex: 1 }}>
                        Generated Console script · {lines} lines
                    </span>
                    <CopyButton text={code} label="Copy script" className="btn-primary btn-sm" />
                    <button
                        type="button"
                        className="btn-ghost btn-sm"
                        onClick={() => downloadText(active.filename, code)}
                    >
                        <Icon name="download" size={13} />
                        <span>Download .js</span>
                    </button>
                </div>

                <textarea
                    className="input mono"
                    readOnly
                    value={code}
                    onFocus={(e) => e.target.select()}
                    spellCheck={false}
                    style={{
                        width: "100%",
                        minHeight: 340,
                        resize: "vertical",
                        fontSize: 12.5,
                        lineHeight: 1.5,
                        background: "var(--bg-surface)",
                    }}
                />

                <div style={{ fontSize: 12.5, color: "var(--text-muted)", lineHeight: 1.6 }}>
                    <strong style={{ color: "var(--text)" }}>How to run:</strong> Open Discord (Web or Desktop) → press{" "}
                    <code className="mono">Ctrl + Shift + I</code> → switch to the <strong>Console</strong> tab (type{" "}
                    <code className="mono">allow pasting</code> + Enter if prompted) → paste the script and press{" "}
                    <strong>Enter</strong>.
                </div>
            </div>
        </div>
    );
}
