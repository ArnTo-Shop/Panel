// Discord ID lookup: paste an ID, a mention or a link. When it was made shows
// at once (it is in the ID); GET /api/tools/discord-id/:id then says what it is
// on Discord — user, bot, server, channel — through the panel's bot, and what
// this panel knows about it (buyer, projects, reseller, supporter).
// The cards are shared with Tools → Webhook lookup (WebhookLookup.jsx).
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import api from "../../api/client";
import { Icon, Notice, StatusBadge } from "../../components/ui";
import { fmtNum } from "../../utils/format";
import CopyButton from "./CopyButton";

const MUTED = { margin: 0, fontSize: 12.5, color: "var(--text-muted)" };
const CAPTION = { fontSize: 12, fontWeight: 500, color: "var(--text-muted)", margin: "0 0 4px 0" };
const DISCORD_EPOCH = 1420070400000n;
const NEW_ACCOUNT_DAYS = 30;

/** Every Discord ID in what was pasted: a bare ID, <@id>, <#id>, a profile or message link. */
const idsIn = (text) => [...new Set(String(text || "").match(/\d{17,20}/g) || [])];

const createdAt = (id) => Number((BigInt(id) >> 22n) + DISCORD_EPOCH);

export const vnTime = (ms) =>
    new Date(ms).toLocaleString("en-GB", { timeZone: "Asia/Ho_Chi_Minh", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });

/** "3 years, 2 months" / "12 days" / "5 hours". */
export const age = (ms) => {
    const diff = Date.now() - ms;
    const days = Math.floor(diff / 86_400_000);
    if (days < 1) {
        const h = Math.max(0, Math.floor(diff / 3_600_000));
        return `${h} hour${h === 1 ? "" : "s"}`;
    }
    const years = Math.floor(days / 365.25);
    const months = Math.floor((days - years * 365.25) / 30.44);
    if (!years && !months) return `${days} day${days === 1 ? "" : "s"}`;
    return [years && `${years} year${years === 1 ? "" : "s"}`, months && `${months} month${months === 1 ? "" : "s"}`].filter(Boolean).join(", ");
};

export function Card({ title, children, right }) {
    return (
        <div className="card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600, flex: 1 }}>{title}</h2>
                {right}
            </div>
            {children}
        </div>
    );
}

