import { useCallback, useEffect, useMemo, useState } from "react";
import api from "../api/client";
import { useAuth, usePageAccess } from "../context/AuthContext";
import ConfirmModal from "../components/ConfirmModal";
import { DataTable, EmptyState, Field, Icon, Modal, Notice, PageHeader, SearchInput, StatusBadge, Toggle } from "../components/ui";

// ─────────────────────────────────────────────────────────────────────────────
//  Stock — goods kept ready (accounts, keys…) for ArnTo-assistant to DM.
//
//  Staff run /giao on the assistant (or press "Deliver" here): the panel picks a
//  random item and the assistant DMs it to the buyer. Delivered items leave the
//  stock and stay in the history; a closed DM puts the item back. Product types
//  with reminders on remind the buyer at 72/47/24 h and at expiry, like a bot's
//  renewal; a delivery can also get its own length (Days here, /giao songay),
//  reminded even if its product has none. Staff can do all but create a
//  product type with /kho on the assistant too. The logic lives in
//  server/services/stockService.js.
// ─────────────────────────────────────────────────────────────────────────────

const errMsg = (err, fallback) => err?.response?.data?.error || err?.message || fallback;
const fmtDate = (ts) => (ts ? new Date(ts).toLocaleString("en-GB", { dateStyle: "short", timeStyle: "short" }) : "—");

const slugify = (s) =>
    String(s || "")
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "")
        .replace(/[đĐ]/g, "d")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 32);

// A copy of stockService.formatItem — only for the DM preview.
const formatItem = (content, fields, separator) => {
    if (!fields.length) return { text: content };
    const byLine = content.includes("\n");
    const glue = byLine ? "\n" : separator || ":";
    const parts = content.split(glue);
    const out = fields
        .map((name, i) => ({ name, value: (i === fields.length - 1 ? parts.slice(i).join(glue) : parts[i] || "").trim() }))
        .filter((f) => f.value);
    return out.length ? { fields: out } : { text: content };
};
const parseFields = (s) =>
    String(s || "")
        .split("|")
        .map((f) => f.trim())
        .filter(Boolean);

const timeLeft = (ts) => {
    if (!ts) return null;
    const ms = ts - Date.now();
    if (ms <= 0) return { text: "Expired", color: "var(--danger)" };
    const days = Math.floor(ms / 86_400_000);
    if (days >= 1) return { text: `${days} day${days === 1 ? "" : "s"} left`, color: days <= 3 ? "var(--warning)" : "var(--success)" };
    return { text: `${Math.ceil(ms / 3_600_000)} h left`, color: "var(--danger)" };
};

// ── Building blocks ──────────────────────────────────────────────────────────

function Secret({ text, shown, onToggle }) {
    return (
        <span
            className="mono"
            onClick={onToggle}
            title={shown ? "Click to hide" : "Click to show"}
            style={{ cursor: "pointer", whiteSpace: "pre-wrap", wordBreak: "break-all", fontSize: 12, color: shown ? "var(--text)" : "var(--text-dim)" }}
        >
            {shown ? text : "••••••••••••"}
        </span>
    );
}

// ── Product settings (create + edit) ─────────────────────────────────────────

const emptyDraft = { name: "", code: "", enabled: true, title: "", message: "", image: "", fields: "", separator: ":", multiline: false, reminders: { enabled: false, days: 30 } };
const toDraft = (p) => ({ ...p, image: p.image || "", fields: (p.fields || []).join(" | "), reminders: { ...p.reminders } });
const isImageUrl = (s) => /^https?:\/\/\S+$/i.test(String(s || "").trim());
const fromDraft = (d) => ({ ...d, fields: parseFields(d.fields), reminders: { enabled: d.reminders.enabled, days: Number(d.reminders.days) } });

