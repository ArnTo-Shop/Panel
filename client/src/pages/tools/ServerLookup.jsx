// Server lookup: paste a server ID, an invite link or a link to one of its
// channels. POST /api/tools/server/lookup gathers everything Discord will say:
// through the panel's bot (when it is in the server), the public preview
// (discoverable servers), the widget, and an invite (pasted, or the widget's
// own) — an invite opens even a private server. Then where this panel uses the
// server. Opened from Discord ID lookup with ?id=…; nothing is kept.
import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import api from "../../api/client";
import { Icon, Notice, StatusBadge } from "../../components/ui";
import { fmtNum } from "../../utils/format";
import CopyButton from "./CopyButton";
import { Card, UserCard, age, hideBroken, vnTime } from "./DiscordIdLookup";

const MUTED = { margin: 0, fontSize: 12.5, color: "var(--text-muted)" };
const CAPTION = { fontSize: 12, fontWeight: 500, color: "var(--text-muted)", margin: "0 0 4px 0" };

// The features worth a badge next to the name; the rest are listed as they come.
const BADGES = [
    ["VERIFIED", "Verified", "success"],
    ["PARTNERED", "Partnered", "success"],
    ["COMMUNITY", "Community", "info"],
    ["DISCOVERABLE", "Discoverable", "info"],
];

const VIA = [
    ["member", "The panel's bot is in it"],
    ["preview", "Public preview (discoverable)"],
    ["widget", "Widget"],
    ["invite", "Invite"],
];

function Fact({ label, children }) {
    return (
        <div style={{ minWidth: 0 }}>
            <p style={CAPTION}>{label}</p>
            <div style={{ fontSize: 13, overflowWrap: "anywhere" }}>{children}</div>
        </div>
    );
}

const num = (n) => (n === null || n === undefined ? "—" : fmtNum(n));

function ServerHeader({ r }) {
    const s = r.server;
    const badges = BADGES.filter(([f]) => s.features.includes(f));
    const seen = VIA.filter(([k]) => (k === "widget" ? r.via.widget === "open" : r.via[k]));
    return (
        <Card title="Server">
            {s.bannerUrl && (
                <img src={s.bannerUrl} alt="" onError={hideBroken}
                    style={{ display: "block", width: "100%", maxWidth: 680, height: "auto", borderRadius: 8, background: "var(--bg-surface)" }} />
            )}
            <div style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap" }}>
                {s.iconUrl ? (
                    <img src={s.iconUrl} alt="" width={72} height={72} onError={hideBroken} style={{ width: 72, height: 72, borderRadius: 18, objectFit: "cover", flexShrink: 0 }} />
                ) : (
                    <span style={{ width: 72, height: 72, borderRadius: 18, background: "var(--bg-surface)", border: "1px solid var(--border)", flexShrink: 0 }} />
                )}
                <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                        <span style={{ fontSize: 18, fontWeight: 600 }}>{s.name || "Name not public"}</span>
                        {badges.map(([f, label, tone]) => (
                            <StatusBadge key={f} tone={tone}>{label}</StatusBadge>
                        ))}
                    </div>
                    <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginTop: 4, fontSize: 13 }}>
                        <span className="mono" style={{ color: "var(--text-muted)" }}>{r.id}</span>
                        <CopyButton text={r.id} label="Copy ID" />
                        {s.vanity && (
                            <a href={`https://discord.gg/${s.vanity}`} target="_blank" rel="noreferrer" style={{ fontSize: 13 }}>
                                discord.gg/{s.vanity}
                            </a>
                        )}
                    </div>
                </div>
            </div>
            {s.description && <p style={{ ...MUTED, whiteSpace: "pre-wrap" }}>{s.description}</p>}

            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 14 }}>
                <Fact label="Created">
                    {vnTime(r.createdAt)} <span style={{ color: "var(--text-muted)" }}>(VN time) · {age(r.createdAt)} ago</span>
                </Fact>
                {s.members !== null && <Fact label="Members">{num(s.members)}</Fact>}
                {s.online !== null && <Fact label="Online now">{num(s.online)}</Fact>}
                {s.boosts !== null && (
                    <Fact label="Boosts">
                        {num(s.boosts)} <span style={{ color: "var(--text-muted)" }}>· level {s.tier ?? 0}</span>
                    </Fact>
                )}
                {s.verification && <Fact label="Verification">{s.verification}</Fact>}
                {s.contentFilter && <Fact label="Media filter">{s.contentFilter}</Fact>}
                {s.nsfw && <Fact label="Content rating">{s.nsfw}</Fact>}
                {s.mfa !== null && <Fact label="2FA for moderators">{s.mfa ? "Required" : "Not required"}</Fact>}
                {s.locale && <Fact label="Language">{s.locale}</Fact>}
                {s.roles !== null && <Fact label="Roles">{num(s.roles)}</Fact>}
                {s.channels !== null && <Fact label="Channels">{num(s.channels)}</Fact>}
                {s.emojis !== null && <Fact label="Emojis · stickers">{num(s.emojis)} · {num(s.stickers)}</Fact>}
                {s.botJoinedAt && <Fact label="The panel's bot joined">{vnTime(s.botJoinedAt)}</Fact>}
            </div>

            {s.emojiSample.length > 0 && (
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {s.emojiSample.map((e, i) => (
                        <img key={i} src={e.url} alt={e.name} title={`:${e.name}:`} width={28} height={28} loading="lazy" onError={hideBroken} style={{ width: 28, height: 28, objectFit: "contain" }} />
                    ))}
                </div>
            )}

            <p style={{ ...MUTED, fontSize: 11.5 }}>Seen through: {seen.length ? seen.map(([, label]) => label).join(" · ") : "nothing — only that the server exists"}.</p>
        </Card>
    );
}

