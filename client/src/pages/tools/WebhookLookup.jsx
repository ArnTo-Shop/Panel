// Webhook lookup: paste a Discord webhook URL (or just its ID). POST
// /api/tools/webhook/lookup asks Discord whether the URL still works and what it
// posts as; through the panel's bot, where it posts and who made it; and says
// where this panel uses it. The URL is a secret — it goes in the request body,
// stays hidden on screen until shown, and is kept nowhere (Tools keep no data).
import { useState } from "react";
import { Link } from "react-router-dom";
import api from "../../api/client";
import { Icon, Notice, StatusBadge } from "../../components/ui";
import CopyButton from "./CopyButton";
import { AppCard, Card, ChannelCard, ServerCard, UserCard, age, hideBroken, vnTime } from "./DiscordIdLookup";

const MUTED = { margin: 0, fontSize: 12.5, color: "var(--text-muted)" };
const CAPTION = { fontSize: 12, fontWeight: 500, color: "var(--text-muted)", margin: "0 0 4px 0" };

// What Discord said, from the URL (works / bad-token / deleted) or, from an ID alone, the bot (found / hidden / deleted / unknown).
const STATES = {
    works: { tone: "success", notice: "warning", label: "Works", note: "Anyone holding this URL can post as this webhook, edit or delete its messages, and delete the webhook — keep it private." },
    "bad-token": { tone: "warning", notice: "warning", label: "Wrong token", note: "A webhook has this ID, but the token in the URL is wrong: the URL cannot post." },
    deleted: { tone: "danger", notice: "danger", label: "Deleted", note: "Discord has no webhook with this ID — it was deleted (or never existed), so the URL no longer works." },
    found: { tone: "info", label: "Exists", note: "Read by the panel's bot from the ID alone. Paste the whole URL to check that it works." },
    hidden: { tone: "info", label: "Exists", note: "A webhook has this ID, but the panel's bot may not read it (it needs Manage Webhooks in that server). Paste the whole URL to see more." },
    unknown: { tone: "warning", notice: "warning", label: "Unknown", note: "The panel's bot is offline, so an ID alone cannot be looked up — paste the whole URL." },
};

function Fact({ label, children }) {
    return (
        <div style={{ minWidth: 0 }}>
            <p style={CAPTION}>{label}</p>
            <div style={{ fontSize: 13, overflowWrap: "anywhere" }}>{children}</div>
        </div>
    );
}

const Id = ({ id }) => (
    <span style={{ display: "inline-flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
        <span className="mono" style={{ color: "var(--text-muted)" }}>{id}</span>
        <CopyButton text={id} label="Copy ID" />
    </span>
);

function WebhookCard({ r }) {
    const s = STATES[r.state] || STATES.unknown;
    const w = r.webhook;
    return (
        <Card title="Webhook" right={<StatusBadge tone={s.tone}>{s.label}</StatusBadge>}>
            <div style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap" }}>
                {w?.avatarUrl ? (
                    <img src={w.avatarUrl} alt="" width={64} height={64} onError={hideBroken}
                        style={{ width: 64, height: 64, borderRadius: "50%", objectFit: "cover", background: "var(--bg-surface)", flexShrink: 0 }} />
                ) : (
                    <span style={{ width: 64, height: 64, borderRadius: "50%", background: "var(--bg-surface)", border: "1px solid var(--border)", flexShrink: 0 }} />
                )}
                <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                        <span style={{ fontSize: 17, fontWeight: 600 }}>{w?.name || "—"}</span>
                        {w?.type && <span className="chip" style={{ cursor: "default" }}>{w.type}</span>}
                    </div>
                    <div style={{ marginTop: 4, fontSize: 13 }}>
                        <Id id={r.id} />
                    </div>
                </div>
            </div>

            {s.notice ? <Notice tone={s.notice}>{s.note}</Notice> : <p style={MUTED}>{s.note}</p>}

            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 14 }}>
                <Fact label="Created">
                    {vnTime(r.createdAt)} <span style={{ color: "var(--text-muted)" }}>(VN time) · {age(r.createdAt)} ago</span>
                </Fact>
                {w?.channelId && (
                    <Fact label="Posts in">
                        {r.channel?.name ? <b>#{r.channel.name}</b> : <span style={{ color: "var(--text-muted)" }}>A channel the panel's bot cannot see</span>}
                        <div><Id id={w.channelId} /></div>
                    </Fact>
                )}
                {r.threadId && (
                    <Fact label="Thread (from the URL)">
                        {r.thread?.name ? <b>#{r.thread.name}</b> : <span style={{ color: "var(--text-muted)" }}>Not visible to the panel's bot</span>}
                        <div><Id id={r.threadId} /></div>
                    </Fact>
                )}
                {w?.guildId && (
                    <Fact label="Server">
                        {r.server?.name ? <b>{r.server.name}</b> : <span style={{ color: "var(--text-muted)" }}>Not visible to the panel's bot</span>}
                        <div><Id id={w.guildId} /></div>
                    </Fact>
                )}
                {(r.creator || w?.applicationId) && (
                    <Fact label="Made by">
                        {r.creator ? (
                            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                                <img src={r.creator.avatarUrl} alt="" width={20} height={20} style={{ width: 20, height: 20, borderRadius: "50%" }} />
                                <b>{r.creator.globalName || r.creator.username}</b>
                                <span style={{ color: "var(--text-muted)" }}>@{r.creator.username}</span>
                            </span>
                        ) : (
                            <span>{r.app?.name ? <b>{r.app.name}</b> : "An application"} <span style={{ color: "var(--text-muted)" }}>(a bot or app made it)</span></span>
                        )}
                        {w?.applicationId && !r.creator && <div><Id id={w.applicationId} /></div>}
                    </Fact>
                )}
            </div>

            {w?.follows && (
                <div>
                    <p style={CAPTION}>Follows</p>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, flexWrap: "wrap" }}>
                        {w.follows.guildIconUrl && <img src={w.follows.guildIconUrl} alt="" width={20} height={20} onError={hideBroken} style={{ width: 20, height: 20, borderRadius: 6 }} />}
                        <span>
                            <b>#{w.follows.channelName || w.follows.channelId}</b> in {w.follows.guildName || "another server"}
                        </span>
                        <span style={{ color: "var(--text-muted)" }}>— what that announcement channel publishes is posted here.</span>
                    </div>
                </div>
            )}

            {r.state === "bad-token" && r.botRead && <p style={{ ...MUTED, fontSize: 11.5 }}>The details above come from the panel's bot, which can read this webhook.</p>}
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
                <p style={MUTED}>Not used here — the panel's .env, the Webhooks page and the customer projects' channels were checked.</p>
            )}
        </Card>
    );
}

