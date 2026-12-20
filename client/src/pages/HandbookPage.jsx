import { useCallback, useEffect, useState } from "react";
import api from "../api/client";
import { useAuth, usePageAccess } from "../context/AuthContext";
import ConfirmModal from "../components/ConfirmModal";
import { EmptyState, Field, Icon, Modal, Notice, PageHeader } from "../components/ui";

// ─────────────────────────────────────────────────────────────────────────────
//  Handbook — a managed document authored here and mirrored into one Discord
//  channel, one embed per section, edited in place. Built for the supporter
//  handbook. The owner picks the channel; staff with the page write and
//  Publish. ArnTo-assistant does the posting (reuses the Messages path).
//  Server: server/services/handbookService.js, routes/handbook.js.
//
//  Section text is the author's own words (may be Vietnamese — shown verbatim).
//  Everything else on this page is English (rule 29).
// ─────────────────────────────────────────────────────────────────────────────

const errMsg = (err, fallback) => err?.response?.data?.error || err?.message || fallback;
const emptySection = { title: "", body: "" };

/** A section's sync state → a coloured chip. */
function StatusChip({ section }) {
    const [bg, color, label] = !section.messageId
        ? ["var(--warning-bg)", "var(--warning)", "Not published"]
        : section.needsPublish
          ? ["var(--warning-bg)", "var(--warning)", "Needs publish"]
          : ["var(--success-bg)", "var(--success)", "In sync"];
    return (
        <span style={{ fontSize: 11, fontWeight: 600, padding: "2px 8px", borderRadius: 999, background: bg, color, whiteSpace: "nowrap" }}>
            {label}
        </span>
    );
}

function SectionForm({ initial, isNew, onSave, saving }) {
    const [f, setF] = useState(initial);
    const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
    return (
        <form onSubmit={(e) => { e.preventDefault(); onSave(f); }} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <Field label="Title" hint="The embed heading (up to 256 characters)">
                <input className="input" value={f.title} onChange={set("title")} maxLength={256} placeholder="1. What a supporter does" autoFocus={isNew} />
            </Field>
            <Field label="Text" hint="The embed body — Discord markdown, up to 4096 characters. The content is sent exactly as written.">
                <textarea className="input" value={f.body} onChange={set("body")} maxLength={4096} rows={12} style={{ resize: "vertical", fontFamily: "inherit" }} placeholder="Write the section here…" />
            </Field>
            <div style={{ fontSize: 12, color: "var(--text-dim)" }}>{(f.body || "").length} / 4096</div>
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button type="submit" className="btn-primary" disabled={saving || (!f.title.trim() && !f.body.trim())}>
                    {saving ? "Saving…" : isNew ? "Add section" : "Save"}
                </button>
            </div>
        </form>
    );
}