function InviteCard({ i, from }) {
    return (
        <Card
            title={from === "widget" ? "Invite (from the widget)" : "Invite"}
            right={
                <a href={i.url} target="_blank" rel="noreferrer" className="btn-ghost btn-sm" style={{ textDecoration: "none" }}>
                    <Icon name="externalLink" size={12} /> Open
                </a>
            }
        >
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 14 }}>
                <Fact label="Code">
                    <span className="mono">{i.code}</span> {i.vanity && <StatusBadge tone="info">Vanity URL</StatusBadge>}
                </Fact>
                {i.channel && (
                    <Fact label="Lands in">
                        #{i.channel.name || i.channel.id} {i.channel.type && <span style={{ color: "var(--text-muted)" }}>· {i.channel.type}</span>}
                    </Fact>
                )}
                <Fact label="Expires">{i.expiresAt ? `${vnTime(i.expiresAt)} (VN time)` : "Never"}</Fact>
                {i.inviter && (
                    <Fact label="Made by">
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                            <img src={i.inviter.avatarUrl} alt="" width={20} height={20} onError={hideBroken} style={{ width: 20, height: 20, borderRadius: "50%" }} />
                            <b>{i.inviter.globalName || i.inviter.username}</b>
                            <span style={{ color: "var(--text-muted)" }}>@{i.inviter.username}</span>
                        </span>
                    </Fact>
                )}
            </div>
        </Card>
    );
}

function WidgetCard({ w }) {
    return (
        <Card title="Widget">
            <p style={{ margin: 0, fontSize: 13 }}>
                {num(w.online)} online now{w.invite ? " · the widget offers an invite" : ""}
            </p>
            {w.voiceChannels.length > 0 && (
                <div>
                    <p style={CAPTION}>Voice channels</p>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        {w.voiceChannels.map((c, i) => (
                            <span key={i} className="chip" style={{ cursor: "default" }}>{c}</span>
                        ))}
                    </div>
                </div>
            )}
        </Card>
    );
}

