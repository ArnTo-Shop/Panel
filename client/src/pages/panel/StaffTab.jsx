// ─────────────────────────────────────────────────────────────────────────────
//  Panel Settings → Access: who else may use the panel, and what each role may do.
//
//  Everyone but the owner signs in with their own Discord account — there is no
//  password to hand to someone else. A person has a ROLE (user's design,
//  2026-12-20), and the owner edits what each role may do in the table here:
//    Admin      added by hand, no Discord role needed
//    Staff      added by hand, needs the Staff role in the server (checked at
//               login and every 10 minutes; the panel never gives or takes it)
//    Supporter  every active supporter of the Supporters page, by themselves —
//               they must be in the server
//  Tools and User information are open to everyone signed in, so they are not
//  in the table. One session per person at a time; sign-ins (a new device
//  flagged) and every change they make also go to the panel log channel.
//  Everything is enforced by the server (server/services/accessRoles.js,
//  staffService.js, middleware/auth.js).
// ─────────────────────────────────────────────────────────────────────────────
import { useState, useEffect, useCallback, useMemo } from "react";
import api from "../../api/client";
import ConfirmModal from "../../components/ConfirmModal";
import { DataTable, EmptyState, Field, Icon, Modal, Notice, StatusBadge } from "../../components/ui";
import Section from "./Section";

const errMsg = (err, fallback) => err?.response?.data?.error || err?.message || fallback;
const fmtDate = (ts) => (ts ? new Date(ts).toLocaleString("en-GB", { dateStyle: "short", timeStyle: "short" }) : "—");
const SNOWFLAKE = /^\d{15,25}$/;
const LEVELS = [
    ["none", "None"],
    ["view", "View"],
    ["edit", "Edit"],
];
const RANK = { none: 0, view: 1, edit: 2 };
const ROLE_TONE = { admin: "info", staff: "success", supporter: "neutral" };

const avatarUrl = (s) => (s.avatar ? `https://cdn.discordapp.com/avatars/${s.userId}/${s.avatar}.png?size=64` : null);

function Avatar({ s, size = 28 }) {
    const url = avatarUrl(s);
    return (
        <span style={{ width: size, height: size, borderRadius: "50%", background: "var(--bg-active)", display: "inline-flex", alignItems: "center", justifyContent: "center", overflow: "hidden", flexShrink: 0, fontSize: 12, fontWeight: 600 }}>
            {url ? <img src={url} alt="" style={{ width: "100%", height: "100%" }} /> : (s.userTag || "?")[0].toUpperCase()}
        </span>
    );
}

function Person({ s }) {
    return (
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <Avatar s={s} />
            <div style={{ minWidth: 0 }}>
                <div>{s.userTag || <span className="muted">not signed in yet</span>}</div>
                <span className="cell-sub mono">{s.userId}{s.note ? ` · ${s.note}` : ""}</span>
            </div>
        </div>
    );
}

function Online({ s }) {
    return s.online ? (
        <>
            <StatusBadge tone="success">Signed in</StatusBadge>
            <span className="cell-sub">since {fmtDate(s.online.since)}{s.online.ip ? ` · ${s.online.ip}` : ""}</span>
        </>
    ) : (
        <>
            <StatusBadge tone="neutral">Signed out</StatusBadge>
            <span className="cell-sub">last login {fmtDate(s.lastLoginAt)}</span>
        </>
    );
}

// ── Discord login settings ───────────────────────────────────────────────────

