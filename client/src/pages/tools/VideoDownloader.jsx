// Video downloader: paste a link (YouTube, TikTok, Facebook… anything yt-dlp
// reads), see what it offers, pick video / audio / thumbnail / subtitles and
// the quality and file type, then save the file the panel downloaded. The
// panel runs yt-dlp + ffmpeg on its own machine (/api/tools/video/*); files
// are deleted there an hour after they finish.
import { useCallback, useEffect, useRef, useState } from "react";
import api from "../../api/client";
import { DataTable, EmptyState, Icon, Notice, StatusBadge } from "../../components/ui";
import { fmtBytes } from "../panel/format";
import FbSourcePanel from "./FbSourcePanel";

const CAPTION = { fontSize: 12, fontWeight: 500, color: "var(--text-muted)", margin: "0 0 6px 0" };
const MUTED = { margin: 0, fontSize: 12.5, color: "var(--text-muted)" };

const KINDS = [
    { key: "video", label: "Video", icon: "play" },
    { key: "audio", label: "Audio", icon: "activity" },
    { key: "videoOnly", label: "Video, no sound", icon: "eyeOff" },
    { key: "thumbnail", label: "Thumbnail", icon: "image" },
    { key: "subtitles", label: "Subtitles", icon: "fileText" },
    { key: "format", label: "Exact format", icon: "adjust" },
];
const CONTAINERS = [
    { key: "mp4", label: "MP4", hint: "Plays everywhere; H.264 where the site has it." },
    { key: "mkv", label: "MKV", hint: "Best quality, any codec; some phones won't play it." },
    { key: "webm", label: "WebM", hint: "VP9/AV1 + Opus; stays MP4 when the site has no WebM." },
];
const AUDIO_FORMATS = [
    { key: "mp3", label: "MP3" },
    { key: "m4a", label: "M4A (AAC)" },
    { key: "opus", label: "Opus" },
    { key: "flac", label: "FLAC" },
    { key: "wav", label: "WAV" },
    { key: "best", label: "Original" },
];
const MP3_KBPS = [320, 256, 192, 128];
const IMAGE_FORMATS = ["jpg", "png", "webp"];
const SUB_FORMATS = ["srt", "vtt", "ass"];
const ACTIVE = new Set(["queued", "downloading", "processing"]);

const qualityLabel = (h) => (h >= 4320 ? `${h}p (8K)` : h >= 2160 ? `${h}p (4K)` : h >= 1440 ? `${h}p (2K)` : `${h}p`);

const fmtDuration = (s) => {
    if (!Number.isFinite(s)) return null;
    const t = Math.round(s);
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const sec = String(t % 60).padStart(2, "0");
    return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
};

const fmtTime = (ts) => new Date(ts).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

function Chips({ items, value, onChange }) {
    return (
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {items.map((it) => (
                <button key={it.key} type="button" className={`chip${value === it.key ? " active" : ""}`} onClick={() => onChange(it.key)} title={it.hint}>
                    {it.icon && <Icon name={it.icon} size={12} />} {it.label}
                </button>
            ))}
        </div>
    );
}

// ── yt-dlp / ffmpeg on the panel's machine ───────────────────────────────────

function ToolsLine({ tools, onUpdate, updating }) {
    if (!tools) return null;
    if (!tools.supported) return <Notice tone="danger">The downloader cannot run on this machine ({tools.platform}).</Notice>;
    if (tools.busy) {
        const pct = tools.total ? ` ${fmtBytes(tools.received)} of ${fmtBytes(tools.total)}` : "";
        return <Notice tone="warning">{tools.step}{pct}… (once per machine)</Notice>;
    }
    return (
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", fontSize: 12.5, color: "var(--text-muted)" }}>
            {tools.installed ? (
                <span>
                    yt-dlp <span className="mono">{tools.ytdlp}</span> · ffmpeg <span className="mono">{String(tools.ffmpeg || "").slice(0, 24)}</span>
                    {tools.checkedAt && <> · checked for updates {new Date(tools.checkedAt).toLocaleDateString("en-GB")}</>}
                </span>
            ) : (
                <span>The first download sets up yt-dlp and ffmpeg on the panel's machine (about 85 MB, once).</span>
            )}
            {tools.installed && (
                <button type="button" className="btn-ghost btn-sm" onClick={onUpdate} disabled={updating || tools.running > 0} title={tools.running ? "Wait until the downloads finish" : ""}>
                    <Icon name="refresh" size={12} /> {updating ? "Checking…" : "Check for updates"}
                </button>
            )}
            {tools.error && <span style={{ color: "var(--danger)" }}>Last setup failed: {tools.error}</span>}
        </div>
    );
}

