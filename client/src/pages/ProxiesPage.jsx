import { useCallback, useEffect, useState } from "react";
import api from "../api/client";
import ConfirmModal from "../components/ConfirmModal";
import { EmptyState, Icon, Modal, Notice, PageHeader, StatusBadge, Toggle } from "../components/ui";

// ─────────────────────────────────────────────────────────────────────────────
//  Proxy Pool — the proxies YOU give the panel, plus the switches that decide
//  which sources a feature egresses through.
//
//  Not to be confused with /proxy ("Bot Egress"), which pins a BOT's public IP
//  to a VPS. This page is about the panel's own outbound traffic: Auto Quest
//  today, more features later (a proxy carries `uses` for exactly that).
// ─────────────────────────────────────────────────────────────────────────────

const PROTOCOLS = ["http", "https", "socks4", "socks5"];

const EMPTY_FORM = {
    label: "",
    protocol: "http",
    host: "",
    port: "",
    username: "",
    password: "",
    type: "static",
    rotateUrl: "",
    rotateMinIntervalSec: 60,
    rotateIdleIntervalSec: 0,
    enabled: true,
    // Which features may use this proxy. Empty = no feature can.
    uses: ["quest"],
    // Hand it to other projects through the panel's machine (Proxy API).
    relay: false,
    note: "",
};

const fmtTime = (ts) => {
    if (!ts) return "—";
    try {
        return new Date(ts).toLocaleString("en-GB", {
            day: "2-digit",
            month: "short",
            hour: "2-digit",
            minute: "2-digit",
        });
    } catch {
        return "—";
    }
};

// ── Settings: which sources Auto Quest draws from ────────────────────────────

// Why a node is not an egress proxy (proxyPool._exclusion).
const NODE_LEFT_OUT = {
    disabled: "node is disabled",
    optedOut: "switched off as a proxy",
    offline: "offline right now",
    notListed: "not in QUEST_PROXY_NODES",
};