export default function HandbookPage() {
    const { has } = useAuth();
    const { canEdit } = usePageAccess("handbook");
    const canChannel = canEdit && has("handbook.channel");
    const [data, setData] = useState(null);
    const [status, setStatus] = useState(null); // botMessages status: { busReady, botName, ... }
    const [targets, setTargets] = useState(null); // channel map
    const [error, setError] = useState("");
    const [busy, setBusy] = useState(false);
    const [modal, setModal] = useState(null); // { item? }
    const [confirm, setConfirm] = useState(null);
    const [channelModal, setChannelModal] = useState(false);

    const load = useCallback(async () => {
        try {
            const [{ data: d }, { data: s }] = await Promise.all([api.get("/handbook"), api.get("/handbook/status").catch(() => ({ data: null }))]);
            setData(d);
            setStatus(s);
            setError("");
        } catch (err) {
            setError(errMsg(err, "Could not load the handbook"));
        }
    }, []);

    const loadTargets = useCallback(async () => {
        try {
            const { data } = await api.get("/handbook/targets");
            setTargets(data);
        } catch (err) {
            setTargets({ error: errMsg(err, "Could not load the channel list") });
        }
    }, []);

    useEffect(() => {
        load();
        loadTargets();
        const t = setInterval(load, 20_000);
        return () => clearInterval(t);
    }, [load, loadTargets]);

    const sections = data?.sections || [];
    const pending = data?.pendingCount || 0;
    const published = data?.publishedCount || 0;

    const run = async (fn, { close = true } = {}) => {
        setBusy(true);
        try {
            await fn();
            await load();
            if (close) { setModal(null); setChannelModal(false); }
        } catch (err) {
            alert(errMsg(err, "Could not complete that"));
        } finally {
            setBusy(false);
        }
    };

    const saveSection = (f) => run(() => (modal.item ? api.put(`/handbook/sections/${modal.item.id}`, f) : api.post("/handbook/sections", f)));
    const askDelete = (s) =>
        setConfirm({
            title: `Delete "${s.title || "this section"}"?`,
            message: s.messageId ? "Its message is removed from Discord too." : "It has not been published.",
            confirmText: "Delete",
            run: () => api.delete(`/handbook/sections/${s.id}`),
        });

    const move = (i, dir) => {
        const j = i + dir;
        if (j < 0 || j >= sections.length) return;
        const ids = sections.map((s) => s.id);
        [ids[i], ids[j]] = [ids[j], ids[i]];
        run(() => api.post("/handbook/sections/order", { ids }), { close: false });
    };

    const publish = () => run(() => api.post("/handbook/publish"), { close: false });
    const askRepublish = () =>
        setConfirm({
            title: "Republish everything?",
            message: "Every section's message is deleted and reposted in this order. Use this after reordering — Discord cannot reorder existing messages.",
            confirmText: "Republish all",
            run: () => api.post("/handbook/republish"),
        });
    const askUnpublish = () =>
        setConfirm({
            title: "Unpublish the handbook?",
            message: "Every section's message is deleted from the channel. The sections stay here, unpublished.",
            confirmText: "Unpublish all",
            run: () => api.post("/handbook/unpublish"),
        });

    const setChannel = (channelId, channelName) => run(() => api.put("/handbook/channel", { channelId, channelName }));
    const reloadChannels = () => run(() => api.post("/handbook/targets/reload").then((r) => setTargets(r.data)), { close: false });

    const botLine = status
        ? status.busReady
            ? `Posts as ${status.botName || "ArnTo-assistant"}`
            : "The Discord bus is not ready — Publish will fail until it is"
        : "";

    return (
        <div className="fade-in page" style={{ maxWidth: 1000, display: "flex", flexDirection: "column", gap: 18 }}>
            <PageHeader
                title="Handbook"
                description="Author the supporter handbook here; the bot mirrors it into a Discord channel, one embed per section, edited in place."
                actions={canEdit && (
                    <div style={{ display: "flex", gap: 8 }}>
                        <button className="btn-primary" disabled={!data || busy || !data.channelId || !pending} onClick={publish} title={!data?.channelId ? "Pick a channel first" : !pending ? "Everything is in sync" : "Publish the changes"}>
                            <Icon name="send" /> Publish{pending ? ` (${pending})` : ""}
                        </button>
                        <button className="btn-ghost" disabled={!data || busy} onClick={() => setModal({})}>
                            <Icon name="plus" /> New section
                        </button>
                    </div>
                )}
            />

            {error && <Notice tone="danger">{error}</Notice>}
            {status && !status.busReady && <Notice tone="warning">The Discord bus is not ready — Publish will fail until it is. Make sure ArnTo-assistant is running.</Notice>}

            {/* Channel + status card */}
            <div className="card" style={{ display: "flex", alignItems: "center", gap: 16, flexWrap: "wrap" }}>
                <div style={{ flex: 1, minWidth: 220 }}>
                    <div style={{ fontSize: 12, color: "var(--text-dim)" }}>Discord channel</div>
                    <div style={{ fontSize: 15, fontWeight: 600 }}>
                        {data?.channelId ? (
                            <>#{data.channelName || data.channelId}</>
                        ) : (
                            <span style={{ color: "var(--warning)" }}>Not set</span>
                        )}
                    </div>
                    {botLine && <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>{botLine}</div>}
                </div>
                <div style={{ textAlign: "right", fontSize: 12, color: "var(--text-muted)" }}>
                    {published} of {sections.length} published{pending ? ` · ${pending} to publish` : sections.length ? " · in sync" : ""}
                </div>
                {canChannel && (
                    <button className="btn-ghost btn-sm" disabled={busy} onClick={() => { setChannelModal(true); if (!targets) loadTargets(); }}>
                        {data?.channelId ? "Change channel" : "Set channel"}
                    </button>
                )}
            </div>

            {/* Sections */}
            {!data ? (
                <p style={{ color: "var(--text-muted)", fontSize: 13 }}>Loading…</p>
            ) : !sections.length ? (
                <EmptyState
                    icon="fileText"
                    title="No sections yet"
                    description="Add a section, pick a channel, then Publish."
                    action={canEdit && <button className="btn-primary" onClick={() => setModal({})}><Icon name="plus" /> New section</button>}
                />
            ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    {sections.map((s, i) => (
                        <div key={s.id} className="card" style={{ display: "flex", gap: 12, alignItems: "flex-start" }}>
                            {canEdit && (
                                <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                                    <button type="button" className="btn-ghost btn-icon btn-sm" style={{ border: "none" }} disabled={i === 0 || busy} title="Move up" onClick={() => move(i, -1)}>
                                        <Icon name="chevronUp" size={14} />
                                    </button>
                                    <button type="button" className="btn-ghost btn-icon btn-sm" style={{ border: "none" }} disabled={i === sections.length - 1 || busy} title="Move down" onClick={() => move(i, 1)}>
                                        <Icon name="chevronDown" size={14} />
                                    </button>
                                </div>
                            )}
                            <div style={{ flex: 1, minWidth: 0 }}>
                                <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 4 }}>
                                    <span style={{ fontSize: 12, color: "var(--text-dim)", fontWeight: 600 }}>{i + 1}</span>
                                    <span style={{ fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.title || <span style={{ color: "var(--text-dim)" }}>(no title)</span>}</span>
                                    <StatusChip section={s} />
                                </div>
                                {s.body && (
                                    <div style={{ fontSize: 13, color: "var(--text-muted)", whiteSpace: "pre-wrap", maxHeight: 72, overflow: "hidden", lineHeight: 1.4 }}>
                                        {s.body.length > 240 ? `${s.body.slice(0, 240)}…` : s.body}
                                    </div>
                                )}
                            </div>
                            {canEdit && (
                                <div style={{ display: "flex", gap: 2, flexShrink: 0 }}>
                                    <button type="button" className="btn-ghost btn-icon btn-sm" title="Edit" style={{ border: "none" }} onClick={() => setModal({ item: s })}>
                                        <Icon name="pencil" size={14} />
                                    </button>
                                    <button type="button" className="btn-ghost btn-icon btn-sm is-danger" title="Delete" style={{ border: "none" }} onClick={() => askDelete(s)}>
                                        <Icon name="trash" size={14} />
                                    </button>
                                </div>
                            )}
                        </div>
                    ))}
                </div>
            )}

            {/* Danger / order tools */}
            {canEdit && published > 0 && (
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", fontSize: 12, color: "var(--text-muted)", alignItems: "center" }}>
                    <span>Reordered the list? Discord keeps the old message order until you</span>
                    <button className="btn-ghost btn-sm" disabled={busy} onClick={askRepublish}>Republish all</button>
                    <span>·</span>
                    <button className="btn-ghost btn-sm" disabled={busy} onClick={askUnpublish}>Unpublish all</button>
                </div>
            )}

            {modal && (
                <Modal title={modal.item ? "Edit section" : "New section"} onClose={() => setModal(null)} width={680}>
                    <SectionForm initial={modal.item ? { title: modal.item.title, body: modal.item.body } : emptySection} isNew={!modal.item} onSave={saveSection} saving={busy} />
                </Modal>
            )}

            {channelModal && (
                <Modal title="Handbook channel" onClose={() => setChannelModal(false)}>
                    <ChannelPicker targets={targets} current={data?.channelId} onReload={reloadChannels} onPick={setChannel} busy={busy} />
                </Modal>
            )}

            {confirm && (
                <ConfirmModal
                    title={confirm.title}
                    message={confirm.message}
                    confirmText={confirm.confirmText}
                    onConfirm={() => { const c = confirm; setConfirm(null); run(c.run, { close: false }); }}
                    onCancel={() => setConfirm(null)}
                />
            )}
        </div>
    );
}