// ── What the link offers ─────────────────────────────────────────────────────

function InfoCard({ info }) {
    return (
        <div style={{ display: "flex", gap: 14, alignItems: "flex-start", flexWrap: "wrap" }}>
            {info.thumbnail && (
                <img src={info.thumbnail} alt="" referrerPolicy="no-referrer"
                    style={{ width: 160, maxHeight: 120, objectFit: "cover", borderRadius: 8, background: "var(--bg-surface)", flexShrink: 0 }} />
            )}
            <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ fontSize: 15, fontWeight: 600, color: "var(--text)", overflowWrap: "anywhere" }}>{info.title}</div>
                <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginTop: 6, fontSize: 12.5, color: "var(--text-muted)", alignItems: "center" }}>
                    {info.site && <StatusBadge tone="info">{info.site}</StatusBadge>}
                    {info.uploader && <span>{info.uploader}</span>}
                    {fmtDuration(info.duration) && <span>{fmtDuration(info.duration)}</span>}
                    {info.via && <StatusBadge tone="warning" title="The site refused the panel's own IP">Through proxy {info.via}</StatusBadge>}
                </div>
            </div>
        </div>
    );
}

function FormatTable({ formats, value, onChange }) {
    return (
        <DataTable columns={["", "ID", "Has", "Quality", "Type", "Codecs", { label: "Size", align: "right" }]} minWidth={640}>
            {formats.map((f) => (
                <tr key={f.id} onClick={() => onChange(f.id)} style={{ cursor: "pointer" }}>
                    <td style={{ width: 28 }}>
                        <input type="radio" name="format" checked={value === f.id} onChange={() => onChange(f.id)} />
                    </td>
                    <td className="mono nowrap">{f.id}</td>
                    <td className="nowrap">{f.video && f.audio ? "Video + audio" : f.video ? "Video" : "Audio"}</td>
                    <td className="nowrap">
                        {f.quality ? `${f.quality}p${f.fps && f.fps > 30 ? f.fps : ""}` : f.note || "—"}
                    </td>
                    <td className="nowrap">{f.ext || "—"}</td>
                    <td className="mono muted nowrap">{[f.vcodec, f.acodec].filter(Boolean).join(" + ") || "—"}</td>
                    <td className="num">{f.size ? fmtBytes(f.size) : "—"}</td>
                </tr>
            ))}
        </DataTable>
    );
}