export default function WebhookLookup() {
    const [text, setText] = useState("");
    const [show, setShow] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [result, setResult] = useState(null);

    const look = async () => {
        if (!text.trim() || busy) return;
        setBusy(true);
        setError("");
        setResult(null);
        try {
            const { data } = await api.post("/tools/webhook/lookup", { url: text });
            setResult(data);
        } catch (err) {
            setError(err.response?.data?.error || "The lookup failed");
        } finally {
            setBusy(false);
        }
    };

    const r = result;
    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            {/* No <form>: a lone password field in a submitted form makes browsers offer to save it. */}
            <div className="card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <label className="label" htmlFor="webhook-url" style={{ margin: 0 }}>Webhook URL or ID</label>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <input
                        id="webhook-url"
                        className="input mono"
                        type={show ? "text" : "password"}
                        value={text}
                        onChange={(e) => {
                            setText(e.target.value);
                            setResult(null);
                            setError("");
                        }}
                        onKeyDown={(e) => e.key === "Enter" && look()}
                        placeholder="https://discord.com/api/webhooks/… (a WEBHOOK_URL=… line from a .env works too)"
                        autoComplete="off"
                        spellCheck={false}
                        data-1p-ignore
                        data-lpignore="true"
                        style={{ flex: "1 1 320px", minWidth: 0 }}
                    />
                    <button type="button" className="btn-ghost" onClick={() => setShow((v) => !v)} title={show ? "Hide" : "Show"}>
                        <Icon name={show ? "eyeOff" : "eye"} size={14} />
                    </button>
                    <button type="button" className="btn-primary" onClick={look} disabled={busy || !text.trim()}>
                        <Icon name="search" size={14} /> {busy ? "Looking…" : "Look up"}
                    </button>
                </div>
                <p style={{ margin: 0, fontSize: 11.5, color: "var(--text-dim)" }}>
                    The panel asks Discord with this URL and forgets it: it is not saved or logged. A webhook ID alone works too, through the panel's bot (no &quot;does it work&quot; answer then).
                </p>
            </div>

            {error && <Notice tone="danger">{error}</Notice>}

            {r && (
                <>
                    {!r.discord.online && <Notice tone="warning">The panel's bot is offline: the channel, server and maker cannot be looked up.</Notice>}
                    <WebhookCard r={r} />
                    {r.server && !r.server.hidden && <ServerCard s={r.server} />}
                    {r.channel && !r.channel.hidden && <ChannelCard c={r.channel} />}
                    {r.thread && !r.thread.hidden && <ChannelCard c={r.thread} title="Thread" />}
                    {r.creator && <UserCard u={r.creator} title="Made by" />}
                    {r.app && <AppCard app={r.app} />}
                    {/* null for staff: where the panel uses it is the owner's */}
                    {r.panel && <PanelUse list={r.panel} />}
                    {r.discord.errors.length > 0 && <p style={{ ...MUTED, fontSize: 11.5 }}>Discord did not answer for: {r.discord.errors.join("; ")}</p>}
                </>
            )}
        </div>
    );
}