function PoolSettings({ pool, featureLabel, onChange, onNodeToggle, saving }) {
    if (!pool) return null;
    const s = pool.settings;
    // "Mix" draws from both at once — say how many of each.
    const parts = [];
    if (s.priority === "mixed" && pool.activeCount) {
        if (s.useCustomProxies && pool.customProxies.length) parts.push(`${pool.customProxies.length} of your proxies`);
        if (s.useNodes && pool.nodes.length) parts.push(`${pool.nodes.length} VPS node(s)`);
    }
    const sourceLabel = parts.length
        ? parts.join(" + ")
        : pool.activeSource === "proxy"
          ? `${pool.activeCount} of your proxies`
          : pool.activeSource === "node"
            ? `${pool.activeCount} VPS node(s)`
            : `nothing — ${featureLabel} runs from the panel's own IP`;

    const Row = ({ title, desc, field, count }) => (
        <div
            style={{
                display: "flex",
                alignItems: "center",
                gap: 14,
                padding: "12px 0",
                borderTop: "1px solid var(--border-light)",
            }}
        >
            <div style={{ flex: 1, minWidth: 0 }}>
                <p style={{ margin: 0, fontSize: 13, fontWeight: 600, color: "var(--text)" }}>
                    {title} <span style={{ color: "var(--text-dim)", fontWeight: 500 }}>({count})</span>
                </p>
                <p style={{ margin: "3px 0 0", fontSize: 12, color: "var(--text-muted)" }}>{desc}</p>
            </div>
            <Toggle
                checked={!!s[field]}
                disabled={saving}
                onChange={(v) => onChange({ [field]: v })}
                title={title}
            />
        </div>
    );

    return (
        <div className="card" style={{ padding: "18px 20px", marginBottom: 20 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", paddingBottom: 8 }}>
                <h2 style={{ margin: 0, fontSize: 14, fontWeight: 600 }}>{featureLabel} egress</h2>
                <StatusBadge tone="accent">Using {sourceLabel}</StatusBadge>
            </div>
            <Row
                title="My proxies"
                desc="The proxies registered below."
                field="useCustomProxies"
                count={pool.customProxies.length}
            />
            <Row
                title="VPS nodes as proxy"
                desc="Every enabled agent node doubles as an egress IP."
                field="useNodes"
                count={pool.nodes.length}
            />
            {pool.allNodes?.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 2, padding: "0 0 12px", opacity: s.useNodes ? 1 : 0.55 }}>
                    {pool.allNodes.map((n) => (
                        <div key={n.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "5px 0 5px 12px", flexWrap: "wrap" }}>
                            <span style={{ fontSize: 12, fontWeight: 600, color: "var(--text)" }}>{n.label}</span>
                            <span className="mono" style={{ fontSize: 11, color: "var(--text-dim)" }}>{n.endpoint}</span>
                            <StatusBadge tone={n.reason ? "warning" : "success"}>
                                {n.reason ? NODE_LEFT_OUT[n.reason] || n.reason : "in the pool"}
                            </StatusBadge>
                            <span style={{ marginLeft: "auto" }}>
                                <Toggle checked={n.questProxy} disabled={saving} onChange={(v) => onNodeToggle(n, v)} title={`${n.label} as a proxy`} />
                            </span>
                        </div>
                    ))}
                    <p style={{ margin: "4px 0 0 12px", fontSize: 11, color: "var(--text-dim)" }}>
                        A node's switch counts for every feature. Adding or removing a node moves some accounts to a different IP.
                    </p>
                </div>
            )}
            <div
                style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 14,
                    padding: "12px 0 0",
                    borderTop: "1px solid var(--border-light)",
                }}
            >
                <div style={{ flex: 1, minWidth: 0 }}>
                    <p style={{ margin: 0, fontSize: 13, fontWeight: 600, color: "var(--text)" }}>
                        When both are on
                    </p>
                    <p style={{ margin: "3px 0 0", fontSize: 12, color: "var(--text-muted)" }}>
                        A fallback order picks one source and uses it alone; “Mix” treats every
                        entry as one flat pool.
                    </p>
                </div>
                <select
                    className="input"
                    style={{ width: 190 }}
                    value={s.priority}
                    disabled={saving}
                    onChange={(e) => onChange({ priority: e.target.value })}
                >
                    <option value="custom">My proxies first</option>
                    <option value="nodes">VPS nodes first</option>
                    <option value="mixed">Mix both</option>
                </select>
            </div>
        </div>
    );
}

// ── Add / edit form ──────────────────────────────────────────────────────────

