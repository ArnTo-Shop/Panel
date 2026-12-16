import { useCallback, useEffect, useMemo, useState } from "react";
import api from "../api/client";
import { useAuth, usePageAccess } from "../context/AuthContext";
import ConfirmModal from "../components/ConfirmModal";
import { DataTable, EmptyState, Field, Icon, Modal, Notice, PageHeader, SearchInput, StatusBadge } from "../components/ui";
import { fmtNum } from "../utils/format";

// ─────────────────────────────────────────────────────────────────────────────
//  Server Check — the people who linked their Discord account so staff and
//  supporters can see which servers they own (/check server on ArnTo-assistant;
//  ArnTo-Check is only the OAuth app people link to).
//  Server: services/serverCheckService.js. Staff page "serverCheck": view =
//  the list and Check, edit = Unlink. The OAuth settings and the bot project
//  are the owner's alone.
// ─────────────────────────────────────────────────────────────────────────────

const errMsg = (err, fallback) => err?.response?.data?.error || err?.message || fallback;
const fmtDate = (ts) => (ts ? new Date(ts).toLocaleString("en-GB", { dateStyle: "short", timeStyle: "short" }) : "—");
const dim = (text = "—") => <span style={{ color: "var(--text-dim)" }}>{text}</span>;

const avatarUrl = (l) => (l.avatar ? `https://cdn.discordapp.com/avatars/${l.userId}/${l.avatar}.png?size=64` : null);
const iconUrl = (g) => (g.icon ? `https://cdn.discordapp.com/icons/${g.id}/${g.icon}.png?size=64` : null);

function Picture({ src, label, size = 28 }) {
    const style = { width: size, height: size, borderRadius: "50%", flexShrink: 0 };
    if (src) return <img src={src} alt="" style={style} loading="lazy" />;
    return (
        <span style={{ ...style, display: "grid", placeItems: "center", background: "var(--bg-hover)", fontSize: 11, color: "var(--text-muted)" }}>
            {String(label || "?").slice(0, 2).toUpperCase()}
        </span>
    );
}

function SettingsCard({ data, onSaved }) {
    const s = data.settings;
    const [f, setF] = useState({ clientId: s.clientId || "", clientSecret: "", redirectUri: s.redirectUri || "" });
    const [saving, setSaving] = useState(false);
    const [msg, setMsg] = useState(null);
    const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));

    const run = async (fn, ok) => {
        setSaving(true);
        setMsg(null);
        try {
            await fn();
            setF((x) => ({ ...x, clientSecret: "" }));
            setMsg({ tone: "success", text: ok });
            await onSaved();
        } catch (err) {
            setMsg({ tone: "danger", text: errMsg(err, "Could not save") });
        } finally {
            setSaving(false);
        }
    };

    return (
        <form
            className="card"
            style={{ display: "flex", flexDirection: "column", gap: 14 }}
            onSubmit={(e) => {
                e.preventDefault();
                run(() => api.put("/server-check/settings", f), "Saved");
            }}
        >
            <div>
                <div style={{ fontSize: 14, fontWeight: 500 }}>Settings</div>
                <div style={{ fontSize: 12, color: "var(--text-dim)", marginTop: 4 }}>
                    The ArnTo-Check application in the Discord Developer Portal — only the OAuth app people link to, no bot needed. Its OAuth2 redirect must be the arnto-link callback URL, exactly as entered here. Owner only.
                </div>
            </div>
            <div className="grid-1-mobile" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                <Field label="Client ID">
                    <input className="input mono" value={f.clientId} onChange={set("clientId")} maxLength={25} placeholder="123456789012345678" />
                </Field>
                <Field label="Client secret" hint={s.hasSecret ? "Stored — leave empty to keep it" : "Not set"}>
                    <input className="input mono" type="password" autoComplete="new-password" value={f.clientSecret} onChange={set("clientSecret")} maxLength={200} placeholder={s.hasSecret ? "••••••••" : ""} />
                </Field>
                <Field label="Redirect URL" hint="The arnto-link callback, e.g. https://arnto-link.vercel.app/callback">
                    <input className="input mono" value={f.redirectUri} onChange={set("redirectUri")} maxLength={300} placeholder="https://…/callback" />
                </Field>
                <Field label="Bot project" hint="The project whose API key may run /check. The first one that calls takes it.">
                    <div style={{ display: "flex", alignItems: "center", gap: 10, minHeight: 36 }}>
                        <span style={{ fontSize: 13 }}>{s.owner ? data.ownerName || s.owner : dim("None yet")}</span>
                        {s.owner && (
                            <button
                                type="button"
                                className="btn-ghost btn-sm"
                                disabled={saving}
                                onClick={() => run(() => api.post("/server-check/settings/release"), "Released — the next project that calls takes it")}
                            >
                                Release
                            </button>
                        )}
                    </div>
                </Field>
            </div>
            {msg && <Notice tone={msg.tone}>{msg.text}</Notice>}
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button type="submit" className="btn-primary" disabled={saving}>
                    {saving ? "Saving…" : "Save"}
                </button>
            </div>
        </form>
    );
}