function Options({ info, onStart, starting }) {
    const kinds = KINDS.filter(
        (k) =>
            (k.key !== "videoOnly" || info.hasVideoOnly) &&
            (k.key !== "audio" || info.hasAudio) &&
            (k.key !== "thumbnail" || info.thumbnails) &&
            (k.key !== "subtitles" || info.subtitles.length),
    );
    const [kind, setKind] = useState("video");
    const [quality, setQuality] = useState("best");
    const [container, setContainer] = useState("mp4");
    const [audioFormat, setAudioFormat] = useState("mp3");
    const [mp3Kbps, setMp3Kbps] = useState(192);
    const [imageFormat, setImageFormat] = useState("jpg");
    const [subLang, setSubLang] = useState(() => info.subtitles[0]?.code || "");
    const [subFormat, setSubFormat] = useState("srt");
    const [formatId, setFormatId] = useState(() => info.formats[0]?.id || "");
    const [withAudio, setWithAudio] = useState(true);

    const chosen = info.formats.find((f) => f.id === formatId);
    const manualSubs = info.subtitles.filter((s) => !s.auto);
    const autoSubs = info.subtitles.filter((s) => s.auto);

    const start = () =>
        onStart({
            kind,
            quality,
            container,
            audioFormat,
            mp3Kbps,
            imageFormat,
            subLang,
            subFormat,
            formatId,
            withAudio: kind === "format" && chosen && chosen.video && !chosen.audio && withAudio,
        });

    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <div>
                <p style={CAPTION}>Download</p>
                <Chips items={kinds} value={kind} onChange={setKind} />
            </div>

            {(kind === "video" || kind === "videoOnly") && (
                <div style={{ display: "flex", gap: 20, flexWrap: "wrap" }}>
                    <div>
                        <p style={CAPTION}>Quality</p>
                        <select className="input" value={quality} onChange={(e) => setQuality(e.target.value)} style={{ minWidth: 160 }}>
                            <option value="best">Best available</option>
                            {info.heights.map((h) => (
                                <option key={h} value={h}>{qualityLabel(h)}</option>
                            ))}
                        </select>
                        {!info.heights.length && <p style={{ ...MUTED, marginTop: 6 }}>The site does not say which resolutions it has.</p>}
                    </div>
                    <div>
                        <p style={CAPTION}>File type</p>
                        <Chips items={CONTAINERS} value={container} onChange={setContainer} />
                        <p style={{ ...MUTED, marginTop: 6, fontSize: 11.5 }}>{CONTAINERS.find((c) => c.key === container)?.hint}</p>
                    </div>
                </div>
            )}

            {kind === "audio" && (
                <div style={{ display: "flex", gap: 20, flexWrap: "wrap" }}>
                    <div>
                        <p style={CAPTION}>File type</p>
                        <Chips items={AUDIO_FORMATS} value={audioFormat} onChange={setAudioFormat} />
                        {audioFormat === "best" && <p style={{ ...MUTED, marginTop: 6, fontSize: 11.5 }}>The site's own audio, not converted (usually M4A or Opus).</p>}
                    </div>
                    {audioFormat === "mp3" && (
                        <div>
                            <p style={CAPTION}>Bitrate</p>
                            <Chips items={MP3_KBPS.map((k) => ({ key: k, label: `${k} kbps` }))} value={mp3Kbps} onChange={setMp3Kbps} />
                        </div>
                    )}
                </div>
            )}

            {kind === "thumbnail" && (
                <div>
                    <p style={CAPTION}>File type</p>
                    <Chips items={IMAGE_FORMATS.map((k) => ({ key: k, label: k.toUpperCase() }))} value={imageFormat} onChange={setImageFormat} />
                </div>
            )}

            {kind === "subtitles" && (
                <div style={{ display: "flex", gap: 20, flexWrap: "wrap" }}>
                    <div>
                        <p style={CAPTION}>Language</p>
                        <select className="input" value={subLang} onChange={(e) => setSubLang(e.target.value)} style={{ minWidth: 220 }}>
                            {manualSubs.length > 0 && (
                                <optgroup label="Subtitles">
                                    {manualSubs.map((s) => <option key={`m-${s.code}`} value={s.code}>{s.name} ({s.code})</option>)}
                                </optgroup>
                            )}
                            {autoSubs.length > 0 && (
                                <optgroup label="Auto-generated">
                                    {autoSubs.map((s) => <option key={`a-${s.code}`} value={s.code}>{s.name} ({s.code})</option>)}
                                </optgroup>
                            )}
                        </select>
                    </div>
                    <div>
                        <p style={CAPTION}>File type</p>
                        <Chips items={SUB_FORMATS.map((k) => ({ key: k, label: k.toUpperCase() }))} value={subFormat} onChange={setSubFormat} />
                    </div>
                </div>
            )}

            {kind === "format" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    <FormatTable formats={info.formats} value={formatId} onChange={setFormatId} />
                    {chosen && chosen.video && !chosen.audio && (
                        <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, cursor: "pointer" }}>
                            <input type="checkbox" checked={withAudio} onChange={(e) => setWithAudio(e.target.checked)} />
                            This format has no sound — add the best audio to it
                        </label>
                    )}
                </div>
            )}

            {info.isLive ? (
                <Notice tone="warning">This is a live stream: it cannot be downloaded here.</Notice>
            ) : (
                <div>
                    <button type="button" className="btn-primary" onClick={start} disabled={starting || (kind === "format" && !formatId) || (kind === "subtitles" && !subLang)}>
                        <Icon name="download" size={14} /> {starting ? "Starting…" : "Download"}
                    </button>
                </div>
            )}
        </div>
    );
}

// ── Downloads ────────────────────────────────────────────────────────────────

const STATUS = {
    queued: { tone: "neutral", label: "Waiting" },
    downloading: { tone: "info", label: "Downloading" },
    processing: { tone: "accent", label: "Processing" },
    done: { tone: "success", label: "Ready" },
    failed: { tone: "danger", label: "Failed" },
    cancelled: { tone: "neutral", label: "Cancelled" },
};

