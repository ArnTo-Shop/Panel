import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import api from "../api/client";
import { usePageAccess } from "../context/AuthContext";
import ConfirmModal from "../components/ConfirmModal";
import { DataTable, EmptyState, Field, Icon, Modal, Notice, PageHeader, Toggle } from "../components/ui";

// ─────────────────────────────────────────────────────────────────────────────
//  Ticket Menus — what a customer picks in a new ArnTo-Shop ticket: a service
//  ("Shopping", "Warranty"…), which category the ticket moves to and how the
//  seller is pinged, then one of its products or "Other". /menu on ArnTo-Shop
//  edits the same menus. The logic lives in server/services/ticketMenuService.js.
//
//  This page is a thin composition layer: it manages SERVICES (and their ping
//  templates) and "Other", and arranges EXISTING products into services. It no
//  longer creates products or sellers — those are their own pages:
//    • Products  (/products) — create / edit / delete a product
//    • Sellers   (/sellers)  — owner only (bank accounts)
//
//  Auto replies: per service + product (or "Other"), a message the shop's own
//  account (ArnTo-SelfBot) sends in the ticket right after the customer picks.
// ─────────────────────────────────────────────────────────────────────────────

const errMsg = (err, fallback) => err?.response?.data?.error || err?.message || fallback;
const ALL = "__all";
const OTHER = "other"; // "Other" as a key of service.replies
const bytes = (s) => new TextEncoder().encode(String(s || "").trim()).length;

// ── Building blocks ──────────────────────────────────────────────────────────

/** A Unicode emoji as it is, a server emoji from Discord's CDN. */
function Emoji({ value, size = 18 }) {
    if (!value) return <span style={{ width: size, display: "inline-block" }} />;
    const m = /^<(a?):\w+:(\d+)>$/.exec(value);
    if (m) return <img src={`https://cdn.discordapp.com/emojis/${m[2]}.${m[1] ? "gif" : "webp"}?size=48`} width={size} height={size} alt="" style={{ flexShrink: 0 }} />;
    return <span style={{ fontSize: size - 2, lineHeight: 1, flexShrink: 0 }}>{value}</span>;
}

const IconButton = ({ title, icon, onClick, disabled, danger }) => (
    <button type="button" className={`btn-ghost btn-icon btn-sm${danger ? " is-danger" : ""}`} title={title} aria-label={title} disabled={disabled} onClick={onClick} style={{ border: "none" }}>
        <Icon name={icon} size={14} />
    </button>
);