function ProductForm({ initial, defaultMessage, isNew, onSave, saving }) {
    const [d, setD] = useState(initial);
    const [codeTouched, setCodeTouched] = useState(!isNew);
    const [sample, setSample] = useState("");
    const [brokenImage, setBrokenImage] = useState(""); // the URL that failed to load
    useEffect(() => setD(initial), [initial]);
    const set = (patch) => setD((cur) => ({ ...cur, ...patch }));

    const fields = parseFields(d.fields);
    const preview = sample.trim() ? formatItem(sample.trim(), fields, d.separator) : null;
    const image = d.image.trim();
    const showImage = isImageUrl(image) && brokenImage !== image;

    return (
        <form
            onSubmit={(e) => {
                e.preventDefault();
                onSave(fromDraft(d));
            }}
            style={{ display: "flex", flexDirection: "column", gap: 14 }}
        >
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12 }}>
                <Field label="Product name">
                    <input
                        className="input"
                        value={d.name}
                        maxLength={100}
                        placeholder="Nitro Boost 1 month"
                        onChange={(e) => set({ name: e.target.value, ...(codeTouched ? {} : { code: slugify(e.target.value) }) })}
                    />
                </Field>
                <Field label="Code (used in /giao)" hint="a-z, 0-9, - and _">
                    <input
                        className="input mono"
                        value={d.code}
                        maxLength={32}
                        placeholder="nitro-1m"
                        onChange={(e) => {
                            setCodeTouched(true);
                            set({ code: e.target.value.toLowerCase() });
                        }}
                    />
                </Field>
            </div>

            <Field label="DM title" hint="Empty = the product name">
                <input className="input" value={d.title} maxLength={256} placeholder={d.name || "Product name"} onChange={(e) => set({ title: e.target.value })} />
            </Field>
            <Field label="DM message" hint="Empty = the default thank-you note. Discord markdown, <#channel> and <@user> work.">
                <textarea className="input" rows={3} value={d.message} maxLength={2000} placeholder={defaultMessage} onChange={(e) => set({ message: e.target.value })} style={{ resize: "vertical", fontSize: 13, lineHeight: 1.5 }} />
            </Field>
            <Field label="Guide image URL (optional)" hint="A direct link to a GIF, PNG or JPG, e.g. how to use the goods. Shown at the bottom of the DM.">
                <input className="input mono" value={d.image} maxLength={2000} placeholder="https://…/guide.gif" onChange={(e) => set({ image: e.target.value })} />
            </Field>
            {image && !isImageUrl(image) && <Notice tone="warning">The link must start with http:// or https://.</Notice>}
            {isImageUrl(image) && brokenImage === image && (
                <Notice tone="warning">This image could not be loaded — check that the link opens the image itself, not a page around it.</Notice>
            )}
            {showImage && (
                <img
                    src={image}
                    alt="Guide image"
                    onError={() => setBrokenImage(image)}
                    style={{ maxWidth: "100%", maxHeight: 220, alignSelf: "flex-start", borderRadius: 6, border: "1px solid var(--border)" }}
                />
            )}

            <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 3fr) minmax(90px, 1fr)", gap: 12 }}>
                <Field label="Field labels (optional)" hint="Separated by |. With labels each item is split into fields; without, it is sent as-is.">
                    <input className="input" value={d.fields} placeholder="Gmail | Password | Hash" onChange={(e) => set({ fields: e.target.value })} />
                </Field>
                <Field label="Separator" hint="Single-line items">
                    <input className="input mono" value={d.separator} maxLength={5} onChange={(e) => set({ separator: e.target.value })} />
                </Field>
            </div>

            <label style={{ display: "flex", alignItems: "center", gap: 10, fontSize: 13, cursor: "pointer" }}>
                <Toggle checked={d.multiline} onChange={(v) => set({ multiline: v })} />
                <span>
                    Multi-line items
                    <span style={{ display: "block", fontSize: 11, color: "var(--text-dim)" }}>
                        When adding stock, items are separated by a blank line. With field labels, each line is one field.
                    </span>
                </span>
            </label>

            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", fontSize: 13 }}>
                <Toggle checked={d.reminders.enabled} onChange={(v) => set({ reminders: { ...d.reminders, enabled: v } })} />
                <span>Remind of expiry after</span>
                <input
                    className="input"
                    type="number"
                    min={1}
                    max={3650}
                    value={d.reminders.days}
                    disabled={!d.reminders.enabled}
                    onChange={(e) => set({ reminders: { ...d.reminders, days: e.target.value } })}
                    style={{ width: 90 }}
                />
                <span>days from delivery</span>
                <span style={{ flexBasis: "100%", fontSize: 11, color: "var(--text-dim)" }}>
                    The buyer is reminded 72, 47 and 24 hours before expiry and at expiry — by DM (ArnTo-Auto) and a ping in the alert channel, like a bot's renewal reminder.
                </span>
            </div>

            <Field label="Preview with a sample item">
                <textarea className="input mono" rows={d.multiline ? 3 : 1} value={sample} placeholder={d.multiline ? "user\npass" : "mail@gmail.com:matkhau:hash"} onChange={(e) => setSample(e.target.value)} style={{ resize: "vertical", fontSize: 12 }} />
            </Field>
            {preview && (
                <div style={{ borderLeft: "4px solid var(--accent)", background: "var(--bg-input)", borderRadius: 6, padding: "10px 14px", fontSize: 13 }}>
                    <div style={{ fontWeight: 600, marginBottom: 6 }}>{d.title || d.name || "Product name"}</div>
                    <div style={{ color: "var(--text-muted)", whiteSpace: "pre-wrap", marginBottom: 8, fontSize: 12 }}>{d.message || defaultMessage}</div>
                    {preview.fields ? (
                        <div style={{ display: "flex", flexWrap: "wrap", gap: "8px 24px" }}>
                            {preview.fields.map((f) => (
                                <div key={f.name}>
                                    <div style={{ fontSize: 12, fontWeight: 600 }}>{f.name}:</div>
                                    <div className="mono" style={{ fontSize: 12, whiteSpace: "pre-wrap" }}>{f.value}</div>
                                </div>
                            ))}
                        </div>
                    ) : (
                        <pre className="mono" style={{ margin: 0, fontSize: 12, whiteSpace: "pre-wrap" }}>{preview.text}</pre>
                    )}
                    {showImage && <img src={image} alt="" style={{ display: "block", maxWidth: "100%", maxHeight: 300, marginTop: 10, borderRadius: 4 }} />}
                </div>
            )}

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button type="submit" className="btn-primary" disabled={saving || !d.name.trim() || !d.code.trim()} style={{ padding: "8px 18px" }}>
                    {saving ? "Saving…" : isNew ? "Create product" : "Save"}
                </button>
            </div>
        </form>
    );
}