/** A grouped channel chooser from the Messages channel map. */
function ChannelPicker({ targets, current, onReload, onPick, busy }) {
    const [sel, setSel] = useState(current || "");
    if (!targets) return <p style={{ fontSize: 13, color: "var(--text-muted)" }}>Loading channels…</p>;
    if (targets.error) return <Notice tone="danger">{targets.error}</Notice>;
    const guilds = targets.guilds || [];
    const nameOf = (id) => {
        for (const g of guilds) { const c = (g.channels || []).find((x) => x.id === id); if (c) return c.name; }
        return null;
    };
    if (!guilds.length) {
        return (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <Notice tone="warning">{targets.viewer?.why || "No channels available yet. Load the list from the bot, then try again."}</Notice>
                <div><button className="btn-ghost btn-sm" disabled={busy} onClick={onReload}>Reload channels</button></div>
            </div>
        );
    }
    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <Field label="Channel" hint="Where the handbook is posted. You can only pick a channel you can post in.">
                <select className="input" value={sel} onChange={(e) => setSel(e.target.value)}>
                    <option value="">— pick a channel —</option>
                    {guilds.map((g) => (
                        <optgroup key={g.id} label={g.name}>
                            {(g.channels || []).map((c) => (
                                <option key={c.id} value={c.id}>#{c.name}</option>
                            ))}
                        </optgroup>
                    ))}
                </select>
            </Field>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <button className="btn-ghost btn-sm" disabled={busy} onClick={onReload}>Reload channels</button>
                <button className="btn-primary" disabled={busy || !sel} onClick={() => onPick(sel, nameOf(sel))}>
                    {busy ? "Saving…" : "Use this channel"}
                </button>
            </div>
        </div>
    );
}