/** Roughly what Discord shows when the select menu is open. */
function SelectPreview({ placeholder, options }) {
    return (
        <div style={{ background: "#2b2d31", borderRadius: 8, padding: 10, color: "#dbdee1", fontSize: 13 }}>
            <div style={{ background: "#1e1f22", borderRadius: 4, padding: "8px 10px", color: "#949ba4", marginBottom: 6 }}>{placeholder}</div>
            <div style={{ background: "#1e1f22", borderRadius: 4, maxHeight: 260, overflowY: "auto" }}>
                {options.map((o, i) => (
                    <div key={i} style={{ display: "flex", gap: 8, alignItems: "center", padding: "6px 10px", borderTop: i ? "1px solid #2b2d31" : "none" }}>
                        <Emoji value={o.emoji} />
                        <div style={{ minWidth: 0 }}>
                            <div style={{ color: "#f2f3f5", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{o.label}</div>
                            {o.description && <div style={{ fontSize: 11, color: "#949ba4", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{o.description}</div>}
                        </div>
                    </div>
                ))}
                {!options.length && <div style={{ padding: "8px 10px", color: "#949ba4" }}>(empty — the customer is told there is nothing here)</div>}
            </div>
        </div>
    );
}

// ── Forms ────────────────────────────────────────────────────────────────────

function ServiceForm({ initial, isNew, pingVars, onSave, saving }) {
    const [f, setF] = useState(initial);
    const set = (k) => (e) => setF((x) => ({ ...x, [k]: e?.target ? e.target.value : e }));
    return (
        <form
            onSubmit={(e) => {
                e.preventDefault();
                onSave(f);
            }}
            style={{ display: "flex", flexDirection: "column", gap: 14 }}
        >
            <div className="grid-1-mobile" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                <Field label="Name in the menu">
                    <input className="input" value={f.label} onChange={set("label")} maxLength={100} placeholder="Shopping" autoFocus={isNew} required />
                </Field>
                <Field label="Key" hint={isNew ? "a-z, 0-9, - and _ — cannot change later" : "Fixed"}>
                    <input className="input mono" value={f.key} onChange={set("key")} maxLength={32} placeholder="buy" disabled={!isNew} required />
                </Field>
                <Field label="Emoji" hint="A Unicode emoji, or a server emoji: <:name:id>">
                    <input className="input mono" value={f.emoji} onChange={set("emoji")} placeholder="🛒" />
                </Field>
                <Field label="Category to move the ticket to" hint="Empty: the seller's own category (Other & sellers)">
                    <input className="input mono" value={f.category} onChange={set("category")} placeholder="1397481540799168522" />
                </Field>
            </div>
            <Field label="Description (under the name in the menu)">
                <input className="input" value={f.description} onChange={set("description")} maxLength={100} />
            </Field>
            <Field label="Seller ping" hint={<>Sent once the customer picks a product. Variables: {pingVars.map((v) => <code key={v} className="mono" style={{ marginRight: 6 }}>{v}</code>)}— {"{staff}"} pings the Staff and Supporter roles.</>}>
                <textarea className="input" rows={3} value={f.ping} onChange={set("ping")} maxLength={1500} placeholder="Empty: a default ping" />
            </Field>
            <label style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 13 }}>
                <Toggle checked={f.enabled} onChange={set("enabled")} /> Shown in the menu
            </label>
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button type="submit" className="btn-primary" disabled={saving}>
                    {saving ? "Saving…" : isNew ? "Create service" : "Save"}
                </button>
            </div>
        </form>
    );
}

function OtherForm({ initial, onSave, saving }) {
    const [other, setOther] = useState(initial);
    const setO = (k) => (e) => setOther((x) => ({ ...x, [k]: e?.target ? e.target.value : e }));
    return (
        <form
            onSubmit={(e) => {
                e.preventDefault();
                onSave({ other });
            }}
            style={{ display: "flex", flexDirection: "column", gap: 16 }}
        >
            <label style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 14, fontWeight: 500 }}>
                <Toggle checked={other.enabled} onChange={setO("enabled")} /> "Other" — the last option of every product menu
            </label>
            <div className="grid-1-mobile" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, opacity: other.enabled ? 1 : 0.5 }}>
                <Field label="Name">
                    <input className="input" value={other.label} onChange={setO("label")} maxLength={100} />
                </Field>
                <Field label="Emoji">
                    <input className="input mono" value={other.emoji} onChange={setO("emoji")} />
                </Field>
                <Field label="Description">
                    <input className="input" value={other.description} onChange={setO("description")} maxLength={100} />
                </Field>
                <Field label="Seller to ping (Discord ID)">
                    <input className="input mono" value={other.sellerId} onChange={setO("sellerId")} />
                </Field>
                <Field label="Channel name suffix">
                    <input className="input mono" value={other.suffix} onChange={setO("suffix")} maxLength={40} />
                </Field>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button type="submit" className="btn-primary" disabled={saving}>
                    {saving ? "Saving…" : "Save"}
                </button>
            </div>
        </form>
    );
}