function ServersModal({ link, onClose }) {
    const guilds = link.guilds || [];
    return (
        <Modal title={`Servers owned by ${link.userTag || link.userId}`} onClose={onClose} width={680}>
            <div style={{ fontSize: 12, color: "var(--text-dim)", marginBottom: 12 }}>As of {fmtDate(link.checkedAt)}. Member counts are Discord's estimate.</div>
            {!guilds.length ? (
                <p style={{ fontSize: 13, color: "var(--text-muted)" }}>They do not own any server.</p>
            ) : (
                <DataTable flush columns={["Server", "Server ID", "Members", "Created"]}>
                    {guilds.map((g) => (
                        <tr key={g.id}>
                            <td>
                                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                                    <Picture src={iconUrl(g)} label={g.name} />
                                    <span style={{ fontWeight: 500 }}>{g.name}</span>
                                </div>
                            </td>
                            <td className="mono" style={{ fontSize: 12 }}>{g.id}</td>
                            <td>{g.members == null ? dim() : fmtNum(g.members)}</td>
                            <td style={{ fontSize: 12 }}>{g.createdAt ? new Date(g.createdAt).toLocaleDateString("en-GB") : dim()}</td>
                        </tr>
                    ))}
                </DataTable>
            )}
        </Modal>
    );
}