function ProxyModal({ proxy, features, onClose, onSaved }) {
    const isEdit = !!proxy;
    const [form, setForm] = useState(
        proxy
            ? {
                  ...EMPTY_FORM,
                  ...proxy,
                  password: "", // never round-trips; blank keeps the stored one
                  rotateUrl: proxy.rotateUrl || "",
                  uses: Array.isArray(proxy.uses) ? proxy.uses : ["quest"],
                  note: proxy.note || "",
              }
            : EMPTY_FORM,
    );
    const [error, setError] = useState("");
    const [saving, setSaving] = useState(false);

    const set = (field) => (e) => {
        const val = e.target.type === "checkbox" ? e.target.checked : e.target.value;
        setForm((f) => ({ ...f, [field]: val }));
    };

    const submit = async (e) => {
        e.preventDefault();
        setError("");
        setSaving(true);
        const body = { ...form, port: parseInt(form.port, 10) };
        // Omitting password on edit is what tells the server to keep the stored one.
        if (isEdit && !form.password) delete body.password;
        try {
            if (isEdit) await api.patch(`/proxies/${proxy._id}`, body);
            else await api.post("/proxies", body);
            onSaved();
            onClose();
        } catch (err) {
            setError(err.response?.data?.error || "Could not save this proxy.");
        } finally {
            setSaving(false);
        }
    };

    return (
        <Modal title={isEdit ? `Edit “${proxy.label}”` : "Add proxy"} onClose={onClose}>
            {/* autoComplete="off" throughout: the browser reads host/username/password
                as a login form and silently autofills them. That produced a credential
                the proxy rejected with 407 and no clue why. */}
            <form
                onSubmit={submit}
                autoComplete="off"
                style={{ display: "flex", flexDirection: "column", gap: 16 }}
            >
                <div>
                    <label className="label">Label</label>
                    <input
                        className="input"
                        placeholder="defaults to host:port"
                        value={form.label}
                        onChange={set("label")}
                    />
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 2fr 1fr", gap: 12 }} className="grid-1-mobile">
                    <div>
                        <label className="label">Protocol</label>
                        <select className="input" value={form.protocol} onChange={set("protocol")}>
                            {PROTOCOLS.map((p) => (
                                <option key={p} value={p}>
                                    {p}
                                </option>
                            ))}
                        </select>
                    </div>
                    <div>
                        <label className="label">Host *</label>
                        <input className="input mono" value={form.host} onChange={set("host")} required />
                    </div>
                    <div>
                        <label className="label">Port *</label>
                        <input
                            className="input mono"
                            type="number"
                            min="1"
                            max="65535"
                            value={form.port}
                            onChange={set("port")}
                            required
                        />
                    </div>
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }} className="grid-1-mobile">
                    <div>
                        <label className="label">Username</label>
                        <input
                            className="input mono"
                            name="proxy-user"
                            autoComplete="off"
                            spellCheck={false}
                            value={form.username}
                            onChange={set("username")}
                        />
                    </div>
                    <div>
                        <label className="label">
                            Password {isEdit && proxy.hasPassword ? "(blank = keep current)" : ""}
                        </label>
                        <input
                            className="input mono"
                            // "new-password" is the one value Chrome actually honours here;
                            // "off" alone is ignored on password inputs.
                            type="password"
                            name="proxy-pass"
                            autoComplete="new-password"
                            spellCheck={false}
                            value={form.password}
                            onChange={set("password")}
                        />
                    </div>
                </div>

                <div>
                    <label className="label">Type</label>
                    <div style={{ display: "flex", gap: 10 }}>
                        {[
                            { v: "static", t: "Static", d: "One fixed exit IP." },
                            { v: "rotating", t: "Rotating", d: "IP changes via a link." },
                        ].map((o) => (
                            <button
                                key={o.v}
                                type="button"
                                className={`select-card${form.type === o.v ? " active" : ""}`}
                                aria-pressed={form.type === o.v}
                                onClick={() => setForm((f) => ({ ...f, type: o.v }))}
                                style={{ flex: 1, textAlign: "left", color: "var(--text)", font: "inherit" }}
                            >
                                <span style={{ fontSize: 13, fontWeight: 600 }}>{o.t}</span>
                                <span style={{ display: "block", fontSize: 11, color: "var(--text-muted)" }}>
                                    {o.d}
                                </span>
                            </button>
                        ))}
                    </div>
                </div>

                {form.type === "rotating" && (
                    <>
                        <div>
                            <label className="label">Rotate link *</label>
                            <input
                                className="input mono"
                                placeholder="https://provider.example/api/changeip?key=…"
                                value={form.rotateUrl}
                                onChange={set("rotateUrl")}
                                required
                            />
                            <p style={{ fontSize: 12, color: "var(--text-muted)", margin: "6px 0 0" }}>
                                The panel fetches this to change the exit IP. It only ever does so
                                between runs — never while a quest is using the proxy.
                            </p>
                        </div>
                        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }} className="grid-1-mobile">
                            <div>
                                <label className="label">Min seconds between rotations</label>
                                <input
                                    className="input mono"
                                    type="number"
                                    min="0"
                                    value={form.rotateMinIntervalSec}
                                    onChange={set("rotateMinIntervalSec")}
                                />
                            </div>
                            <div>
                                <label className="label">Idle auto-rotate (sec, 0 = off)</label>
                                <input
                                    className="input mono"
                                    type="number"
                                    min="0"
                                    value={form.rotateIdleIntervalSec}
                                    onChange={set("rotateIdleIntervalSec")}
                                />
                            </div>
                        </div>
                    </>
                )}

                <div>
                    <label className="label">Used for</label>
                    <div style={{ display: "flex", gap: 14, flexWrap: "wrap", paddingTop: 4 }}>
                        {features.map((f) => (
                            <label
                                key={f.key}
                                style={{
                                    display: "flex",
                                    alignItems: "center",
                                    gap: 7,
                                    fontSize: 13,
                                    color: "var(--text)",
                                }}
                            >
                                <input
                                    type="checkbox"
                                    checked={form.uses.includes(f.key)}
                                    onChange={(e) =>
                                        setForm((v) => ({
                                            ...v,
                                            uses: e.target.checked
                                                ? [...v.uses, f.key]
                                                : v.uses.filter((u) => u !== f.key),
                                        }))
                                    }
                                />
                                {f.label}
                            </label>
                        ))}
                    </div>
                    {form.uses.length === 0 && (
                        <p style={{ margin: "6px 0 0", fontSize: 11, color: "var(--warning)" }}>
                            With no feature selected, this proxy is never used.
                        </p>
                    )}
                </div>

                <div>
                    <label className="label">Note</label>
                    <input className="input" value={form.note} onChange={set("note")} />
                </div>

                <label style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 13, color: "var(--text)" }}>
                    <input type="checkbox" checked={form.enabled} onChange={set("enabled")} />
                    Enabled (available to the pool)
                </label>

                <div>
                    <label style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 13, color: "var(--text)" }}>
                        <input type="checkbox" checked={form.relay} onChange={set("relay")} />
                        Relay through the panel
                    </label>
                    <p style={{ fontSize: 12, color: "var(--text-muted)", margin: "6px 0 0" }}>
                        For providers that only accept the panel's IP. The Proxy API then returns an address on the
                        panel's server that forwards through this proxy. The panel itself still connects directly.
                    </p>
                </div>

                {error && <Notice tone="danger">{error}</Notice>}

                <div style={{ display: "flex", gap: 12 }}>
                    <button type="button" className="btn-ghost" style={{ flex: 1 }} onClick={onClose}>
                        Cancel
                    </button>
                    <button type="submit" className="btn-primary" style={{ flex: 1 }} disabled={saving}>
                        {saving ? "Saving…" : isEdit ? "Save" : "Add"}
                    </button>
                </div>
            </form>
        </Modal>
    );
}

