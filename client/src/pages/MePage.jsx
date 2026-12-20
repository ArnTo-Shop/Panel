import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import api from "../api/client";
import { STAFF_PAGES } from "../context/access";
import { DataTable, EmptyState, Notice, PageHeader, StatCard, StatusBadge } from "../components/ui";
import { fmtNum, money } from "../utils/format";

// ─────────────────────────────────────────────────────────────────────────────
//  User information — the signed-in person's own page, and where everyone lands
//  after signing in (user, 2026-12-20). Open to all; it shows only what is about
//  the person looking (server/routes/me.js): who they are, their role and what
//  it lets them do, their sessions and recent actions — and for someone on the
//  Supporters page their own salary: balance, history, the account they are
//  paid to (read-only; changes go through the shop as before).
// ─────────────────────────────────────────────────────────────────────────────

const errMsg = (err, fallback) => err?.response?.data?.error || err?.message || fallback;
const fmtDate = (ts) => (ts ? new Date(ts).toLocaleString("en-GB", { dateStyle: "short", timeStyle: "short" }) : "—");
const mask = (acct) => (acct && acct.length > 4 ? `•••${acct.slice(-4)}` : acct || "—");
const ROLE_TONE = { owner: "accent", admin: "info", staff: "success", supporter: "neutral" };
const PATH = Object.fromEntries(STAFF_PAGES.map((p) => [p.key, p.path]));
const OPEN_PATH = { me: "/me", tools: "/tools" };

const KIND = {
    joined: { text: "Joined", tone: "success" },
    left: { text: "Left", tone: "neutral" },
    salary: { text: "Salary", tone: "success" },
    add: { text: "Added", tone: "success" },
    deduct: { text: "Deducted", tone: "danger" },
    payout: { text: "Paid out", tone: "accent" },
    import: { text: "Imported", tone: "neutral" },
};

const END = {
    replaced: "Signed in elsewhere",
    logout: "Signed out",
    kicked: "Signed out by the owner",
    removed: "Access removed",
    role_lost: "Staff role lost",
    left_guild: "Left the server",
    discord_revoked: "Discord access revoked",
    expired: "Expired",
};

function Card({ title, hint, children, flush = false }) {
    return (
        <div className="card" style={{ padding: flush ? 0 : 18, display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ padding: flush ? "16px 18px 0" : 0 }}>
                <h2 style={{ fontSize: 14, fontWeight: 600, margin: 0 }}>{title}</h2>
                {hint && <p style={{ fontSize: 12, color: "var(--text-dim)", margin: "4px 0 0" }}>{hint}</p>}
            </div>
            {children}
        </div>
    );
}

function Profile({ me }) {
    const avatar = me.avatar && me.userId ? `https://cdn.discordapp.com/avatars/${me.userId}/${me.avatar}.png?size=128` : null;
    const rows = [
        me.userId && ["Discord ID", <span className="mono">{me.userId}</span>],
        ["Role", <StatusBadge tone={ROLE_TONE[me.role]}>{me.roleLabel}</StatusBadge>],
        me.role === "owner" && ["Signed in with", me.cli ? `CLI key${me.cli.name ? ` "${me.cli.name}"` : ""}` : "The panel account, on an approved device"],
        me.addedAt && ["Access since", fmtDate(me.addedAt)],
        me.role === "supporter" && ["Access", "Active on the Supporters page"],
        me.lastLoginAt && ["Last sign-in", fmtDate(me.lastLoginAt)],
    ].filter(Boolean);
    return (
        <div className="card" style={{ padding: 18, display: "flex", gap: 18, alignItems: "center", flexWrap: "wrap" }}>
            <span style={{ width: 64, height: 64, borderRadius: "50%", background: "var(--bg-active)", display: "inline-flex", alignItems: "center", justifyContent: "center", overflow: "hidden", flexShrink: 0, fontSize: 24, fontWeight: 600 }}>
                {avatar ? <img src={avatar} alt="" style={{ width: "100%", height: "100%" }} /> : (me.username || "?")[0].toUpperCase()}
            </span>
            <div style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0, flex: 1 }}>
                <div style={{ fontSize: 18, fontWeight: 600 }}>{me.username}</div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "6px 18px", fontSize: 13 }}>
                    {rows.map(([label, value]) => (
                        <div key={label}>
                            <span style={{ color: "var(--text-dim)", fontSize: 12 }}>{label}</span>
                            <div>{value}</div>
                        </div>
                    ))}
                </div>
            </div>
        </div>
    );
}