function Created({ id }) {
    const at = createdAt(id);
    const days = (Date.now() - at) / 86_400_000;
    const n = BigInt(id);
    return (
        <Card title="Created">
            <div style={{ display: "flex", gap: 24, flexWrap: "wrap", alignItems: "baseline" }}>
                <span style={{ fontSize: 18, fontWeight: 600 }}>{vnTime(at)} <span style={{ fontSize: 12.5, fontWeight: 400, color: "var(--text-muted)" }}>(VN time)</span></span>
                <span style={MUTED}>{age(at)} ago · {new Date(at).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC")}</span>
            </div>
            {days < NEW_ACCOUNT_DAYS && (
                <Notice tone="warning">Made {age(at)} ago — a brand-new account or server deserves a second look.</Notice>
            )}
            <p style={{ ...MUTED, fontSize: 11.5 }}>
                Worker {Number((n >> 17n) & 31n)} · process {Number((n >> 12n) & 31n)} · increment {Number(n & 4095n)}
            </p>
        </Card>
    );
}

// A picture Discord's CDN no longer serves (a removed banner or decoration) shows nothing, not a broken icon.
export const hideBroken = (e) => {
    e.currentTarget.style.display = "none";
};

export function UserCard({ u, title }) {
    return (
        <Card
            title={title || (u.bot ? "Bot" : "User")}
            right={
                <a href={`https://discord.com/users/${u.id}`} target="_blank" rel="noreferrer" className="btn-ghost btn-sm" style={{ textDecoration: "none" }}>
                    <Icon name="externalLink" size={12} /> Open on Discord
                </a>
            }
        >
            {/* The whole banner at its own ratio (Discord crops them to 5:2 at upload). A fixed-height
                box with background-size: cover cut most of it off on a wide card. */}
            {u.bannerUrl ? (
                <img src={u.bannerUrl} alt="" onError={hideBroken}
                    style={{ display: "block", width: "100%", maxWidth: 680, height: "auto", borderRadius: 8, background: u.accentColor || "var(--bg-surface)" }} />
            ) : u.accentColor ? (
                <div style={{ width: "100%", maxWidth: 680, height: 60, borderRadius: 8, background: u.accentColor }} />
            ) : null}
            <div style={{ display: "flex", alignItems: "center", gap: 16, flexWrap: "wrap" }}>
                <div style={{ position: "relative", width: 80, height: 80, flexShrink: 0 }}>
                    <img src={u.avatarUrl} alt="" width={80} height={80} style={{ width: 80, height: 80, borderRadius: "50%", objectFit: "cover", background: "var(--bg-surface)" }} />
                    {u.decorationUrl && (
                        // As Discord draws it: 1.2× the avatar, centred on it. maxWidth: none — Tailwind's
                        // base gives every img max-width: 100%, which squeezed it to the 80px box and
                        // left it off-centre.
                        <img src={u.decorationUrl} alt="" width={96} height={96} onError={hideBroken}
                            style={{ position: "absolute", width: 96, height: 96, maxWidth: "none", left: -8, top: -8, pointerEvents: "none" }} />
                    )}
                </div>
                <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <span style={{ fontSize: 17, fontWeight: 600 }}>{u.globalName || u.username}</span>
                        {u.serverTag && (
                            <span className="chip" style={{ cursor: "default", display: "inline-flex", alignItems: "center", gap: 4, padding: "1px 8px" }}>
                                {u.serverTag.badgeUrl && <img src={u.serverTag.badgeUrl} alt="" width={14} height={14} />}
                                {u.serverTag.tag}
                            </span>
                        )}
                        {u.bot && <StatusBadge tone="info">Bot</StatusBadge>}
                        {u.system && <StatusBadge tone="info">System</StatusBadge>}
                    </div>
                    <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginTop: 4, fontSize: 13, color: "var(--text-muted)" }}>
                        <span>@{u.username}{u.discriminator ? `#${u.discriminator}` : ""}</span>
                        <span className="mono">{u.id}</span>
                        <CopyButton text={`<@${u.id}>`} label="Copy mention" />
                    </div>
                </div>
            </div>
            {u.spammer && <Notice tone="danger">Discord has flagged this account as a likely spammer.</Notice>}
            <div>
                <p style={CAPTION}>Badges</p>
                {u.badges.length ? (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        {u.badges.map((b) => (
                            <span key={b} className="chip" style={{ cursor: "default" }}>{b}</span>
                        ))}
                    </div>
                ) : (
                    <p style={MUTED}>None that a bot can see.</p>
                )}
                <p style={{ ...MUTED, fontSize: 11.5, marginTop: 6 }}>Nitro, boost and quest badges are not visible to bots.</p>
            </div>
            {u.accentColor && (
                <p style={MUTED}>
                    Profile colour <span className="mono">{u.accentColor}</span>{" "}
                    <span style={{ display: "inline-block", width: 12, height: 12, borderRadius: 3, background: u.accentColor, verticalAlign: "middle" }} />
                </p>
            )}
        </Card>
    );
}

export function AppCard({ app }) {
    return (
        <Card
            title="Application"
            right={
                <Link to={`/tools/bot-invite?id=${app.id}`} className="btn-ghost btn-sm" style={{ textDecoration: "none" }}>
                    <Icon name="plug" size={12} /> Invite link
                </Link>
            }
        >
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <span style={{ fontWeight: 600 }}>{app.name}</span>
                {app.verified && <StatusBadge tone="info">Verified</StatusBadge>}
                {app.public === true && <StatusBadge tone="success">Public bot</StatusBadge>}
                {app.public === false && <StatusBadge tone="warning">Private bot</StatusBadge>}
            </div>
            {app.description && <p style={{ ...MUTED, whiteSpace: "pre-wrap" }}>{app.description.slice(0, 400)}</p>}
        </Card>
    );
}