function LoginSettings({ settings, onSaved }) {
    const [d, setD] = useState(() => ({ clientId: settings.clientId, clientSecret: "", redirectUri: settings.redirectUri, guildId: settings.guildId, roleId: settings.roleId }));
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [saved, setSaved] = useState(false);
    const set = (patch) => { setD((cur) => ({ ...cur, ...patch })); setSaved(false); };

    const save = async (e) => {
        e.preventDefault();
        setBusy(true); setError("");
        try {
            await api.put("/staff/settings", d);
            setD((cur) => ({ ...cur, clientSecret: "" }));
            setSaved(true);
            onSaved();
        } catch (err) {
            setError(errMsg(err, "Could not save"));
        } finally { setBusy(false); }
    };

    return (
        <Section
            icon="lock"
            title="Discord login"
            hint="How admins, staff and supporters sign in"
            actions={<StatusBadge tone={settings.configured ? "success" : "warning"}>{settings.configured ? "Ready" : "Not set up"}</StatusBadge>}
        >
            <form onSubmit={save} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                {!settings.configured && (
                    <Notice tone="warning">
                        In the Discord Developer Portal, open the application (the panel's own bot is fine) → OAuth2: copy its Client ID and
                        Client Secret here, and add the redirect URL below under Redirects — exactly the same text.
                    </Notice>
                )}
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: 14 }}>
                    <Field label="Client ID">
                        <input className="input mono" value={d.clientId} onChange={(e) => set({ clientId: e.target.value.trim() })} placeholder="1300000000000000000" />
                    </Field>
                    <Field label="Client Secret" hint={settings.hasSecret ? "Stored (encrypted). Leave empty to keep it." : "Never shown again once saved."}>
                        <input className="input mono" type="password" autoComplete="new-password" value={d.clientSecret} onChange={(e) => set({ clientSecret: e.target.value })} placeholder={settings.hasSecret ? "•••••••• (stored)" : ""} />
                    </Field>
                </div>
                <Field
                    label="Redirect URL"
                    hint="The launcher's address + /auth/discord/callback. Discord sends people there and the launcher forwards them to whichever panel is active — so moving the panel needs no change in Discord."
                >
                    <input className="input mono" value={d.redirectUri} onChange={(e) => set({ redirectUri: e.target.value.trim() })} placeholder="https://panel.thunderbolt.io.vn/auth/discord/callback" />
                </Field>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: 14 }}>
                    <Field label="Server ID" hint="The shop's server: supporters must be in it, staff must hold the Staff role there.">
                        <input className="input mono" value={d.guildId} onChange={(e) => set({ guildId: e.target.value.trim() })} />
                    </Field>
                    <Field label="Staff role ID" hint="Required for the Staff role to sign in, never given or taken by the panel.">
                        <input className="input mono" value={d.roleId} onChange={(e) => set({ roleId: e.target.value.trim() })} />
                    </Field>
                </div>
                {error && <Notice tone="danger">{error}</Notice>}
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <button type="submit" className="btn-primary" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
                    {saved && <span style={{ fontSize: 12, color: "var(--success)" }}>Saved</span>}
                </div>
            </form>
        </Section>
    );
}

// ── The role table ───────────────────────────────────────────────────────────

const sameTable = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Every page × every role: None / View / Edit, and under a page the parts held
 * back unless ticked (grants). A grant only counts with its page — at Edit for
 * one that changes things — so its box is off until the page allows it.
 */