function ReplyForm({ service, product, initial, vars, limit, onSave, saving }) {
    const [text, setText] = useState(initial?.text || "");
    const used = bytes(text);
    const tooLong = used > limit;
    return (
        <form
            onSubmit={(e) => {
                e.preventDefault();
                onSave({ text });
            }}
            style={{ display: "flex", flexDirection: "column", gap: 14 }}
        >
            <Field
                label={`When a customer picks ${service.label} → ${product.label}`}
                hint={
                    <>
                        Sent once in the ticket by the shop's own account, after the seller ping. Variables: {vars.map((v) => <code key={v} className="mono" style={{ marginRight: 6 }}>{v}</code>)}—{" "}
                        {"{owner}"} mentions the customer. Empty: no reply.{" "}
                        <span style={{ color: tooLong ? "var(--danger)" : undefined }}>
                            {used.toLocaleString("en-US")} / {limit.toLocaleString("en-US")} bytes
                        </span>
                    </>
                }
            >
                <textarea className="input" rows={5} value={text} onChange={(e) => setText(e.target.value)} autoFocus />
            </Field>
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button type="submit" className="btn-primary" disabled={saving || tooLong}>
                    {saving ? "Saving…" : "Save"}
                </button>
            </div>
        </form>
    );
}

const emptyService = { key: "", label: "", emoji: "", description: "", category: "", ping: "", enabled: true };

// ── Products of one service (or all of them) ─────────────────────────────────