const SERVER_VIA = {
    member: "The panel's bot is in this server.",
    preview: "From the server's public preview (it is discoverable).",
    widget: "From the server's widget.",
};

// Everything else about a server (invites, widget, owner…) is in Tools → Server lookup.
const moreAbout = (id) => (
    <Link to={`/tools/server?id=${id}`} className="btn-ghost btn-sm" style={{ textDecoration: "none" }}>
        <Icon name="search" size={12} /> Server lookup
    </Link>
);

export function ServerCard({ s }) {
    if (s.hidden) {
        return (
            <Card title="Server" right={moreAbout(s.id)}>
                <p style={MUTED}>A server has this ID, but it shows nothing: its widget is off and it is not discoverable.</p>
            </Card>
        );
    }
    return (
        <Card title="Server" right={moreAbout(s.id)}>
            <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
                {s.iconUrl ? (
                    <img src={s.iconUrl} alt="" width={56} height={56} style={{ width: 56, height: 56, borderRadius: 14 }} />
                ) : (
                    <span style={{ width: 56, height: 56, borderRadius: 14, background: "var(--bg-surface)", border: "1px solid var(--border)" }} />
                )}
                <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 16, fontWeight: 600 }}>{s.name}</div>
                    <div style={{ ...MUTED, marginTop: 2 }}>
                        {[s.members !== null && s.members !== undefined && `${fmtNum(s.members)} members`, s.online !== null && s.online !== undefined && `${fmtNum(s.online)} online`].filter(Boolean).join(" · ") || "—"}
                    </div>
                </div>
            </div>
            {s.description && <p style={MUTED}>{s.description}</p>}
            {s.invite && (
                <a href={s.invite} target="_blank" rel="noreferrer" style={{ fontSize: 13 }}>
                    {s.invite}
                </a>
            )}
            {s.features?.length > 0 && (
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {s.features.slice(0, 10).map((f) => (
                        <span key={f} className="chip mono" style={{ cursor: "default", fontSize: 11 }}>{f}</span>
                    ))}
                </div>
            )}
            <p style={{ ...MUTED, fontSize: 11.5 }}>{SERVER_VIA[s.via]}</p>
        </Card>
    );
}

export function ChannelCard({ c, title = "Channel" }) {
    return (
        <Card title={title}>
            {c.hidden ? (
                <p style={MUTED}>A channel has this ID, but the panel's bot cannot see it.</p>
            ) : (
                <>
                    <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                        <span style={{ fontWeight: 600 }}>#{c.name || "—"}</span>
                        <span className="chip" style={{ cursor: "default" }}>{c.type}</span>
                        {c.nsfw && <StatusBadge tone="warning">Age-restricted</StatusBadge>}
                    </div>
                    {c.topic && <p style={MUTED}>{c.topic}</p>}
                    {c.guildId && (
                        <p style={MUTED}>
                            In {c.guildName || "server"} <span className="mono">{c.guildId}</span>
                        </p>
                    )}
                </>
            )}
        </Card>
    );
}

function PanelCard({ p }) {
    const nothing = !p.buyer && !p.projects.length && !p.reseller && !p.supporter;
    return (
        <Card title="On this panel">
            {nothing ? (
                <p style={MUTED}>Not a buyer, project, reseller or supporter here.</p>
            ) : (
                <>
                    {(p.reseller || p.supporter) && (
                        <div style={{ display: "flex", gap: 8 }}>
                            {p.reseller && <StatusBadge tone="info">Reseller</StatusBadge>}
                            {p.supporter && <StatusBadge tone="info">Supporter</StatusBadge>}
                        </div>
                    )}
                    {p.buyer && (
                        <div>
                            <p style={CAPTION}>Buyer</p>
                            <p style={{ margin: 0, fontSize: 13 }}>
                                {fmtNum(p.buyer.orders)} order{p.buyer.orders === 1 ? "" : "s"} — {fmtNum(p.buyer.completed)} completed, {fmtNum(p.buyer.pending)} pending, {fmtNum(p.buyer.cancelled)} cancelled
                                {p.buyer.rank ? ` · rank #${fmtNum(p.buyer.rank)}` : ""}
                                {p.buyer.lastOrderAt ? ` · last order ${vnTime(p.buyer.lastOrderAt).split(",")[0]}` : ""}
                                {" · "}
                                <Link to="/buyers">Buyers page</Link>
                            </p>
                        </div>
                    )}
                    {p.projects.length > 0 && (
                        <div>
                            <p style={CAPTION}>Projects</p>
                            <div style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13 }}>
                                {p.projects.map((x) => (
                                    <span key={x.id}>
                                        <Link to={`/bots/${x.id}`}>{x.name}</Link>{" "}
                                        <span style={{ color: "var(--text-muted)" }}>— {x.as === "owner" ? "they own it" : "this is its bot"}</span>
                                    </span>
                                ))}
                            </div>
                        </div>
                    )}
                </>
            )}
        </Card>
    );
}