// ── Bulk import ──────────────────────────────────────────────────────────────

function BulkModal({ onClose, onSaved }) {
    const [text, setText] = useState("");
    const [protocol, setProtocol] = useState("http");
    const [result, setResult] = useState(null);
    const [error, setError] = useState("");
    const [saving, setSaving] = useState(false);

    const submit = async (e) => {
        e.preventDefault();
        setError("");
        setSaving(true);
        try {
            const { data } = await api.post("/proxies/bulk", {
                text,
                defaults: { protocol, type: "static" },
            });
            setResult(data);
            onSaved();
        } catch (err) {
            setError(err.response?.data?.error || "Import failed.");
        } finally {
            setSaving(false);
        }
    };

    return (
        <Modal title="Bulk import" onClose={onClose}>
            <form onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                <div>
                    <label className="label">One proxy per line</label>
                    <textarea
                        className="input mono"
                        rows={9}
                        style={{ resize: "vertical" }}
                        placeholder={"host:port\nhost:port:user:pass\nsocks5://user:pass@host:port"}
                        value={text}
                        onChange={(e) => setText(e.target.value)}
                        required
                    />
                    <p style={{ fontSize: 12, color: "var(--text-muted)", margin: "6px 0 0" }}>
                        Everything imports as a static proxy. Rotating ones need their own rotate
                        link, so add or edit those individually.
                    </p>
                </div>
                <div>
                    <label className="label">Protocol for lines without one</label>
                    <select className="input" value={protocol} onChange={(e) => setProtocol(e.target.value)}>
                        {PROTOCOLS.map((p) => (
                            <option key={p} value={p}>
                                {p}
                            </option>
                        ))}
                    </select>
                </div>

                {error && <Notice tone="danger">{error}</Notice>}

                {/* Warning tone when some lines did not import */}
                {result && (
                    <Notice tone={result.errors?.length > 0 ? "warning" : "success"}>
                        <p style={{ margin: 0 }}>Added {result.created.length} proxy(ies).</p>
                        {result.errors?.length > 0 && (
                            <ul style={{ margin: "8px 0 0", paddingLeft: 18, color: "var(--text-muted)" }}>
                                {result.errors.map((e, i) => (
                                    <li key={i} className="mono" style={{ fontSize: 12 }}>
                                        {e.line} — {e.error}
                                    </li>
                                ))}
                            </ul>
                        )}
                    </Notice>
                )}

                <div style={{ display: "flex", gap: 12 }}>
                    <button type="button" className="btn-ghost" style={{ flex: 1 }} onClick={onClose}>
                        {result ? "Close" : "Cancel"}
                    </button>
                    <button type="submit" className="btn-primary" style={{ flex: 1 }} disabled={saving}>
                        {saving ? "Importing…" : "Import"}
                    </button>
                </div>
            </form>
        </Modal>
    );
}