function PanelUse({ list }) {
    return (
        <Card title="On this panel">
            {list.length ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    {list.map((p, i) => (
                        <div key={i} style={{ fontSize: 13 }}>
                            {p.link ? <Link to={p.link}><b>{p.where}</b></Link> : <b>{p.where}</b>}
                            <span style={{ color: "var(--text-muted)" }}> — {p.detail}</span>
                        </div>
                    ))}
                </div>
            ) : (
                <p style={MUTED}>Not used here — the staff server, the Discord bus and the customer projects' channels were checked.</p>
            )}
        </Card>
    );
}

export default function ServerLookup() {
    const [params] = useSearchParams();
    const [text, setText] = useState(() => (params.get("id") || "").trim());
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [result, setResult] = useState(null);

    const look = async () => {
        if (!text.trim() || busy) return;
        setBusy(true);
        setError("");
        setResult(null);
        try {
            const { data } = await api.post("/tools/server/lookup", { q: text });
            setResult(data);
        } catch (err) {
            setError(err.response?.data?.error || "The lookup failed");
        } finally {
            setBusy(false);
        }
    };

    // Opened from Discord ID lookup with ?id=…: look it up straight away, once.
    const auto = useRef(false);
    useEffect(() => {
        if (auto.current || !text) return;
        auto.current = true;
        look();
    }, []); // eslint-disable-line react-hooks/exhaustive-deps

    const r = result;
    const membersOnly = r?.exists && !r.via.member && !r.via.preview && r.via.widget !== "open" && !r.via.invite;
    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <div className="card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <label className="label" htmlFor="server-q" style={{ margin: 0 }}>Server ID, invite link or channel link</label>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <input
                        id="server-q"
                        className="input mono"
                        value={text}
                        onChange={(e) => {
                            setText(e.target.value);
                            setResult(null);
                            setError("");
                        }}
                        onKeyDown={(e) => e.key === "Enter" && look()}
                        placeholder="123456789012345678 · discord.gg/abc · discord.com/channels/…"
                        spellCheck={false}
                        autoComplete="off"
                        style={{ flex: "1 1 320px", minWidth: 0 }}
                    />
                    <button type="button" className="btn-primary" onClick={look} disabled={busy || !text.trim()}>
                        <Icon name="search" size={14} /> {busy ? "Looking…" : "Look up"}
                    </button>
                </div>
                <p style={{ margin: 0, fontSize: 11.5, color: "var(--text-dim)" }}>
                    An ID shows what the server makes public. An invite link shows much more — even for a private server.
                </p>
            </div>

            {error && <Notice tone="danger">{error}</Notice>}

            {r && (
                <>
                    {!r.discord.online && <Notice tone="warning">The panel's bot is offline: only the widget and invites were read.</Notice>}
                    {r.exists === false && <Notice tone="danger">No server has this ID (Discord: Unknown Guild).</Notice>}
                    {r.exists === null && <Notice tone="warning">Discord did not say whether a server has this ID.</Notice>}
                    {membersOnly && (
                        <Notice tone="warning">
                            A server has this ID, but it shows nothing: the panel's bot is not in it, it is not discoverable and its widget is off. An invite link to it would show its name, members and boosts.
                        </Notice>
                    )}
                    {r.server && <ServerHeader r={r} />}
                    {r.owner && <UserCard u={r.owner} title="Owner" />}
                    {r.invite && <InviteCard i={r.invite} from={r.via.invite} />}
                    {r.widget && <WidgetCard w={r.widget} />}
                    {r.server?.features.length > 0 && (
                        <Card title="Features">
                            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                                {r.server.features.map((f) => (
                                    <span key={f} className="chip mono" style={{ cursor: "default", fontSize: 11 }}>{f}</span>
                                ))}
                            </div>
                        </Card>
                    )}
                    {/* r.panel is null for staff: where the panel uses it is the owner's */}
                    {r.panel && (r.exists !== false || r.panel.length > 0) && <PanelUse list={r.panel} />}
                    {r.discord.errors.length > 0 && <p style={{ ...MUTED, fontSize: 11.5 }}>Discord did not answer for: {r.discord.errors.join("; ")}</p>}
                </>
            )}
        </div>
    );
}