function RoleTable({ roles, pages, grants, table, defaults, onSaved }) {
    const [draft, setDraft] = useState(table);
    const [busy, setBusy] = useState("");
    const [error, setError] = useState("");
    const [confirm, setConfirm] = useState(null);
    useEffect(() => setDraft(table), [table]);

    const sections = useMemo(() => {
        const out = [];
        for (const p of pages) {
            let s = out.find((x) => x.label === p.section);
            if (!s) out.push((s = { label: p.section, pages: [] }));
            s.pages.push(p);
        }
        return out;
    }, [pages]);

    const dirty = roles.filter((r) => !sameTable(draft[r.key], table[r.key]));
    const setLevel = (role, page, level) => setDraft((d) => ({ ...d, [role]: { ...d[role], perms: { ...d[role].perms, [page]: level } } }));
    const setGrant = (role, key, on) => setDraft((d) => ({ ...d, [role]: { ...d[role], grants: { ...d[role].grants, [key]: on } } }));

    const save = async () => {
        setBusy("save"); setError("");
        try {
            for (const r of dirty) await api.put(`/staff/roles/${r.key}`, draft[r.key]);
            onSaved();
        } catch (err) {
            setError(errMsg(err, "Could not save the roles"));
        } finally { setBusy(""); }
    };

    const reset = (role) =>
        setConfirm({
            title: `Reset ${role.label} to the default?`,
            message: "Every page and tick of this role goes back to the panel's design. Everyone with the role gets it on their next request.",
            confirmText: "Reset",
            onConfirm: async () => {
                setConfirm(null);
                setBusy(role.key); setError("");
                try {
                    await api.post(`/staff/roles/${role.key}/reset`);
                    onSaved();
                } catch (err) {
                    setError(errMsg(err, "Could not reset the role"));
                } finally { setBusy(""); }
            },
        });

    const cell = { textAlign: "center", padding: "6px 8px" };
    return (
        <Section
            icon="shieldCheck"
            title="Roles"
            hint="What each role may do — a change counts on everyone's next request"
            flush
            actions={
                <div style={{ display: "flex", gap: 8 }}>
                    {dirty.length > 0 && <button className="btn-ghost btn-sm" onClick={() => setDraft(table)} disabled={!!busy}>Discard</button>}
                    <button className="btn-primary btn-sm" onClick={save} disabled={!dirty.length || !!busy}>{busy === "save" ? "Saving…" : "Save"}</button>
                </div>
            }
        >
            {confirm && <ConfirmModal {...confirm} onCancel={() => setConfirm(null)} />}
            {error && <div style={{ padding: "12px 16px 0" }}><Notice tone="danger">{error}</Notice></div>}
            <DataTable
                flush
                minWidth={620}
                columns={[
                    "Page",
                    ...roles.map((r) => ({
                        label: (
                            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }} title={r.hint}>
                                {r.label}
                                {!sameTable(table[r.key], defaults[r.key]) && (
                                    <button className="btn-ghost btn-sm" style={{ padding: "0 4px" }} title="Back to the default" disabled={!!busy} onClick={() => reset(r)}>
                                        <Icon name="refresh" />
                                    </button>
                                )}
                            </span>
                        ),
                        align: "center",
                    })),
                ]}
            >
                {sections.map((s) => [
                    <tr key={`s-${s.label}`}>
                        <td colSpan={roles.length + 1} style={{ fontSize: 11, fontWeight: 500, color: "var(--text-dim)", paddingTop: 12 }}>{s.label}</td>
                    </tr>,
                    ...s.pages.flatMap((p) => [
                        <tr key={p.key}>
                            <td>{p.label}</td>
                            {roles.map((r) => {
                                const v = draft[r.key]?.perms[p.key] || "none";
                                return (
                                    <td key={r.key} style={cell}>
                                        <select
                                            className="input"
                                            style={{ width: "auto", padding: "3px 6px", fontSize: 12, color: v === "edit" ? "var(--accent-hover)" : v === "view" ? "var(--text)" : "var(--text-dim)" }}
                                            value={v}
                                            onChange={(e) => setLevel(r.key, p.key, e.target.value)}
                                        >
                                            {LEVELS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
                                        </select>
                                    </td>
                                );
                            })}
                        </tr>,
                        ...grants
                            .filter((g) => g.page === p.key)
                            .map((g) => (
                                <tr key={g.key}>
                                    <td style={{ paddingLeft: 24, fontSize: 12, color: "var(--text-muted)" }} title={g.hint}>
                                        ↳ {g.label}
                                        <span className="cell-sub">{g.hint}{g.edit ? " · needs Edit" : ""}</span>
                                    </td>
                                    {roles.map((r) => {
                                        const level = draft[r.key]?.perms[p.key] || "none";
                                        const allowed = RANK[level] >= (g.edit ? 2 : 1);
                                        return (
                                            <td key={r.key} style={cell}>
                                                <input
                                                    type="checkbox"
                                                    checked={!!draft[r.key]?.grants[g.key] && allowed}
                                                    disabled={!allowed}
                                                    title={allowed ? "" : `Needs ${p.label} at ${g.edit ? "Edit" : "View"}`}
                                                    onChange={(e) => setGrant(r.key, g.key, e.target.checked)}
                                                />
                                            </td>
                                        );
                                    })}
                                </tr>
                            )),
                    ]),
                ])}
            </DataTable>
            <p style={{ fontSize: 11, color: "var(--text-dim)", margin: 0, padding: "10px 16px 14px", lineHeight: 1.5 }}>
                View: they see the page. Edit: they can also change it. The owner has everything; Tools and User information are open to everyone
                signed in. Servers, Bots, Terminal, the network pages and Panel Settings stay yours.
            </p>
        </Section>
    );
}

// ── Add / edit an admin or staff member ──────────────────────────────────────