// ── One row ──────────────────────────────────────────────────────────────────

function ProxyRow({ p, state, onTest, onRotate, onToggle, onEdit, onDelete }) {
    const rotating = p.type === "rotating";
    return (
        <div className="card" style={{ padding: "14px 16px", display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <p
                            style={{
                                margin: 0,
                                fontSize: 14,
                                fontWeight: 600,
                                color: "var(--text)",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                            }}
                        >
                            {p.label}
                        </p>
                        <StatusBadge color={rotating ? "var(--violet)" : undefined}>
                            {rotating ? "Rotating" : "Static"}
                        </StatusBadge>
                        {!p.enabled && <StatusBadge tone="warning">Disabled</StatusBadge>}
                        {p.relay && <StatusBadge>Relay</StatusBadge>}
                        {p.busy && <StatusBadge tone="accent">In use</StatusBadge>}
                    </div>
                    <p className="mono" style={{ margin: "4px 0 0", fontSize: 12, color: "var(--text-muted)" }}>
                        {p.protocol}://{p.username ? `${p.username}:***@` : ""}
                        {p.host}:{p.port}
                    </p>
                </div>
                <Toggle checked={p.enabled} onChange={(v) => onToggle(p, v)} title="Enabled" />
            </div>

            <div style={{ display: "flex", gap: 16, flexWrap: "wrap", fontSize: 12, color: "var(--text-dim)" }}>
                <span>
                    IP:{" "}
                    <span className="mono" style={{ color: p.lastIp ? "var(--success)" : "var(--text-dim)" }}>
                        {p.lastIp || "unknown"}
                    </span>
                </span>
                <span>Checked {fmtTime(p.lastCheckedAt)}</span>
                {rotating && <span>Rotated {fmtTime(p.lastRotatedAt)}</span>}
                {p.lastError && <span style={{ color: "var(--danger)" }}>{p.lastError}</span>}
                {p.lastRotateError && (
                    <span style={{ color: "var(--warning)" }}>rotate: {p.lastRotateError}</span>
                )}
            </div>

            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button className="btn-ghost btn-sm" onClick={() => onTest(p)}>
                    <Icon name="activity" size={14} /> {state?.testing ? "Testing…" : "Test IP"}
                </button>
                {rotating && (
                    <button
                        className="btn-ghost btn-sm"
                        disabled={p.busy}
                        title={p.busy ? "A run is using this proxy right now" : undefined}
                        onClick={() => onRotate(p)}
                    >
                        <Icon name="refresh" size={14} /> {state?.rotating ? "Rotating…" : "Rotate now"}
                    </button>
                )}
                <button className="btn-ghost btn-sm" onClick={() => onEdit(p)}>
                    <Icon name="pencil" size={14} /> Edit
                </button>
                <button className="btn-ghost btn-sm is-danger" onClick={() => onDelete(p)}>
                    <Icon name="trash" size={14} /> Delete
                </button>
                {state?.msg && (
                    <span style={{ fontSize: 12, alignSelf: "center", color: state.ok ? "var(--success)" : "var(--danger)" }}>
                        {state.msg}
                    </span>
                )}
            </div>
        </div>
    );
}

// ── Proxy API: other projects fetch these proxies from the panel ─────────────

function ProxySourceCard({ proxies }) {
    const [source, setSource] = useState(null);
    const [pick, setPick] = useState("");
    const [error, setError] = useState("");
    const [busy, setBusy] = useState(false);
    const [copied, setCopied] = useState(false);
    const [confirm, setConfirm] = useState(null); // "replace" | "off"

    useEffect(() => {
        api.get("/proxies/source")
            .then(({ data }) => setSource(data))
            .catch((e) => setError(e.response?.data?.error || "Failed to load the proxy API."));
        // Again whenever the list reloads: switching a proxy's relay opens or closes the port.
    }, [proxies]);

    const run = async (call, fallback) => {
        setConfirm(null);
        setError("");
        setBusy(true);
        try {
            setSource((await call()).data);
        } catch (e) {
            setError(e.response?.data?.error || fallback);
        } finally {
            setBusy(false);
        }
    };
    const newKey = () => run(() => api.post("/proxies/source/key"), "Could not create the key.");
    const turnOff = () => run(() => api.delete("/proxies/source/key"), "Could not turn the API off.");

    const enabled = proxies.filter((p) => p.enabled);
    // A proxy deleted or disabled meanwhile falls back to "any".
    const id = enabled.some((p) => p._id === pick) ? pick : "";
    const link = (key) => `${window.location.origin}/api/public/proxy?key=${key}${id ? `&id=${id}` : ""}`;

    const copy = async () => {
        try {
            await navigator.clipboard.writeText(link(source.key));
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
        } catch {
            setError("The browser blocked the clipboard.");
        }
    };

    return (
        <div className="card" style={{ padding: "18px 20px", marginBottom: 20 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <h2 style={{ margin: 0, fontSize: 14, fontWeight: 600 }}>Proxy API</h2>
                {source && (
                    <StatusBadge tone={source.enabled ? "success" : "warning"}>{source.enabled ? "On" : "Off"}</StatusBadge>
                )}
            </div>
            <p style={{ margin: "6px 0 12px", fontSize: 12, color: "var(--text-muted)" }}>
                Other projects call this link to get one of the enabled proxies below as ip:port:user:pass, never a
                VPS node. The panel keeps using and rotating the proxy as usual, so its IP can change while a project
                is using it.
            </p>

            {source?.enabled && source.key && (
                <>
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                        <select
                            className="input"
                            style={{ width: 190 }}
                            aria-label="Proxy the link returns"
                            value={id}
                            onChange={(e) => setPick(e.target.value)}
                        >
                            <option value="">Any proxy (random)</option>
                            {enabled.map((p) => (
                                <option key={p._id} value={p._id}>
                                    {p.label}
                                </option>
                            ))}
                        </select>
                        <input
                            className="input mono"
                            style={{ flex: 1, minWidth: 220 }}
                            aria-label="Proxy API link"
                            readOnly
                            value={link(`${source.key.slice(0, 7)}…`)}
                        />
                        <button type="button" className="btn-primary" onClick={copy}>
                            {copied ? "Copied" : "Copy link"}
                        </button>
                    </div>
                    <p style={{ margin: "8px 0 0", fontSize: 11, color: "var(--text-dim)" }}>
                        Returns JSON; add <span className="mono">&amp;format=txt</span> for the plain line. Anyone with
                        the link gets the proxy login.
                    </p>
                </>
            )}
            {source?.enabled && enabled.some((p) => p.relay) && source.relay && (
                <div style={{ marginTop: 12 }}>
                    {source.relay.listening ? (
                        <Notice tone="info">
                            Relay is running on port {source.relay.port}. The panel server's firewall must allow TCP{" "}
                            {source.relay.port} from the servers of your projects.
                        </Notice>
                    ) : (
                        <Notice tone="danger">Relay is not running. {source.relay.error}</Notice>
                    )}
                </div>
            )}
            {source?.enabled && !source.key && (
                <Notice tone="warning">The key can no longer be shown. Replace it to get a new link.</Notice>
            )}
            {error && (
                <div style={{ marginTop: 12 }}>
                    <Notice tone="danger">{error}</Notice>
                </div>
            )}

            {source && (
                <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
                    {source.enabled ? (
                        <>
                            <button className="btn-ghost btn-sm" disabled={busy} onClick={() => setConfirm("replace")}>
                                <Icon name="refresh" size={14} /> Replace key
                            </button>
                            <button className="btn-ghost btn-sm is-danger" disabled={busy} onClick={() => setConfirm("off")}>
                                Turn off
                            </button>
                        </>
                    ) : (
                        <button className="btn-primary btn-sm" disabled={busy} onClick={newKey}>
                            Turn on
                        </button>
                    )}
                </div>
            )}

            {confirm && (
                <ConfirmModal
                    title={confirm === "replace" ? "Replace key" : "Turn off the proxy API"}
                    message="Every project using the current link stops getting proxies until you give it a new one."
                    confirmText={confirm === "replace" ? "Replace" : "Turn off"}
                    onConfirm={confirm === "replace" ? newKey : turnOff}
                    onCancel={() => setConfirm(null)}
                />
            )}
        </div>
    );
}

// ── Page ─────────────────────────────────────────────────────────────────────

export default function ProxiesPage() {
    const [proxies, setProxies] = useState([]);
    const [pool, setPool] = useState(null);
    const [loading, setLoading] = useState(true);
    const [err, setErr] = useState(null);
    const [savingSettings, setSavingSettings] = useState(false);
    const [rowState, setRowState] = useState({}); // proxyId -> { testing, rotating, msg, ok }
    // This pool serves several features; `feature` picks whose settings are being
    // viewed/edited. The list comes from the backend, so a new feature needs no UI change.
    const [feature, setFeature] = useState("quest");
    const [features, setFeatures] = useState([{ key: "quest", label: "Auto Quest" }]);
    const [editing, setEditing] = useState(undefined); // undefined = closed, null = new
    const [bulkOpen, setBulkOpen] = useState(false);
    const [confirm, setConfirm] = useState(null);

    const load = useCallback(async () => {
        setErr(null);
        try {
            const [listRes, poolRes, featRes] = await Promise.all([
                api.get("/proxies"),
                api.get(`/proxies/settings/${feature}`),
                api.get("/proxies/features"),
            ]);
            setProxies(listRes.data.proxies || []);
            setPool(poolRes.data);
            if (Array.isArray(featRes.data?.features) && featRes.data.features.length) {
                setFeatures(featRes.data.features);
            }
        } catch (e) {
            setErr(e.response?.data?.error || "Failed to load proxies.");
        } finally {
            setLoading(false);
        }
    }, [feature]);

    useEffect(() => {
        load();
    }, [load]);

    // The pool view carries the live "in use" flag, so merge it onto the list.
    const busyIds = new Set((pool?.customProxies || []).filter((p) => p.busy).map((p) => p.id));
    const rows = proxies.map((p) => ({ ...p, busy: busyIds.has(p._id) }));

    const saveSettings = async (patch) => {
        setSavingSettings(true);
        try {
            const { data } = await api.patch(`/proxies/settings/${feature}`, patch);
            setPool(data);
        } catch (e) {
            setErr(e.response?.data?.error || "Failed to save settings.");
        } finally {
            setSavingSettings(false);
        }
    };

    // The per-node switch lives on the node record, shared by every feature.
    const toggleNode = async (node, on) => {
        setSavingSettings(true);
        try {
            await api.put(`/nodes/${node.id}`, { questProxy: on });
            const { data } = await api.get(`/proxies/settings/${feature}`);
            setPool(data);
        } catch (e) {
            setErr(e.response?.data?.error || "Failed to update the node.");
        } finally {
            setSavingSettings(false);
        }
    };

    const mark = (id, patch) => setRowState((s) => ({ ...s, [id]: { ...s[id], ...patch } }));

    const test = async (p) => {
        mark(p._id, { testing: true, msg: null });
        try {
            const { data } = await api.post(`/proxies/${p._id}/test`);
            const parts = [
                data.ip || "IP unreadable",
                data.reachable ? `Discord ${data.reachMs}ms` : "Discord unreachable",
            ];
            mark(p._id, {
                testing: false,
                ok: data.ok,
                msg: data.ok ? parts.join(" · ") : data.error,
            });
            load();
        } catch (e) {
            mark(p._id, { testing: false, ok: false, msg: e.response?.data?.error || "Test failed." });
        }
    };

    const rotate = async (p) => {
        mark(p._id, { rotating: true, msg: null });
        try {
            const { data } = await api.post(`/proxies/${p._id}/rotate`);
            mark(p._id, {
                rotating: false,
                ok: data.ok,
                msg: data.ok ? "New IP requested" : data.error || `Skipped (${data.skipped})`,
            });
            load();
        } catch (e) {
            mark(p._id, { rotating: false, ok: false, msg: e.response?.data?.error || "Rotate failed." });
        }
    };

    const toggle = async (p, enabled) => {
        setProxies((prev) => prev.map((x) => (x._id === p._id ? { ...x, enabled } : x)));
        try {
            await api.patch(`/proxies/${p._id}`, { enabled });
            load();
        } catch (e) {
            setErr(e.response?.data?.error || "Failed to update proxy.");
            load();
        }
    };

    const doDelete = async (p) => {
        setConfirm(null);
        try {
            await api.delete(`/proxies/${p._id}`);
            load();
        } catch (e) {
            setErr(e.response?.data?.error || "Failed to delete proxy.");
        }
    };

    return (
        <div className="fade-in page-compact">
            <div style={{ marginBottom: 20 }}>
                <PageHeader
                    title="Proxy Pool"
                    description="Proxies the panel egresses through. Each feature has its own switches, and each proxy chooses which features it serves."
                    actions={
                        <>
                            <button className="btn-ghost" onClick={() => setBulkOpen(true)}>
                                <Icon name="upload" /> Bulk import
                            </button>
                            <button className="btn-primary" onClick={() => setEditing(null)}>
                                <Icon name="plus" /> Add proxy
                            </button>
                        </>
                    }
                />
            </div>

            {err && (
                <div style={{ marginBottom: 16 }}>
                    <Notice tone="danger">{err}</Notice>
                </div>
            )}

            <div style={{ display: "flex", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
                {features.map((f) => (
                    <button
                        key={f.key}
                        type="button"
                        className={`chip${feature === f.key ? " active" : ""}`}
                        aria-pressed={feature === f.key}
                        onClick={() => setFeature(f.key)}
                    >
                        {f.label}
                    </button>
                ))}
                <span style={{ fontSize: 11, color: "var(--text-dim)", alignSelf: "center" }}>
                    the settings below apply to the selected feature
                </span>
            </div>

            <PoolSettings
                pool={pool}
                featureLabel={features.find((f) => f.key === feature)?.label || feature}
                onChange={saveSettings}
                onNodeToggle={toggleNode}
                saving={savingSettings}
            />

            <ProxySourceCard proxies={proxies} />

            {loading ? (
                <p style={{ fontSize: 13, color: "var(--text-muted)" }}>Loading…</p>
            ) : rows.length === 0 ? (
                <EmptyState
                    icon="proxyPool"
                    title="No proxies yet"
                    description="Until you add one, Auto Quest falls back to whatever is left switched on above."
                />
            ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    {rows.map((p) => (
                        <ProxyRow
                            key={p._id}
                            p={p}
                            state={rowState[p._id]}
                            onTest={test}
                            onRotate={rotate}
                            onToggle={toggle}
                            onEdit={setEditing}
                            onDelete={(x) => setConfirm(x)}
                        />
                    ))}
                </div>
            )}

            {editing !== undefined && (
                <ProxyModal
                    proxy={editing}
                    features={features}
                    onClose={() => setEditing(undefined)}
                    onSaved={load}
                />
            )}
            {bulkOpen && <BulkModal onClose={() => setBulkOpen(false)} onSaved={load} />}
            {confirm && (
                <ConfirmModal
                    title="Delete proxy"
                    message={`Remove “${confirm.label}” from the pool? Runs already using it keep their connection until they finish.`}
                    confirmText="Delete"
                    onConfirm={() => doDelete(confirm)}
                    onCancel={() => setConfirm(null)}
                />
            )}
        </div>
    );
}