// ── Stock tab ────────────────────────────────────────────────────────────────

// Without "See the goods" (stock.items) the server sends no item content: the
// list is then how many there are, when they came in and their state.
function StockTab({ product, onChanged }) {
    const { canEdit } = usePageAccess("stock");
    const { has } = useAuth();
    const seesGoods = has("stock.items");
    const [items, setItems] = useState([]);
    const [loading, setLoading] = useState(true);
    const [text, setText] = useState("");
    const [allowDup, setAllowDup] = useState(false);
    const [adding, setAdding] = useState(false);
    const [msg, setMsg] = useState(null);
    const [showAll, setShowAll] = useState(false);
    const [shown, setShown] = useState(() => new Set());
    const [search, setSearch] = useState("");
    const [confirm, setConfirm] = useState(null); // { kind: "one", item } | { kind: "all" }
    const [limit, setLimit] = useState(100);

    const load = useCallback(async () => {
        try {
            const { data } = await api.get(`/stock/products/${product.id}/items`);
            setItems(data.items || []);
        } catch (err) {
            setMsg({ tone: "danger", text: errMsg(err, "Could not load the stock") });
        } finally {
            setLoading(false);
        }
    }, [product.id]);

    useEffect(() => {
        setLoading(true);
        setShown(new Set());
        setLimit(100);
    }, [product.id]);

    // Reload when the counts change too — an item was just delivered with /giao.
    useEffect(() => {
        load();
    }, [load, product.counts.available, product.counts.reserved]);

    const add = async () => {
        setAdding(true);
        setMsg(null);
        try {
            const { data } = await api.post(`/stock/products/${product.id}/items`, { text, allowDuplicates: allowDup });
            setMsg({ tone: "success", text: `Added ${data.added} item(s)${data.duplicates ? `, skipped ${data.duplicates} duplicate(s)` : ""}.` });
            setText("");
            await load();
            onChanged();
        } catch (err) {
            setMsg({ tone: "danger", text: errMsg(err, "Could not add the items") });
        } finally {
            setAdding(false);
        }
    };

    const doDelete = async () => {
        const c = confirm;
        setConfirm(null);
        try {
            if (c.kind === "all") await api.delete(`/stock/products/${product.id}/items`);
            else await api.delete(`/stock/products/${product.id}/items/${c.item.id}`);
            await load();
            onChanged();
        } catch (err) {
            setMsg({ tone: "danger", text: errMsg(err, "Could not delete") });
        }
    };

    const toggleShown = (id) =>
        setShown((cur) => {
            const next = new Set(cur);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });

    const pending = useMemo(() => (product.multiline ? text.split(/\n[ \t]*\n/) : text.split("\n")).filter((s) => s.trim()).length, [text, product.multiline]);
    const q = search.trim().toLowerCase();
    const visible = q && seesGoods ? items.filter((i) => String(i.content || "").toLowerCase().includes(q)) : items;

    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            {canEdit && <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <Field
                    label="Add stock"
                    hint={product.multiline ? "An item may span several lines — separate items with a blank line." : "One item per line."}
                >
                    <textarea
                        className="input mono"
                        rows={5}
                        value={text}
                        spellCheck={false}
                        onChange={(e) => setText(e.target.value)}
                        placeholder={product.multiline ? "user1\npass1\n\nuser2\npass2" : "mail1@gmail.com:pass1\nmail2@gmail.com:pass2"}
                        style={{ resize: "vertical", fontSize: 12, lineHeight: 1.6, whiteSpace: "pre", overflowX: "auto" }}
                    />
                </Field>
                <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                    <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--text-muted)", cursor: "pointer" }}>
                        <input type="checkbox" checked={allowDup} onChange={(e) => setAllowDup(e.target.checked)} />
                        Allow duplicates (by default an item already in stock or delivered is skipped)
                    </label>
                    <button className="btn-primary" style={{ marginLeft: "auto", padding: "7px 16px" }} disabled={adding || !pending} onClick={add}>
                        {adding ? "Adding…" : `Add ${pending || ""} item${pending === 1 ? "" : "s"}`}
                    </button>
                </div>
                {msg && <Notice tone={msg.tone}>{msg.text}</Notice>}
            </div>}

            <div className="toolbar">
                {seesGoods && (
                    <>
                        <SearchInput value={search} onChange={setSearch} placeholder="Search the stock…" style={{ flex: "1 1 200px", maxWidth: 300 }} />
                        <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--text-muted)", cursor: "pointer" }}>
                            <Toggle checked={showAll} onChange={setShowAll} /> Show contents
                        </label>
                    </>
                )}
                <span className="toolbar-count">
                    {visible.length} / {items.length} items
                </span>
                {canEdit && (
                    <button className="btn-ghost btn-sm is-danger" disabled={!product.counts.available} onClick={() => setConfirm({ kind: "all" })}>
                        <Icon name="trash" size={14} /> Delete all
                    </button>
                )}
            </div>

            {loading ? (
                <p style={{ color: "var(--text-muted)", fontSize: 13 }}>Loading…</p>
            ) : !items.length ? (
                <EmptyState compact icon="stock" title="The stock is empty" description={canEdit ? "Paste items in the box above." : undefined} />
            ) : (
                <>
                    <DataTable minWidth={seesGoods ? 520 : 360} columns={seesGoods ? ["#", "Content", "Added", "Status", ""] : ["#", "Added", "Status", ""]}>
                        {visible.slice(0, limit).map((i) => (
                            <tr key={i.id}>
                                <td className="mono top" style={{ color: "var(--text-dim)", fontSize: 11 }}>{i.id}</td>
                                {seesGoods && (
                                    <td className="top" style={{ maxWidth: 420 }}>
                                        <Secret text={i.content} shown={showAll || shown.has(i.id)} onToggle={() => toggleShown(i.id)} />
                                    </td>
                                )}
                                <td className="muted top">{fmtDate(i.addedAt)}</td>
                                <td className="top">
                                    {i.status === "reserved" ? <StatusBadge tone="warning">Delivering</StatusBadge> : <StatusBadge tone="success">Available</StatusBadge>}
                                </td>
                                <td className="actions top">
                                    {canEdit && i.status === "available" && (
                                        <button className="btn-ghost btn-sm is-danger" onClick={() => setConfirm({ kind: "one", item: i })}>
                                            Delete
                                        </button>
                                    )}
                                </td>
                            </tr>
                        ))}
                    </DataTable>
                    {visible.length > limit && (
                        <div style={{ textAlign: "center" }}>
                            <button className="btn-ghost btn-sm" onClick={() => setLimit((n) => n + 200)}>
                                Show more ({visible.length - limit})
                            </button>
                        </div>
                    )}
                </>
            )}

            {confirm && (
                <ConfirmModal
                    title={confirm.kind === "all" ? `Delete all stock of "${product.name}"?` : "Delete this item?"}
                    message={
                        confirm.kind === "all"
                            ? `${product.counts.available} undelivered item(s) will be deleted. The delivery history stays.`
                            : "The item will be removed from the stock. This cannot be undone."
                    }
                    confirmText="Delete"
                    onConfirm={doDelete}
                    onCancel={() => setConfirm(null)}
                />
            )}
        </div>
    );
}