function MemberModal({ roles, member, onClose, onSaved }) {
    const adding = !member;
    const [d, setD] = useState(() => ({ userId: member?.userId || "", role: member?.role || "staff", note: member?.note || "" }));
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const set = (patch) => setD((cur) => ({ ...cur, ...patch }));
    const choices = roles.filter((r) => r.key !== "supporter");

    const submit = async (e) => {
        e.preventDefault();
        setBusy(true); setError("");
        try {
            if (adding) await api.post("/staff", { userId: d.userId.trim(), role: d.role, note: d.note });
            else await api.put(`/staff/${member.userId}`, { role: d.role, note: d.note });
            onSaved();
        } catch (err) {
            setError(errMsg(err, "Could not save"));
            setBusy(false);
        }
    };

    return (
        <Modal title={adding ? "Give someone panel access" : `Access of ${member.userTag || member.userId}`} onClose={onClose} width={440}>
            <form onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                {adding && (
                    <Field label="Discord user ID" hint="They sign in with this Discord account.">
                        <input className="input mono" value={d.userId} onChange={(e) => set({ userId: e.target.value.trim() })} placeholder="953525563878948914" autoFocus />
                    </Field>
                )}
                <Field label="Role" hint={choices.find((r) => r.key === d.role)?.hint}>
                    <div className="tab-bar">
                        {choices.map((r) => (
                            <button type="button" key={r.key} className={`tab-item ${d.role === r.key ? "active" : ""}`} onClick={() => set({ role: r.key })}>
                                {r.label}
                            </button>
                        ))}
                    </div>
                </Field>
                <Field label="Note">
                    <input className="input" value={d.note} maxLength={300} onChange={(e) => set({ note: e.target.value })} />
                </Field>
                {error && <Notice tone="danger">{error}</Notice>}
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                    <button type="button" className="btn-ghost" onClick={onClose}>Cancel</button>
                    <button type="submit" className="btn-primary" disabled={busy || (adding && !SNOWFLAKE.test(d.userId.trim()))}>
                        {busy ? "Saving…" : adding ? "Add" : "Save"}
                    </button>
                </div>
            </form>
        </Modal>
    );
}

// ── Activity ─────────────────────────────────────────────────────────────────

function Activity({ people, refreshKey }) {
    const [who, setWho] = useState("");
    const [rows, setRows] = useState(null);
    const [error, setError] = useState("");
    const names = useMemo(() => Object.fromEntries(people.map((s) => [s.userId, s.userTag || s.userId])), [people]);

    useEffect(() => {
        api.get("/staff/audit", { params: { userId: who || undefined, limit: 100 } })
            .then((r) => { setRows(r.data); setError(""); })
            .catch((err) => setError(errMsg(err, "Could not load the activity")));
    }, [who, refreshKey]);

    return (
        <Section
            icon="history"
            title="Activity"
            hint="Sign-ins and every change they made, newest first"
            flush
            actions={
                <select className="input" style={{ width: "auto", padding: "4px 8px", fontSize: 12 }} value={who} onChange={(e) => setWho(e.target.value)}>
                    <option value="">Everyone</option>
                    {people.map((s) => <option key={s.userId} value={s.userId}>{s.userTag || s.userId}</option>)}
                </select>
            }
        >
            {error ? (
                <div style={{ padding: 16 }}><Notice tone="danger">{error}</Notice></div>
            ) : !rows ? (
                <div style={{ padding: 16, fontSize: 13, color: "var(--text-dim)" }}>Loading…</div>
            ) : rows.length === 0 ? (
                <EmptyState compact icon="history" title="Nothing yet" description="Sign-ins and changes show up here." />
            ) : (
                <DataTable flush columns={["When", "Who", "What", { label: "Result", align: "right" }]} minWidth={560}>
                    {rows.map((r) => (
                        <tr key={r.id}>
                            <td className="nowrap muted">{fmtDate(r.at)}</td>
                            <td className="nowrap">{names[r.userId] || r.userId}</td>
                            <td className="mono" style={{ fontSize: 12 }}>
                                {r.action}
                                {r.ip && <span className="cell-sub">{r.ip}</span>}
                            </td>
                            <td className="num">
                                {r.status == null ? "" : <StatusBadge tone={r.status < 400 ? "success" : "danger"}>{r.status}</StatusBadge>}
                            </td>
                        </tr>
                    ))}
                </DataTable>
            )}
        </Section>
    );
}

// ── The tab ──────────────────────────────────────────────────────────────────