function ProductRows({ rows, all, services, sellers, scope, canEdit, onToggle, onMove, onTakeOut }) {
    const sellerName = (id) => sellers.find((s) => s.id === id)?.name || id;
    const label = (key) => services.find((s) => s.key === key)?.label || key;
    if (!rows.length) return <EmptyState compact icon="menus" title="No products here yet" />;
    return (
        <DataTable columns={[...(canEdit && scope !== ALL ? [""] : []), "Product", "Seller", "Channel", ...(scope === ALL ? ["Menus"] : []), "Shown", ...(canEdit ? [""] : [])]}>
            {rows.map((p, i) => (
                <tr key={p.id} style={{ opacity: p.enabled ? 1 : 0.55 }}>
                    {canEdit && scope !== ALL && (
                        <td className="nowrap" style={{ padding: "6px 6px 6px 10px" }}>
                            {/* Up/down swap with the neighbour shown here; the order is shared by every menu. */}
                            <IconButton title="Move up" icon="arrowUp" disabled={!i} onClick={() => onMove(p, all.indexOf(rows[i - 1]))} />
                            <IconButton title="Move down" icon="arrowDown" disabled={i === rows.length - 1} onClick={() => onMove(p, all.indexOf(rows[i + 1]))} />
                        </td>
                    )}
                    <td style={{ minWidth: 180 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                            <Emoji value={p.emoji} />
                            <div style={{ minWidth: 0 }}>
                                <div style={{ fontWeight: 500 }}>{p.name}</div>
                                {p.description && <div className="cell-sub">{p.description}</div>}
                            </div>
                        </div>
                    </td>
                    <td className="nowrap">{p.sellerId ? sellerName(p.sellerId) : <span style={{ color: "var(--text-dim)" }}>—</span>}</td>
                    <td className="mono" style={{ fontSize: 12 }}>
                        {p.suffix}
                    </td>
                    {scope === ALL && (
                        <td style={{ fontSize: 12 }}>
                            {p.services.length ? p.services.map(label).join(", ") : <span style={{ color: "var(--warning)" }}>none</span>}
                        </td>
                    )}
                    <td>
                        <Toggle checked={p.enabled} disabled={!canEdit} onChange={(v) => onToggle(p, v)} />
                    </td>
                    {canEdit && (
                        <td className="actions">
                            {scope === ALL ? (
                                <Link to="/products" className="btn-ghost btn-icon btn-sm" title="Edit on the Products page" style={{ border: "none" }}>
                                    <Icon name="externalLink" size={14} />
                                </Link>
                            ) : (
                                <IconButton title="Take it out of this menu" icon="x" onClick={() => onTakeOut(p)} />
                            )}
                        </td>
                    )}
                </tr>
            ))}
        </DataTable>
    );
}

// ── Automatic replies of one service ─────────────────────────────────────────

function ReplyRows({ service, rows, canEdit, onEdit, onToggle }) {
    return (
        <DataTable columns={["Product", "Reply", "On", ...(canEdit ? [""] : [])]}>
            {rows.map((p) => {
                const reply = service.replies?.[p.id];
                return (
                    <tr key={p.id} style={{ opacity: p.enabled ? 1 : 0.55 }}>
                        <td style={{ minWidth: 110 }}>
                            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                                <Emoji value={p.emoji} />
                                <div style={{ minWidth: 0 }}>
                                    <div style={{ fontWeight: 500 }}>{p.label}</div>
                                    {!p.enabled && <div className="cell-sub">Hidden in the menu</div>}
                                </div>
                            </div>
                        </td>
                        <td style={{ minWidth: 120, whiteSpace: "pre-wrap", overflowWrap: "anywhere", opacity: reply && !reply.enabled ? 0.55 : 1 }}>
                            {reply ? reply.text : <span style={{ color: "var(--text-dim)" }}>—</span>}
                        </td>
                        <td>
                            <Toggle checked={!!reply?.enabled} disabled={!canEdit || !reply} onChange={(v) => onToggle(p, v)} />
                        </td>
                        {canEdit && (
                            <td className="actions">
                                <IconButton title={reply ? "Edit the reply" : "Write a reply"} icon={reply ? "pencil" : "plus"} onClick={() => onEdit(p)} />
                            </td>
                        )}
                    </tr>
                );
            })}
        </DataTable>
    );
}

// ── Page ─────────────────────────────────────────────────────────────────────

export default function TicketMenusPage() {
    const { canEdit } = usePageAccess("ticketMenus");
    const [data, setData] = useState(null);
    const [error, setError] = useState("");
    const [selected, setSelected] = useState(null); // service key | ALL
    const [tab, setTab] = useState("products");
    const [modal, setModal] = useState(null); // { kind, item? }
    const [saving, setSaving] = useState(false);
    const [confirm, setConfirm] = useState(null); // { title, message, confirmText, run }

    const load = useCallback(async () => {
        try {
            const { data } = await api.get("/ticket-menus");
            setData(data);
            setError("");
        } catch (err) {
            setError(errMsg(err, "Could not load the ticket menus"));
        }
    }, []);

    useEffect(() => {
        load();
        const t = setInterval(load, 20_000);
        return () => clearInterval(t);
    }, [load]);

    const services = data?.services || [];
    const products = data?.products || [];
    const sellers = data?.sellers || [];
    useEffect(() => {
        if (!data) return;
        if (selected !== ALL && !services.some((s) => s.key === selected)) setSelected(services[0]?.key || ALL);
    }, [data]); // eslint-disable-line react-hooks/exhaustive-deps

    const service = services.find((s) => s.key === selected) || null;
    const rows = selected === ALL ? products : products.filter((p) => p.services.includes(selected));
    const shown = rows.filter((p) => p.enabled);

    /** Run a change, reload, close the modal; errors stay in an alert. */
    const run = async (fn, { close = true } = {}) => {
        setSaving(true);
        try {
            await fn();
            await load();
            if (close) setModal(null);
        } catch (err) {
            alert(errMsg(err, "Could not save"));
        } finally {
            setSaving(false);
        }
    };

    const saveService = (f) =>
        run(async () => {
            if (modal.item) await api.put(`/ticket-menus/services/${modal.item.key}`, f);
            else {
                await api.post("/ticket-menus/services", f);
                setSelected(f.key.trim().toLowerCase());
            }
        });
    // Composition only — products are created on the Products page.
    const toggleProduct = (p, enabled) => run(() => api.put(`/ticket-menus/products/${p.id}/menus`, { enabled }), { close: false });
    const moveProduct = (p, position) => run(() => api.post(`/ticket-menus/products/${p.id}/move`, { position }), { close: false });
    const moveService = (s, position) => run(() => api.post(`/ticket-menus/services/${s.key}/move`, { position }), { close: false });
    const setMenus = (p, servicesList) => run(() => api.put(`/ticket-menus/products/${p.id}/menus`, { services: servicesList }), { close: false });
    const addExisting = (id) => {
        const p = products.find((x) => x.id === id);
        if (p) setMenus(p, [...p.services, selected]);
    };

    const saveReply = (productId, body, opts) => run(() => api.put(`/ticket-menus/services/${modal?.service?.key || service.key}/replies/${productId}`, body), opts);
    const replyRows = service
        ? [
              ...rows.map((p) => ({ id: p.id, label: p.name, emoji: p.emoji, enabled: p.enabled })),
              { id: OTHER, label: data.other.label, emoji: data.other.emoji, enabled: data.other.enabled },
          ]
        : [];
    const repliesOn = replyRows.filter((p) => service.replies?.[p.id]?.enabled).length;

    const askTakeOut = (p) =>
        setConfirm({
            title: `Take "${p.name}" out of ${service?.label}?`,
            message:
                p.services.length <= 1
                    ? "It will be in no menu. The product stays — manage or delete it on the Products page."
                    : `It stays in ${p.services.filter((k) => k !== selected).length} other menu(s).`,
            confirmText: "Take out",
            run: () => api.put(`/ticket-menus/products/${p.id}/menus`, { services: p.services.filter((k) => k !== selected) }),
        });

    const previewOptions = service
        ? [
              ...shown.map((p) => ({ label: p.name, description: p.description, emoji: p.emoji })),
              ...(data.other.enabled ? [{ label: data.other.label, description: data.other.description, emoji: data.other.emoji }] : []),
          ]
        : [];

    return (
        <div className="fade-in page" style={{ maxWidth: 1400, display: "flex", flexDirection: "column", gap: 18 }}>
            <PageHeader
                title="Ticket Menus"
                description={<>A new ArnTo-Shop ticket asks for a service, then a product. <code className="mono">/menu</code> edits the same menus.</>}
                actions={canEdit && (
                    <>
                        <button className="btn-ghost" disabled={!data} onClick={() => setModal({ kind: "other" })}>
                            <Icon name="settings" /> "Other"
                        </button>
                        <button className="btn-primary" disabled={!data} onClick={() => setModal({ kind: "service" })}>
                            <Icon name="plus" /> New service
                        </button>
                    </>
                )}
            />

            {error && <Notice tone="danger">{error}</Notice>}
            {data && !data.imported && (
                <Notice>
                    ArnTo-Shop has not brought its current menus over yet — update the bot (Pull &amp; Update) and restart it; on start it copies its services and
                    products here. Until then tickets use the bot's own menus.
                </Notice>
            )}
            {data?.imported && (
                <div style={{ fontSize: 12, color: "var(--text-dim)", marginTop: -10 }}>
                    Used by {data.ownerName || data.owner}. Products are managed on the <Link to="/products">Products</Link> page.
                </div>
            )}

            {!data ? (
                <p style={{ color: "var(--text-muted)", fontSize: 13 }}>Loading…</p>
            ) : (
                <div className="grid-1-mobile" style={{ display: "grid", gridTemplateColumns: "minmax(240px, 300px) minmax(0, 1fr)", gap: 16, alignItems: "start" }}>
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                        {services.map((s, i) => (
                            <div
                                key={s.key}
                                className={`select-card${s.key === selected ? " active" : ""}${s.enabled ? "" : " off"}`}
                                onClick={() => setSelected(s.key)}
                            >
                                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                                    <Emoji value={s.emoji} />
                                    <div style={{ minWidth: 0, flex: 1 }}>
                                        <div style={{ fontWeight: 500, fontSize: 14, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.label}</div>
                                        <div style={{ fontSize: 11, color: s.products > data.limit ? "var(--danger)" : "var(--text-dim)" }}>
                                            <span className="mono">{s.key}</span> · {s.products} product{s.products === 1 ? "" : "s"}
                                        </div>
                                    </div>
                                    {canEdit && (
                                        <div style={{ display: "flex", flexDirection: "column" }} onClick={(e) => e.stopPropagation()}>
                                            <IconButton title="Move up" icon="chevronUp" disabled={!i} onClick={() => moveService(s, i - 1)} />
                                            <IconButton title="Move down" icon="chevronDown" disabled={i === services.length - 1} onClick={() => moveService(s, i + 1)} />
                                        </div>
                                    )}
                                    <Toggle
                                        checked={s.enabled}
                                        disabled={!canEdit}
                                        title={s.enabled ? "Shown — turn off to hide it" : "Hidden"}
                                        onChange={(v) => run(() => api.put(`/ticket-menus/services/${s.key}`, { enabled: v }), { close: false })}
                                    />
                                </div>
                            </div>
                        ))}
                        {!services.length && (
                            <EmptyState compact icon="menus" title="No services yet" />
                        )}
                        <div className={`select-card${selected === ALL ? " active" : ""}`} onClick={() => setSelected(ALL)} style={{ fontSize: 13 }}>
                            <span style={{ fontWeight: 500 }}>All products</span> <span style={{ color: "var(--text-dim)" }}>· {products.length}</span>
                            {products.some((p) => !p.services.length) && <div style={{ fontSize: 11, color: "var(--warning)" }}>Some are in no menu</div>}
                        </div>
                    </div>

                    <div className="card" style={{ padding: 18, minWidth: 0, display: "flex", flexDirection: "column", gap: 14 }}>
                        {selected === ALL ? (
                            <>
                                <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                                    <h2 style={{ fontSize: 16, fontWeight: 600, margin: 0 }}>All products</h2>
                                    <Link to="/products" className="btn-ghost btn-sm" style={{ marginLeft: "auto" }}>
                                        <Icon name="tag" size={14} /> Manage products
                                    </Link>
                                </div>
                                <ProductRows
                                    rows={products}
                                    all={products}
                                    services={services}
                                    sellers={sellers}
                                    scope={ALL}
                                    canEdit={canEdit}
                                    onToggle={toggleProduct}
                                    onMove={moveProduct}
                                    onTakeOut={askTakeOut}
                                />
                            </>
                        ) : service ? (
                            <>
                                <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                                    <Emoji value={service.emoji} size={22} />
                                    <h2 style={{ fontSize: 16, fontWeight: 600, margin: 0 }}>{service.label}</h2>
                                    <div className="tab-bar" style={{ marginLeft: "auto" }}>
                                        {[
                                            ["products", `Products (${rows.length})`],
                                            ["replies", `Auto replies (${repliesOn})`],
                                            ["preview", "Preview"],
                                        ].map(([id, label]) => (
                                            <button key={id} className={`tab-item ${tab === id ? "active" : ""}`} onClick={() => setTab(id)}>
                                                {label}
                                            </button>
                                        ))}
                                    </div>
                                    {canEdit && <button className="btn-ghost" onClick={() => setModal({ kind: "service", item: service })}>
                                        <Icon name="pencil" /> Edit service
                                    </button>}
                                    {canEdit && <button
                                        className="btn-danger"
                                        onClick={() =>
                                            setConfirm({
                                                title: `Delete the service "${service.label}"?`,
                                                message: "It leaves the first menu. Its products stay (see All products) and keep their other menus.",
                                                confirmText: "Delete",
                                                run: () => api.delete(`/ticket-menus/services/${service.key}`),
                                            })
                                        }
                                    >
                                        Delete
                                    </button>}
                                </div>
                                <div style={{ fontSize: 12, color: "var(--text-dim)", display: "flex", gap: 14, flexWrap: "wrap" }}>
                                    <span>
                                        Moves the ticket to{" "}
                                        {service.category ? <code className="mono">{service.category}</code> : "the seller's category"}
                                    </span>
                                    {service.description && <span>“{service.description}”</span>}
                                </div>
                                {shown.length > data.limit && <Notice tone="danger">Discord menus take {data.limit} products here — turn some off.</Notice>}

                                {tab === "products" ? (
                                    <>
                                        <ProductRows
                                            rows={rows}
                                            all={products}
                                            services={services}
                                            sellers={sellers}
                                            scope={selected}
                                            canEdit={canEdit}
                                            onToggle={toggleProduct}
                                            onMove={moveProduct}
                                            onTakeOut={askTakeOut}
                                        />
                                        {canEdit && <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                                            {products.some((p) => !p.services.includes(selected)) ? (
                                                <select className="input" style={{ maxWidth: 280 }} value="" onChange={(e) => addExisting(e.target.value)}>
                                                    <option value="">Add a product to this menu…</option>
                                                    {products
                                                        .filter((p) => !p.services.includes(selected))
                                                        .map((p) => (
                                                            <option key={p.id} value={p.id}>
                                                                {p.name}
                                                            </option>
                                                        ))}
                                                </select>
                                            ) : (
                                                <span style={{ fontSize: 12, color: "var(--text-dim)" }}>Every product is already in this menu.</span>
                                            )}
                                            <Link to="/products" className="btn-ghost btn-sm">
                                                <Icon name="plus" size={14} /> New product
                                            </Link>
                                        </div>}
                                    </>
                                ) : tab === "replies" ? (
                                    <>
                                        <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                                            What the shop's own account answers in the ticket when a customer picks “{service.label}” and one of these.
                                        </div>
                                        <ReplyRows
                                            service={service}
                                            rows={replyRows}
                                            canEdit={canEdit}
                                            onEdit={(p) => setModal({ kind: "reply", service, item: p })}
                                            onToggle={(p, enabled) => saveReply(p.id, { enabled }, { close: false })}
                                        />
                                    </>
                                ) : (
                                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 16 }}>
                                        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                                            <div style={{ fontSize: 12, color: "var(--text-muted)" }}>1. Choose a service</div>
                                            <SelectPreview
                                                placeholder="Choose a service"
                                                options={services.filter((s) => s.enabled).map((s) => ({ label: s.label, description: s.description, emoji: s.emoji }))}
                                            />
                                        </div>
                                        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                                            <div style={{ fontSize: 12, color: "var(--text-muted)" }}>2. After picking “{service.label}”</div>
                                            <SelectPreview placeholder="Choose a product" options={previewOptions} />
                                        </div>
                                    </div>
                                )}
                            </>
                        ) : (
                            <EmptyState
                                compact
                                icon="menus"
                                title="No service yet"
                                description="A service is the first menu a customer sees in a new ticket."
                                action={canEdit && <button className="btn-primary" onClick={() => setModal({ kind: "service" })}><Icon name="plus" /> New service</button>}
                            />
                        )}
                    </div>
                </div>
            )}

            {modal?.kind === "service" && (
                <Modal title={modal.item ? `Edit "${modal.item.label}"` : "New service"} onClose={() => setModal(null)}>
                    <ServiceForm initial={modal.item ? { ...emptyService, ...modal.item } : emptyService} isNew={!modal.item} pingVars={data.pingVars} onSave={saveService} saving={saving} />
                </Modal>
            )}
            {modal?.kind === "reply" && (
                <Modal title="Automatic reply" onClose={() => setModal(null)} width={640}>
                    <ReplyForm
                        service={modal.service}
                        product={modal.item}
                        initial={modal.service.replies?.[modal.item.id]}
                        vars={data.replyVars}
                        limit={data.replyBytes}
                        onSave={(body) => saveReply(modal.item.id, body)}
                        saving={saving}
                    />
                </Modal>
            )}
            {modal?.kind === "other" && (
                <Modal title={'"Other" option'} onClose={() => setModal(null)} width={640}>
                    <OtherForm initial={data.other} onSave={(body) => run(() => api.put("/ticket-menus/settings", body))} saving={saving} />
                </Modal>
            )}

            {confirm && (
                <ConfirmModal
                    title={confirm.title}
                    message={confirm.message}
                    confirmText={confirm.confirmText}
                    onConfirm={() => {
                        const c = confirm;
                        setConfirm(null);
                        run(c.run, { close: false });
                    }}
                    onCancel={() => setConfirm(null)}
                />
            )}
        </div>
    );
}