function JobRow({ job, onRemove }) {
    const s = STATUS[job.status] || STATUS.queued;
    const p = job.progress;
    const pct = p?.total ? Math.min(100, Math.round((p.downloaded / p.total) * 100)) : null;
    const active = ACTIVE.has(job.status);
    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: "12px 0", borderTop: "1px solid var(--border)" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <div style={{ minWidth: 0, flex: "1 1 240px" }}>
                    <div style={{ fontSize: 13.5, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={job.title}>
                        {job.title}
                    </div>
                    <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginTop: 3, fontSize: 12, color: "var(--text-muted)" }}>
                        {job.site && <span>{job.site}</span>}
                        <span className="chip" style={{ cursor: "default", padding: "1px 8px" }}>{job.label}</span>
                        {job.via && <span title="The site refused the panel's own IP">through proxy {job.via}</span>}
                        {/* The owner sees everyone's downloads; this is a staff member's. */}
                        {job.by && <span>by {job.by}</span>}
                    </div>
                </div>
                <StatusBadge tone={s.tone}>{s.label}</StatusBadge>
                {job.status === "done" && job.downloadUrl && (
                    <a href={job.downloadUrl} className="btn-primary btn-sm" style={{ textDecoration: "none" }} download>
                        <Icon name="download" size={12} /> Save {job.file?.ext?.toUpperCase()} · {fmtBytes(job.file?.size)}
                    </a>
                )}
                <button type="button" className="btn-ghost btn-sm" onClick={() => onRemove(job)} title={active ? "Stop this download" : "Remove it (and its file)"}>
                    <Icon name={active ? "stop" : "x"} size={12} /> {active ? "Cancel" : "Remove"}
                </button>
            </div>
            {active && (
                <div>
                    <div style={{ height: 6, borderRadius: 3, background: "var(--bg-surface)", overflow: "hidden" }}>
                        <div style={{
                            width: `${job.status === "processing" ? 100 : pct ?? 0}%`, height: "100%",
                            background: job.status === "processing" ? "var(--violet, var(--accent))" : "var(--accent)", transition: "width .4s",
                        }} />
                    </div>
                    <p style={{ ...MUTED, marginTop: 4, fontSize: 11.5 }}>
                        {job.status === "queued"
                            ? "Waiting for a free slot (two downloads run at once)"
                            : job.status === "processing"
                              ? "Merging / converting with ffmpeg…"
                              : [
                                    p?.parts > 1 && p?.part ? `part ${p.part} of ${p.parts}` : null,
                                    p?.total ? `${fmtBytes(p.downloaded)} of ${fmtBytes(p.total)} (${pct}%)` : p?.downloaded ? fmtBytes(p.downloaded) : "Starting…",
                                    p?.speed ? `${fmtBytes(p.speed)}/s` : null,
                                    Number.isFinite(p?.eta) ? `${fmtDuration(p.eta)} left` : null,
                                ]
                                    .filter(Boolean)
                                    .join(" · ")}
                    </p>
                </div>
            )}
            {job.status === "failed" && <p style={{ margin: 0, fontSize: 12.5, color: "var(--danger)", overflowWrap: "anywhere" }}>{job.error}</p>}
            {job.status === "done" && job.expiresAt && <p style={{ ...MUTED, fontSize: 11.5 }}>Deleted from the panel at {fmtTime(job.expiresAt)}.</p>}
        </div>
    );
}

// ── The tool ─────────────────────────────────────────────────────────────────