// ── History tab ──────────────────────────────────────────────────────────────

function HistoryTab({ product, refreshKey }) {
    const { canEdit } = usePageAccess("stock");
    const [rows, setRows] = useState([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [search, setSearch] = useState("");
    const [shown, setShown] = useState(() => new Set());
    const [extend, setExtend] = useState(null); // delivery
    const [days, setDays] = useState(30);
    const [busy, setBusy] = useState(null);

    const load = useCallback(async () => {
        try {
            const { data } = await api.get("/stock/deliveries", { params: { productId: product.id } });
            setRows(data.deliveries || []);
            setError("");
        } catch (err) {
            setError(errMsg(err, "Could not load the history"));
        } finally {
            setLoading(false);
        }
    }, [product.id]);

    useEffect(() => {
        setLoading(true);
        load();
    }, [load, refreshKey]);

    const act = async (id, fn) => {
        setBusy(id);
        try {
            const { data } = await fn();
            setRows((cur) => cur.map((r) => (r.id === id ? { ...r, ...data } : r)));
        } catch (err) {
            alert(errMsg(err, "Action failed"));
        } finally {
            setBusy(null);
        }
    };

    const doExtend = async () => {
        const d = extend;
        setExtend(null);
        await act(d.id, () => api.post(`/stock/deliveries/${d.id}/extend`, { days: Number(days) }));
    };

    const q = search.trim().toLowerCase();
    const visible = q
        ? rows.filter((r) => [r.id, r.buyerId, r.buyerTag, r.staffTag].some((v) => String(v || "").toLowerCase().includes(q)))
        : rows;

    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div className="toolbar">
                <SearchInput value={search} onChange={setSearch} placeholder="Search delivery ID, buyer, staff…" style={{ flex: "1 1 200px", maxWidth: 320 }} />
                <span className="toolbar-count">
                    {visible.length} / {rows.length} deliveries
                </span>
            </div>
            {error && <Notice tone="danger">{error}</Notice>}
            {loading ? (
                <p style={{ color: "var(--text-muted)", fontSize: 13 }}>Loading…</p>
            ) : !rows.length ? (
                <EmptyState compact icon="send" title="Nothing delivered yet" description="Deliveries made with /giao or the Deliver button show up here." />
            ) : (
                <DataTable minWidth={820} columns={["ID", "Buyer", "Delivered by", "Delivered", "Expires", "Content", "Remind", ""]}>
                    {visible.map((r) => {
                        const left = timeLeft(r.expiresAt);
                        return (
                            <tr key={r.id}>
                                <td className="mono nowrap top">{r.id}</td>
                                <td className="nowrap top">
                                    <div>{r.buyerTag || "—"}</div>
                                    <div className="mono cell-sub">{r.buyerId}</div>
                                </td>
                                <td className="nowrap top" style={{ fontSize: 12 }}>
                                    {r.staffTag || "—"}
                                    <div className="cell-sub">{r.via === "discord" ? "/giao" : "Panel"}</div>
                                </td>
                                <td className="muted top">
                                    {r.status === "pending" ? <StatusBadge tone="warning">Delivering…</StatusBadge> : fmtDate(r.deliveredAt)}
                                </td>
                                <td className="nowrap top" style={{ fontSize: 12 }}>
                                    {r.expiresAt ? (
                                        <>
                                            <div>{fmtDate(r.expiresAt)}</div>
                                            <div className="cell-sub" style={{ color: left.color }}>{left.text}</div>
                                        </>
                                    ) : (
                                        <span style={{ color: "var(--text-dim)" }}>None</span>
                                    )}
                                </td>
                                <td className="top" style={{ maxWidth: 280 }}>
                                    {r.content != null && (
                                        <Secret
                                            text={r.content}
                                            shown={shown.has(r.id)}
                                            onToggle={() =>
                                                setShown((cur) => {
                                                    const next = new Set(cur);
                                                    if (next.has(r.id)) next.delete(r.id);
                                                    else next.add(r.id);
                                                    return next;
                                                })
                                            }
                                        />
                                    )}
                                </td>
                                <td className="top">
                                    {r.expiresAt && r.status === "delivered" && (
                                        <Toggle
                                            checked={r.reminders}
                                            disabled={!canEdit || busy === r.id || !(r.ownExpiry || product.reminders.enabled)}
                                            title={r.ownExpiry || product.reminders.enabled ? "Expiry reminders for this delivery" : "Expiry reminders are off for this product"}
                                            onChange={(v) => act(r.id, () => api.post(`/stock/deliveries/${r.id}/reminders`, { enabled: v }))}
                                        />
                                    )}
                                </td>
                                <td className="actions top">
                                    {canEdit && r.status === "delivered" && (
                                        <button
                                            className="btn-ghost btn-sm"
                                            disabled={busy === r.id}
                                            onClick={() => {
                                                setDays(product.reminders.days || 30);
                                                setExtend(r);
                                            }}
                                        >
                                            Extend
                                        </button>
                                    )}
                                </td>
                            </tr>
                        );
                    })}
                </DataTable>
            )}

            {extend && (
                <Modal title={`Extend delivery ${extend.id}`} onClose={() => setExtend(null)} width={400}>
                    <p style={{ fontSize: 13, color: "var(--text-muted)", margin: "0 0 14px", lineHeight: 1.6 }}>
                        Adds days to the current expiry (or counts from now if it has passed). The reminder milestones start over.
                    </p>
                    <Field label="Days">
                        <input className="input" type="number" min={1} max={3650} value={days} onChange={(e) => setDays(e.target.value)} autoFocus />
                    </Field>
                    <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 16 }}>
                        <button className="btn-ghost" onClick={() => setExtend(null)}>Cancel</button>
                        <button className="btn-primary" disabled={!(Number(days) >= 1)} onClick={doExtend}>Extend</button>
                    </div>
                </Modal>
            )}
        </div>
    );
}