export default function StaffTab() {
    const [data, setData] = useState(null); // GET /staff
    const [error, setError] = useState("");
    const [modal, setModal] = useState(null); // { member? }
    const [confirm, setConfirm] = useState(null);
    const [refreshKey, setRefreshKey] = useState(0);

    const load = useCallback(async () => {
        try {
            const { data: d } = await api.get("/staff");
            setData(d);
            setError("");
        } catch (err) {
            setError(errMsg(err, "Could not load panel access"));
        }
    }, []);

    useEffect(() => { load(); }, [load]);
    // Who is online changes on its own.
    useEffect(() => {
        const t = setInterval(load, 30_000);
        return () => clearInterval(t);
    }, [load]);

    const changed = () => { load(); setRefreshKey((k) => k + 1); };

    const act = async (fn, fallback) => {
        try {
            await fn();
            changed();
        } catch (err) {
            setError(errMsg(err, fallback));
        } finally { setConfirm(null); }
    };

    if (!data) {
        return <div style={{ padding: "16px 0", textAlign: "center", color: "var(--text-dim)", fontSize: 13 }}>{error || "Loading…"}</div>;
    }
    const { staff, supporters, roles, table, defaults, pages, grants, settings } = data;
    const roleLabel = Object.fromEntries(roles.map((r) => [r.key, r.label]));

    const signOut = (s) => (
        <button
            className="btn-ghost btn-sm"
            title="Sign this session out"
            onClick={() => setConfirm({
                title: `Sign ${s.userTag || s.userId} out?`,
                message: "Their session ends now. They can sign in again with Discord unless they lose their access.",
                confirmText: "Sign out",
                onConfirm: () => act(() => api.delete(`/staff/sessions/${s.online.id}`), "Could not sign them out"),
            })}
        >
            <Icon name="logout" />
        </button>
    );

    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            {modal && <MemberModal roles={roles} member={modal.member} onClose={() => setModal(null)} onSaved={() => { setModal(null); changed(); }} />}
            {confirm && <ConfirmModal {...confirm} onCancel={() => setConfirm(null)} />}

            <LoginSettings settings={settings} onSaved={load} />

            {error && <Notice tone="danger">{error}</Notice>}

            <RoleTable roles={roles} pages={pages} grants={grants} table={table} defaults={defaults} onSaved={load} />

            <Section
                icon="users"
                title="Admins and staff"
                hint="Added by hand. One session per person — signing in elsewhere ends the other one"
                flush
                actions={<button className="btn-primary btn-sm" onClick={() => setModal({})}><Icon name="plus" /> Add</button>}
            >
                {staff.length === 0 ? (
                    <EmptyState compact icon="users" title="Nobody else yet" description="Add someone by their Discord user ID and pick their role." />
                ) : (
                    <DataTable flush columns={["Person", "Role", "Status", ""]} minWidth={620}>
                        {staff.map((s) => (
                            <tr key={s.userId}>
                                <td><Person s={s} /></td>
                                <td><StatusBadge tone={ROLE_TONE[s.role]}>{roleLabel[s.role] || s.role}</StatusBadge></td>
                                <td className="nowrap"><Online s={s} /></td>
                                <td className="actions">
                                    <button className="btn-ghost btn-sm" onClick={() => setModal({ member: s })} title="Role and note"><Icon name="pencil" /></button>
                                    {s.online && signOut(s)}
                                    <button
                                        className="btn-ghost btn-sm"
                                        title="Remove their access"
                                        onClick={() => setConfirm({
                                            title: `Remove ${s.userTag || s.userId}?`,
                                            message: "Their session ends now and they can no longer sign in — unless they are an active supporter, then they come back as a Supporter. Their activity stays in the log. Their Discord roles are not touched.",
                                            confirmText: "Remove",
                                            onConfirm: () => act(() => api.delete(`/staff/${s.userId}`), "Could not remove them"),
                                        })}
                                    >
                                        <Icon name="trash" />
                                    </button>
                                </td>
                            </tr>
                        ))}
                    </DataTable>
                )}
            </Section>

            <Section
                icon="users"
                title="Supporters"
                hint="Every active supporter of the Supporters page may sign in with the Supporter role — add or remove them there"
                flush
            >
                {supporters.length === 0 ? (
                    <EmptyState compact icon="users" title="No active supporters" description="Supporters added on the Supporters page show up here." />
                ) : (
                    <DataTable flush columns={["Person", "Status", ""]} minWidth={520}>
                        {supporters.map((s) => (
                            <tr key={s.userId}>
                                <td><Person s={s} /></td>
                                <td className="nowrap"><Online s={s} /></td>
                                <td className="actions">{s.online && signOut(s)}</td>
                            </tr>
                        ))}
                    </DataTable>
                )}
            </Section>

            <Activity people={[...staff, ...supporters]} refreshKey={refreshKey} />
        </div>
    );
}