export default function VideoDownloader() {
    const [tools, setTools] = useState(null);
    const [source, setSource] = useState("link"); // link | page (a page source, for private posts)
    const [url, setUrl] = useState("");
    const [useProxy, setUseProxy] = useState(false);
    const [probing, setProbing] = useState(false);
    const [info, setInfo] = useState(null);
    const [error, setError] = useState("");
    const [jobs, setJobs] = useState([]);
    const [starting, setStarting] = useState(false);
    const [updating, setUpdating] = useState(false);
    const [notice, setNotice] = useState("");

    const loadTools = useCallback(() => api.get("/tools/video/status").then(({ data }) => setTools(data)).catch(() => {}), []);
    const loadJobs = useCallback(() => api.get("/tools/video/jobs").then(({ data }) => setJobs(data)).catch(() => {}), []);

    useEffect(() => {
        loadTools();
        loadJobs();
    }, [loadTools, loadJobs]);

    // Poll while something moves: a download, or the first setup during a probe.
    const anyActive = jobs.some((j) => ACTIVE.has(j.status));
    useEffect(() => {
        if (!anyActive && !probing && !tools?.busy) return undefined;
        const t = setInterval(() => {
            if (anyActive) loadJobs();
            if (probing || tools?.busy) loadTools();
        }, 1000);
        return () => clearInterval(t);
    }, [anyActive, probing, tools?.busy, loadJobs, loadTools]);

    // When the last download ends, the tools line is refreshed (its update button).
    const wasActive = useRef(false);
    useEffect(() => {
        if (wasActive.current && !anyActive) loadTools();
        wasActive.current = anyActive;
    }, [anyActive, loadTools]);

    const probe = async () => {
        if (!url.trim() || probing) return;
        setProbing(true);
        setError("");
        setInfo(null);
        setNotice("");
        try {
            // The first time, this also waits for yt-dlp + ffmpeg to be set up.
            const { data } = await api.post("/tools/video/probe", { url: url.trim(), useProxy }, { timeout: 6 * 60_000 });
            setInfo(data);
        } catch (err) {
            setError(err.response?.data?.error || (err.code === "ECONNABORTED" ? "The panel took too long to answer" : "Could not read this link"));
        } finally {
            setProbing(false);
            loadTools();
        }
    };

    const start = async (options) => {
        setStarting(true);
        setError("");
        try {
            await api.post("/tools/video/jobs", { ...options, url: info.url || url.trim(), title: info.title, site: info.site, useProxy: !!info.via || useProxy });
            setNotice("Added to the downloads below.");
            await loadJobs();
        } catch (err) {
            setError(err.response?.data?.error || "Could not start the download");
        } finally {
            setStarting(false);
        }
    };

    const remove = async (job) => {
        try {
            await api.delete(`/tools/video/jobs/${job.id}`);
        } catch (err) {
            setError(err.response?.data?.error || "Could not remove it");
        }
        loadJobs();
    };

    const update = async () => {
        setUpdating(true);
        setNotice("");
        try {
            const { data } = await api.post("/tools/video/update", {}, { timeout: 5 * 60_000 });
            setNotice(data.updated ? `yt-dlp updated to ${data.version}.` : `yt-dlp ${data.version} is the latest.`);
        } catch (err) {
            setError(err.response?.data?.error || "The update check failed");
        } finally {
            setUpdating(false);
            loadTools();
        }
    };

    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <div className="card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <div className="tab-bar" style={{ maxWidth: 420 }}>
                    <button type="button" className={`tab-item${source === "link" ? " active" : ""}`} onClick={() => setSource("link")} style={{ flex: 1 }}>
                        From a link
                    </button>
                    <button type="button" className={`tab-item${source === "page" ? " active" : ""}`} onClick={() => setSource("page")} style={{ flex: 1 }}>
                        From page source
                    </button>
                </div>
                {source === "page" ? (
                    <FbSourcePanel onStarted={loadJobs} />
                ) : (
                <>
                <label className="label" htmlFor="video-url" style={{ margin: 0 }}>Link</label>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <input
                        id="video-url"
                        className="input"
                        value={url}
                        onChange={(e) => setUrl(e.target.value)}
                        onKeyDown={(e) => e.key === "Enter" && probe()}
                        placeholder="https://www.youtube.com/watch?v=…  ·  TikTok  ·  Facebook  ·  …"
                        spellCheck={false}
                        style={{ flex: "1 1 320px", minWidth: 0 }}
                    />
                    <button type="button" className="btn-primary" onClick={probe} disabled={probing || !url.trim()}>
                        <Icon name="search" size={14} /> {probing ? "Reading…" : "Get formats"}
                    </button>
                </div>
                <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, color: "var(--text-muted)", cursor: "pointer", width: "fit-content" }}>
                    <input type="checkbox" checked={useProxy} onChange={(e) => setUseProxy(e.target.checked)} />
                    Go through the Proxy Pool from the start (otherwise only when the site refuses the panel's IP)
                </label>
                </>
                )}
                <ToolsLine tools={tools} onUpdate={update} updating={updating} />
            </div>

            {error && <Notice tone="danger">{error}</Notice>}
            {notice && <Notice tone="success">{notice}</Notice>}

            {info && source === "link" && (
                <div className="card" style={{ display: "flex", flexDirection: "column", gap: 18 }}>
                    <InfoCard info={info} />
                    <Options key={info.url || info.id} info={info} onStart={start} starting={starting} />
                </div>
            )}

            <div className="card" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <h2 style={{ margin: "0 0 4px", fontSize: 15, fontWeight: 600 }}>Downloads</h2>
                {jobs.length ? (
                    jobs.map((j) => <JobRow key={j.id} job={j} onRemove={remove} />)
                ) : (
                    <EmptyState compact icon="download" title="Nothing yet" description="Finished files wait here for an hour, then the panel deletes them." />
                )}
            </div>
        </div>
    );
}