// ── Deliver from the panel ───────────────────────────────────────────────────

const REASONS = {
    dm_blocked: "The buyer has DMs closed — the item went back to stock. Ask them to open DMs, then deliver again.",
    unknown_user: "ArnTo-assistant could not find this user — the item went back to stock.",
    stale: "ArnTo-assistant got the command too late and did not deliver — the item went back to stock.",
};

function DeliverModal({ products, initialId, onClose, onDone }) {
    const [productId, setProductId] = useState(initialId || products[0]?.id || "");
    const [buyerId, setBuyerId] = useState("");
    const [days, setDays] = useState(""); // "" = as the product says
    const [busy, setBusy] = useState(false);
    const [result, setResult] = useState(null);
    const product = products.find((p) => p.id === productId);
    const daysOk = days === "" || (Number.isInteger(Number(days)) && Number(days) >= 1 && Number(days) <= 3650);

    const submit = async (e) => {
        e.preventDefault();
        setBusy(true);
        setResult(null);
        try {
            const body = { productId, buyerId: buyerId.trim(), ...(days !== "" && { days: Number(days) }) };
            const { data } = await api.post("/stock/deliver", body, { timeout: 70_000 });
            const until = data.expiresAt ? ` Expires ${fmtDate(data.expiresAt)}.` : "";
            setResult(
                data.delivered
                    ? { tone: "success", text: `Delivered "${data.product}" — ID ${data.deliveryId}. ${data.remaining} item(s) left in stock.${until}`, item: data.item }
                    : { tone: "warning", text: REASONS[data.reason] || `Not delivered (${data.reason}) — the item went back to stock.` },
            );
            onDone();
        } catch (err) {
            setResult({ tone: "danger", text: errMsg(err, "Could not deliver") });
        } finally {
            setBusy(false);
        }
    };

    return (
        <Modal title="Deliver" onClose={onClose} width={440}>
            <form onSubmit={submit} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                <Field label="Product">
                    <select className="input" value={productId} onChange={(e) => setProductId(e.target.value)}>
                        {products.map((p) => (
                            <option key={p.id} value={p.id} disabled={!p.enabled}>
                                {p.name} — {p.counts.available} left
                                {p.enabled ? "" : " (off)"}
                            </option>
                        ))}
                    </select>
                </Field>
                <Field label="Buyer's Discord ID" hint="ArnTo-assistant DMs one random item to this user.">
                    <input className="input mono" value={buyerId} onChange={(e) => setBuyerId(e.target.value)} placeholder="871329074046435338" autoFocus />
                </Field>
                <Field
                    label="Days of use"
                    hint={
                        product?.reminders?.enabled
                            ? `Empty: the product's ${product.reminders.days} days. A number gives this delivery its own length, with reminders.`
                            : "Empty: no expiry (this product has no reminders). A number gives this delivery an expiry, with reminders."
                    }
                >
                    <input
                        className="input"
                        type="number"
                        min={1}
                        max={3650}
                        value={days}
                        onChange={(e) => setDays(e.target.value)}
                        placeholder={product?.reminders?.enabled ? String(product.reminders.days) : "No expiry"}
                    />
                </Field>
                {result && (
                    <Notice tone={result.tone}>
                        {result.text}
                        {result.item != null && (
                            <>
                                <div style={{ marginTop: 8, fontSize: 12, opacity: 0.85 }}>Item sent:</div>
                                <pre className="mono" style={{ margin: "4px 0 0", whiteSpace: "pre-wrap", wordBreak: "break-all", fontSize: 12, color: "var(--text)" }}>
                                    {result.item}
                                </pre>
                            </>
                        )}
                    </Notice>
                )}
                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                    <button type="button" className="btn-ghost" onClick={onClose}>Close</button>
                    <button type="submit" className="btn-primary" disabled={busy || !product?.enabled || !product?.counts.available || !daysOk || !/^\d{17,20}$/.test(buyerId.trim())}>
                        {busy ? "Delivering…" : "Deliver"}
                    </button>
                </div>
            </form>
        </Modal>
    );
}