function Pages({ me }) {
    const sections = useMemo(() => {
        const out = [];
        for (const p of me.pages) {
            let s = out.find((x) => x.label === p.section);
            if (!s) out.push((s = { label: p.section, pages: [] }));
            s.pages.push(p);
        }
        return out;
    }, [me.pages]);
    const extras = (page) => me.grants.filter((g) => g.page === page);

    return (
        <Card
            title="What you can use"
            hint={me.everything ? "As the owner you have every page of the panel." : "Your role's pages — View: you can look; Edit: you can also change things."}
        >
            {sections.length === 0 && <p style={{ fontSize: 13, color: "var(--text-muted)", margin: 0 }}>Your role has no pages of its own yet.</p>}
            {!me.everything &&
                sections.map((s) => (
                    <div key={s.label}>
                        <p style={{ fontSize: 11, fontWeight: 500, color: "var(--text-dim)", margin: "0 0 6px" }}>{s.label}</p>
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                            {s.pages.map((p) => (
                                <Link key={p.key} to={PATH[p.key] || "/"} className="chip" style={{ textDecoration: "none" }} title={extras(p.key).map((g) => g.label).join(", ") || undefined}>
                                    {p.label}
                                    <span style={{ marginLeft: 6, color: p.level === "edit" ? "var(--accent-hover)" : "var(--text-dim)", fontSize: 11 }}>
                                        {p.level === "edit" ? "Edit" : "View"}
                                    </span>
                                    {extras(p.key).length > 0 && <span style={{ marginLeft: 4, color: "var(--text-dim)", fontSize: 11 }}>+{extras(p.key).length}</span>}
                                </Link>
                            ))}
                        </div>
                    </div>
                ))}
            {!me.everything && me.grants.length > 0 && (
                <p style={{ fontSize: 12, color: "var(--text-muted)", margin: 0 }}>Also: {me.grants.map((g) => g.label).join(" · ")}</p>
            )}
            <div>
                <p style={{ fontSize: 11, fontWeight: 500, color: "var(--text-dim)", margin: "0 0 6px" }}>Open to everyone</p>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                    {me.openPages.map((p) => (
                        <Link key={p.key} to={OPEN_PATH[p.key] || "/"} className="chip" style={{ textDecoration: "none" }}>
                            {p.label}
                        </Link>
                    ))}
                </div>
            </div>
        </Card>
    );
}

function Sessions({ me }) {
    return (
        <Card title="Sign-ins" hint="One session at a time — signing in somewhere else ends this one" flush>
            {me.sessions.length === 0 ? (
                <EmptyState compact icon="history" title="No sign-ins yet" />
            ) : (
                <DataTable flush minWidth={620} columns={["Signed in", "Device", "Address", "Last seen", "Status"]}>
                    {me.sessions.map((s) => (
                        <tr key={s.id}>
                            <td className="nowrap muted">{fmtDate(s.createdAt)}</td>
                            <td style={{ fontSize: 12, maxWidth: 260 }}>
                                <span title={s.ua || ""} style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.ua || "—"}</span>
                            </td>
                            <td className="mono" style={{ fontSize: 12 }}>{s.ip || "—"}</td>
                            <td className="nowrap muted">{fmtDate(s.lastSeenAt)}</td>
                            <td className="nowrap">
                                {s.id === me.sessionId ? (
                                    <StatusBadge tone="success">This session</StatusBadge>
                                ) : s.active ? (
                                    <StatusBadge tone="info">Active</StatusBadge>
                                ) : (
                                    <span style={{ fontSize: 12, color: "var(--text-dim)" }}>{END[s.endReason] || "Ended"}</span>
                                )}
                            </td>
                        </tr>
                    ))}
                </DataTable>
            )}
        </Card>
    );
}

function Activity({ me }) {
    return (
        <Card title="Your recent actions" hint="Sign-ins and every change you made on the panel, newest first" flush>
            {me.activity.length === 0 ? (
                <EmptyState compact icon="history" title="Nothing yet" />
            ) : (
                <DataTable flush minWidth={520} columns={["When", "What", { label: "Result", align: "right" }]}>
                    {me.activity.map((r) => (
                        <tr key={r.id}>
                            <td className="nowrap muted">{fmtDate(r.at)}</td>
                            <td className="mono" style={{ fontSize: 12 }}>{r.action}</td>
                            <td className="num">{r.status == null ? "" : <StatusBadge tone={r.status < 400 ? "success" : "danger"}>{r.status}</StatusBadge>}</td>
                        </tr>
                    ))}
                </DataTable>
            )}
        </Card>
    );
}