export default function ServerCheckPage() {
    const { isOwner } = useAuth();
    const { canEdit } = usePageAccess("serverCheck");
    const [data, setData] = useState(null);
    const [error, setError] = useState("");
    const [query, setQuery] = useState("");
    const [busy, setBusy] = useState(null); // userId being checked
    const [open, setOpen] = useState(null); // link whose servers are shown
    const [confirm, setConfirm] = useState(null);

    const load = useCallback(async () => {
        try {
            const { data: d } = await api.get("/server-check");
            setData(d);
            setError("");
        } catch (err) {
            setError(errMsg(err, "Could not load Server Check"));
        }
    }, []);

    useEffect(() => {
        load();
    }, [load]);

    const links = useMemo(() => {
        const all = data?.links || [];
        const q = query.trim().toLowerCase();
        if (!q) return all;
        return all.filter((l) => l.userId.includes(q) || (l.userTag || "").toLowerCase().includes(q));
    }, [data, query]);

    const check = async (l) => {
        setBusy(l.userId);
        try {
            const { data: fresh } = await api.post(`/server-check/${l.userId}/check`);
            await load();
            setOpen(fresh);
        } catch (err) {
            alert(errMsg(err, "Could not check"));
            await load();
        } finally {
            setBusy(null);
        }
    };

    const askUnlink = (l) =>
        setConfirm({
            title: `Unlink ${l.userTag || l.userId}?`,
            message: "The panel forgets their account and Discord revokes the app's access. To be checked again they have to open a new link.",
            run: () => api.delete(`/server-check/${l.userId}`),
        });

    const configured = data?.settings?.configured;

    return (
        <div className="fade-in page" style={{ maxWidth: 1100, display: "flex", flexDirection: "column", gap: 18 }}>
            <PageHeader
                title="Server Check"
                description="People who linked their Discord account so staff and supporters can see which servers they own (/check server on ArnTo-assistant). Each link is removed automatically 7 days after it was made."
                actions={
                    <button className="btn-ghost" onClick={load}>
                        <Icon name="refresh" /> Refresh
                    </button>
                }
            />

            {error && <Notice tone="danger">{error}</Notice>}
            {data && !configured && (
                <Notice tone="warning">
                    {isOwner ? "Not set up yet — enter the Client ID, Client secret and Redirect URL below." : "Not set up yet — the owner has to finish the settings first."}
                </Notice>
            )}

            {data && isOwner && <SettingsCard data={data} onSaved={load} />}

            {!data ? (
                <p style={{ color: "var(--text-muted)", fontSize: 13 }}>Loading…</p>
            ) : !data.links.length ? (
                <EmptyState icon="shieldCheck" title="Nobody linked yet" description="When /check server finds someone who has not linked, the bot posts a link for them. They show up here once they use it." />
            ) : (
                <>
                    <SearchInput value={query} onChange={setQuery} placeholder="Search by name or Discord ID…" style={{ maxWidth: 360 }} />
                    <div className="card" style={{ padding: 0 }}>
                        <DataTable flush columns={["Person", "Status", "Owned servers", "Linked", "Unlinks on", "Last check", ""]}>
                            {links.map((l) => (
                                <tr key={l.userId} style={{ opacity: l.status === "linked" ? 1 : 0.65 }}>
                                    <td style={{ minWidth: 200 }}>
                                        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                                            <Picture src={avatarUrl(l)} label={l.userTag} />
                                            <div style={{ minWidth: 0 }}>
                                                <div style={{ fontWeight: 500 }}>{l.userTag || dim()}</div>
                                                <div className="mono" style={{ fontSize: 11, color: "var(--text-dim)" }}>{l.userId}</div>
                                            </div>
                                        </div>
                                    </td>
                                    <td>
                                        {l.status === "linked" ? (
                                            <StatusBadge tone="success">Linked</StatusBadge>
                                        ) : (
                                            <StatusBadge tone="warning" title={`Since ${fmtDate(l.revokedAt)}`}>Access removed</StatusBadge>
                                        )}
                                    </td>
                                    <td>
                                        {l.guilds ? (
                                            <button type="button" className="btn-ghost btn-sm" onClick={() => setOpen(l)}>
                                                {fmtNum(l.guilds.length)} <Icon name="eye" size={13} />
                                            </button>
                                        ) : (
                                            dim(l.status === "linked" ? "Not checked yet" : "—")
                                        )}
                                    </td>
                                    <td style={{ fontSize: 12 }}>{fmtDate(l.linkedAt)}</td>
                                    <td style={{ fontSize: 12 }} title="Links end by themselves 7 days after linking">
                                        {fmtDate(l.expiresAt)}
                                    </td>
                                    <td style={{ fontSize: 12 }}>{fmtDate(l.checkedAt)}</td>
                                    <td className="actions">
                                        {l.status === "linked" && (
                                            <button type="button" className="btn-ghost btn-icon btn-sm" title="Check now" style={{ border: "none" }} disabled={busy === l.userId} onClick={() => check(l)}>
                                                <Icon name="refresh" size={14} />
                                            </button>
                                        )}
                                        {canEdit && (
                                            <button type="button" className="btn-ghost btn-icon btn-sm is-danger" title="Unlink" style={{ border: "none" }} onClick={() => askUnlink(l)}>
                                                <Icon name="trash" size={14} />
                                            </button>
                                        )}
                                    </td>
                                </tr>
                            ))}
                        </DataTable>
                        {!links.length && <p style={{ padding: 16, margin: 0, fontSize: 13, color: "var(--text-muted)" }}>No match.</p>}
                    </div>
                </>
            )}

            {open && <ServersModal link={open} onClose={() => setOpen(null)} />}

            {confirm && (
                <ConfirmModal
                    title={confirm.title}
                    message={confirm.message}
                    confirmText="Unlink"
                    onConfirm={async () => {
                        const c = confirm;
                        setConfirm(null);
                        try {
                            await c.run();
                        } catch (err) {
                            alert(errMsg(err, "Could not unlink"));
                        }
                        await load();
                    }}
                    onCancel={() => setConfirm(null)}
                />
            )}
        </div>
    );
}