// ── Page ─────────────────────────────────────────────────────────────────────

export default function StockPage() {
    const { canEdit } = usePageAccess("stock");
    const [products, setProducts] = useState([]);
    const [defaultMessage, setDefaultMessage] = useState("");
    const [status, setStatus] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [selectedId, setSelectedId] = useState(null);
    const [tab, setTab] = useState("stock");
    const [creating, setCreating] = useState(false);
    const [deliverFor, setDeliverFor] = useState(null); // product id | "" | null
    const [saving, setSaving] = useState(false);
    const [saveMsg, setSaveMsg] = useState(null);
    const [confirmDelete, setConfirmDelete] = useState(false);
    const [historyKey, setHistoryKey] = useState(0);

    const load = useCallback(async () => {
        try {
            const [p, s] = await Promise.all([api.get("/stock/products"), api.get("/stock/status")]);
            setProducts(p.data.products || []);
            setDefaultMessage(p.data.defaultMessage || "");
            setStatus(s.data);
            setError("");
        } catch (err) {
            setError(errMsg(err, "Could not load the stock"));
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        load();
        const t = setInterval(load, 15_000);
        return () => clearInterval(t);
    }, [load]);

    useEffect(() => {
        if (!products.length) setSelectedId(null);
        else if (!products.some((p) => p.id === selectedId)) setSelectedId(products[0].id);
    }, [products, selectedId]);

    const selected = products.find((p) => p.id === selectedId) || null;
    const selectedDraft = useMemo(() => (selected ? toDraft(selected) : null), [selected?.id, selected?.updatedAt]); // eslint-disable-line react-hooks/exhaustive-deps

    const create = async (body) => {
        setSaving(true);
        try {
            const { data } = await api.post("/stock/products", body);
            setCreating(false);
            await load();
            setSelectedId(data.id);
            setTab("stock");
        } catch (err) {
            alert(errMsg(err, "Could not create the product"));
        } finally {
            setSaving(false);
        }
    };

    const save = async (body) => {
        setSaving(true);
        setSaveMsg(null);
        try {
            await api.put(`/stock/products/${selected.id}`, body);
            await load();
            setSaveMsg({ tone: "success", text: "Saved." });
        } catch (err) {
            setSaveMsg({ tone: "danger", text: errMsg(err, "Could not save") });
        } finally {
            setSaving(false);
        }
    };

    const toggleEnabled = async (p, enabled) => {
        try {
            await api.put(`/stock/products/${p.id}`, { enabled });
            await load();
        } catch (err) {
            alert(errMsg(err, "Could not change it"));
        }
    };

    const remove = async () => {
        setConfirmDelete(false);
        try {
            await api.delete(`/stock/products/${selected.id}`);
            await load();
        } catch (err) {
            alert(errMsg(err, "Could not delete"));
        }
    };

    const needsDm = products.some((p) => p.reminders?.enabled);

    return (
        <div className="fade-in page" style={{ maxWidth: 1400, display: "flex", flexDirection: "column", gap: 18 }}>
            <PageHeader
                title="Stock"
                description={<>Goods ArnTo-assistant DMs to buyers with <code className="mono">/giao</code>; <code className="mono">/kho</code> manages them on Discord.</>}
                actions={canEdit && (
                    <>
                        <button className="btn-ghost" disabled={!products.length} onClick={() => setDeliverFor(selectedId || "")}>
                            <Icon name="send" /> Deliver
                        </button>
                        <button className="btn-primary" onClick={() => setCreating(true)}>
                            <Icon name="plus" /> New product
                        </button>
                    </>
                )}
            />

            {error && <Notice tone="danger">{error}</Notice>}
            {status && !status.deliverer && (
                <Notice>
                    ArnTo-assistant has not announced <code className="mono">stock.deliver</code> yet — update the bot (Pull &amp; Update) and restart it before delivering.
                </Notice>
            )}
            {status && status.deliverer && !status.busReady && <Notice>The panel's Discord bus is not ready — deliveries are not possible right now.</Notice>}
            {status && needsDm && !status.dmSender && (
                <Notice>No bot handles DMs (ArnTo-Auto) — expiry reminders will only ping in the alert channel.</Notice>
            )}
            {status && needsDm && !status.alertWebhook && <Notice>DISCORD_ALERT_WEBHOOK is not set — expiry reminders will only go by DM.</Notice>}

            {loading ? (
                <p style={{ color: "var(--text-muted)", fontSize: 13 }}>Loading…</p>
            ) : !products.length ? (
                <EmptyState
                    icon="stock"
                    title="No products yet"
                    description="A product holds the items ArnTo-assistant delivers, and how its DM looks."
                    action={canEdit && <button className="btn-primary" onClick={() => setCreating(true)}><Icon name="plus" /> New product</button>}
                />
            ) : (
                <div className="grid-1-mobile" style={{ display: "grid", gridTemplateColumns: "minmax(240px, 300px) minmax(0, 1fr)", gap: 16, alignItems: "start" }}>
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                        {products.map((p) => {
                            const active = p.id === selectedId;
                            return (
                                <div
                                    key={p.id}
                                    className={`select-card${active ? " active" : ""}${p.enabled ? "" : " off"}`}
                                    onClick={() => {
                                        setSelectedId(p.id);
                                        setSaveMsg(null);
                                    }}
                                >
                                    <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                                        <div style={{ minWidth: 0, flex: 1 }}>
                                            <div style={{ fontWeight: 500, fontSize: 14, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.name}</div>
                                            <div className="mono" style={{ fontSize: 11, color: "var(--text-dim)" }}>{p.code}</div>
                                        </div>
                                        <Toggle checked={p.enabled} disabled={!canEdit} title={p.enabled ? "On — turn off to hide it from /giao" : "Off"} onChange={(v) => toggleEnabled(p, v)} />
                                    </div>
                                    <div className="meta-row">
                                        <StatusBadge tone={p.counts.available ? "success" : "danger"}>{p.counts.available} in stock</StatusBadge>
                                        <span>{p.counts.delivered} delivered</span>
                                        {p.reminders?.enabled && (
                                            <span title="Expiry reminders">
                                                <Icon name="clock" size={12} /> {p.reminders.days} days
                                            </span>
                                        )}
                                    </div>
                                </div>
                            );
                        })}
                    </div>

                    {selected && (
                        <div className="card" style={{ padding: 18, minWidth: 0, display: "flex", flexDirection: "column", gap: 14 }}>
                            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                                <h2 style={{ fontSize: 16, fontWeight: 600, margin: 0 }}>{selected.name}</h2>
                                <div className="tab-bar" style={{ marginLeft: "auto" }}>
                                    {[
                                        ["stock", `Stock (${selected.counts.available})`],
                                        ["history", `History (${selected.counts.delivered})`],
                                        ...(canEdit ? [["settings", "Settings"]] : []),
                                    ].map(([id, label]) => (
                                        <button key={id} className={`tab-item ${tab === id ? "active" : ""}`} onClick={() => setTab(id)}>
                                            {label}
                                        </button>
                                    ))}
                                </div>
                                {canEdit && (
                                    <button className="btn-primary" disabled={!selected.enabled || !selected.counts.available} onClick={() => setDeliverFor(selected.id)}>
                                        <Icon name="send" /> Deliver
                                    </button>
                                )}
                            </div>

                            {tab === "stock" && <StockTab product={selected} onChanged={load} />}
                            {tab === "history" && <HistoryTab product={selected} refreshKey={`${historyKey}-${selected.counts.delivered}`} />}
                            {canEdit && tab === "settings" && (
                                <>
                                    <ProductForm initial={selectedDraft} defaultMessage={defaultMessage} onSave={save} saving={saving} />
                                    {saveMsg && <Notice tone={saveMsg.tone}>{saveMsg.text}</Notice>}
                                    <div style={{ borderTop: "1px solid var(--border)", paddingTop: 14, display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                                        <span style={{ fontSize: 12, color: "var(--text-dim)", flex: 1 }}>
                                            Deleting a product also deletes its stock and delivery history; its deliveries get no more expiry reminders.
                                        </span>
                                        <button className="btn-danger" onClick={() => setConfirmDelete(true)}>
                                            Delete product
                                        </button>
                                    </div>
                                </>
                            )}
                        </div>
                    )}
                </div>
            )}

            {creating && (
                <Modal title="New product" onClose={() => setCreating(false)}>
                    <ProductForm initial={emptyDraft} defaultMessage={defaultMessage} isNew onSave={create} saving={saving} />
                </Modal>
            )}

            {deliverFor !== null && (
                <DeliverModal
                    products={products}
                    initialId={deliverFor}
                    onClose={() => setDeliverFor(null)}
                    onDone={() => {
                        load();
                        setHistoryKey((k) => k + 1);
                    }}
                />
            )}

            {confirmDelete && selected && (
                <ConfirmModal
                    title={`Delete product "${selected.name}"?`}
                    message={`${selected.counts.available} item(s) in stock and ${selected.counts.delivered} delivery record(s) will be deleted. This cannot be undone.`}
                    confirmText="Delete"
                    onConfirm={remove}
                    onCancel={() => setConfirmDelete(false)}
                />
            )}
        </div>
    );
}