function Salary({ me }) {
    const s = me.supporter;
    const sellerName = (id) => (id ? me.sellers.find((x) => x.id === id)?.name || id : "Other");
    return (
        <>
            <div className="stat-grid" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))" }}>
                <StatCard label="Balance (not paid yet)" value={money(s.balance)} tone={s.balance > 0 ? "warning" : undefined} />
                <StatCard label="Earned in total" value={money(s.earned)} />
                <StatCard label="Paid to you" value={money(s.paid)} />
                <StatCard label="Orders done" value={fmtNum(s.orders)} />
            </div>
            <Card title="Your salary" hint={s.active ? "Read-only — your balance changes with /done and the shop's payouts" : "You are no longer an active supporter; your history stays"}>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "6px 18px", fontSize: 13 }}>
                    <div>
                        <span style={{ color: "var(--text-dim)", fontSize: 12 }}>Paid to</span>
                        <div>
                            {s.bank?.code || "—"} <span className="mono" title={s.accountNumber}>{mask(s.accountNumber)}</span>
                        </div>
                        {s.accountName && <div className="cell-sub">{s.accountName}</div>}
                    </div>
                    <div>
                        <span style={{ color: "var(--text-dim)", fontSize: 12 }}>Owed by</span>
                        <div>{s.owed?.length ? s.owed.map((o) => `${sellerName(o.sellerId)} ${money(o.amount)}`).join(" · ") : "—"}</div>
                    </div>
                    <div>
                        <span style={{ color: "var(--text-dim)", fontSize: 12 }}>Last payout</span>
                        <div>{fmtDate(s.lastPayoutAt)}</div>
                    </div>
                    <div>
                        <span style={{ color: "var(--text-dim)", fontSize: 12 }}>Supporter since</span>
                        <div>{fmtDate(s.joinedAt)}</div>
                    </div>
                </div>
            </Card>
            <Card title="Salary history" hint="Newest first" flush>
                {s.entries.length === 0 ? (
                    <EmptyState compact icon="history" title="Nothing yet" />
                ) : (
                    <DataTable flush minWidth={720} columns={["When", "What", { label: "Amount", align: "right" }, { label: "Balance", align: "right" }, "Owed by / order", "Note"]}>
                        {s.entries.map((e) => {
                            const k = KIND[e.kind] || { text: e.kind, tone: "neutral" };
                            return (
                                <tr key={e.id}>
                                    <td className="muted top">{fmtDate(e.createdAt)}</td>
                                    <td className="top"><StatusBadge tone={k.tone}>{k.text}</StatusBadge></td>
                                    <td className="mono num top" style={{ color: e.amount > 0 ? "var(--success)" : e.amount < 0 ? "var(--danger)" : "var(--text-dim)" }}>
                                        {e.amount ? `${e.amount > 0 ? "+" : "−"}${money(Math.abs(e.amount))}` : "—"}
                                    </td>
                                    <td className="mono num top">{money(e.balance)}</td>
                                    <td className="nowrap top" style={{ fontSize: 12 }}>
                                        {e.sellerId ? sellerName(e.sellerId) : <span style={{ color: "var(--text-dim)" }}>—</span>}
                                        {e.orderId && <div className="mono cell-sub">#{e.orderId}</div>}
                                    </td>
                                    <td className="top" style={{ fontSize: 12, maxWidth: 260, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{e.note || <span style={{ color: "var(--text-dim)" }}>—</span>}</td>
                                </tr>
                            );
                        })}
                    </DataTable>
                )}
            </Card>
        </>
    );
}

export default function MePage() {
    const [me, setMe] = useState(null);
    const [error, setError] = useState("");

    useEffect(() => {
        api.get("/me")
            .then(({ data }) => { setMe(data); setError(""); })
            .catch((err) => setError(errMsg(err, "Could not load your information")));
    }, []);

    return (
        <div className="fade-in page" style={{ maxWidth: 1100, display: "flex", flexDirection: "column", gap: 18 }}>
            <PageHeader title="User information" description="Who you are on the panel and what you can do here." />
            {error && <Notice tone="danger">{error}</Notice>}
            {!me ? (
                !error && <p style={{ color: "var(--text-muted)", fontSize: 13 }}>Loading…</p>
            ) : (
                <>
                    <Profile me={me} />
                    <Pages me={me} />
                    {me.supporter && <Salary me={me} />}
                    {me.role !== "owner" && <Sessions me={me} />}
                    {me.role !== "owner" && <Activity me={me} />}
                </>
            )}
        </div>
    );
}