export default function DiscordIdLookup() {
    const [text, setText] = useState("");
    const [picked, setPicked] = useState(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [result, setResult] = useState(null);
    // No "recent lookups": tools keep nothing (user, 2026-12-06).

    const found = useMemo(() => idsIn(text), [text]);
    const id = picked && found.includes(picked) ? picked : found[0] || null;

    const look = async (which = id) => {
        if (!which || busy) return;
        setBusy(true);
        setError("");
        setResult(null);
        try {
            const { data } = await api.get(`/tools/discord-id/${which}`);
            setResult(data);
        } catch (err) {
            setError(err.response?.data?.error || "The lookup failed");
        } finally {
            setBusy(false);
        }
    };

    const r = result && result.id === id ? result : null;
    const nothingOnDiscord = r && r.discord.online && !r.user && !r.app && !r.server && !r.channel;

    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <div className="card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <label className="label" htmlFor="discord-id" style={{ margin: 0 }}>ID, mention or link</label>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <input
                        id="discord-id"
                        className="input mono"
                        value={text}
                        onChange={(e) => {
                            setText(e.target.value);
                            setPicked(null);
                        }}
                        onKeyDown={(e) => e.key === "Enter" && look()}
                        placeholder="123456789012345678 · <@123…> · discord.com/users/… · a message link"
                        spellCheck={false}
                        style={{ flex: "1 1 320px", minWidth: 0 }}
                    />
                    <button type="button" className="btn-primary" onClick={() => look()} disabled={!id || busy}>
                        <Icon name="search" size={14} /> {busy ? "Looking…" : "Look up"}
                    </button>
                </div>
                {found.length > 1 && (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                        <span style={MUTED}>This has {found.length} IDs:</span>
                        {found.map((x) => (
                            <button key={x} type="button" className={`chip mono${x === id ? " active" : ""}`} onClick={() => {
                                setPicked(x);
                                look(x);
                            }}>{x}</button>
                        ))}
                    </div>
                )}
                {text.trim() && !found.length && <p style={{ margin: 0, fontSize: 12.5, color: "var(--danger)" }}>No Discord ID in this — an ID is a number of 17–20 digits.</p>}
            </div>

            {id && <Created id={id} />}
            {error && <Notice tone="danger">{error}</Notice>}

            {r && (
                <>
                    {!r.discord.online && <Notice tone="warning">The panel's bot is offline: only the time and what this panel knows are shown.</Notice>}
                    {nothingOnDiscord && (
                        <Notice tone="warning">Discord has no user, server or channel with this ID that the panel's bot can see — it may be a message, role or emoji, or something deleted.</Notice>
                    )}
                    {r.user && <UserCard u={r.user} />}
                    {r.app && <AppCard app={r.app} />}
                    {r.server && <ServerCard s={r.server} />}
                    {r.channel && <ChannelCard c={r.channel} />}
                    {/* null for staff: what the panel knows is the owner's */}
                    {r.panel && <PanelCard p={r.panel} />}
                    {r.discord.errors.length > 0 && <p style={{ ...MUTED, fontSize: 11.5 }}>Discord did not answer for: {r.discord.errors.join("; ")}</p>}
                </>
            )}
        </div>
    );
}
