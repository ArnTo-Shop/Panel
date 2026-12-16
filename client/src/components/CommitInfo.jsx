import { Icon } from "./ui";

// The commit a project runs, from GET /api/bots/commits and /api/bots/:id/commit:
// { sha, short, subject, committedAt, changedCount, changed[], running } | { error }.
// `running` is set only when the process started before its checkout last moved
// (a pull whose install failed, a pull from the Terminal): it still runs that
// older commit, and a restart runs the checkout's.

const ago = (ts) => {
    const min = Math.max(0, Math.round((Date.now() - ts) / 60_000));
    if (min < 1) return "just now";
    if (min < 60) return `${min} min ago`;
    const h = Math.round(min / 60);
    if (h < 24) return `${h} h ago`;
    const d = Math.round(h / 24);
    return d < 60 ? `${d} d ago` : `${Math.round(d / 30)} mo ago`;
};
const when = (ts) => new Date(ts).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });

const describe = (c) =>
    `${c.short}${c.subject ? ` — ${c.subject}` : ""}${c.committedAt ? ` (committed ${when(c.committedAt)})` : ""}`;

const changedText = (n) => `${n} tracked file${n === 1 ? "" : "s"} changed since this commit`;

/** The whole story in plain lines — the tooltip of the card's tag. */
export const commitTitle = (c) => {
    if (!c) return "";
    if (c.error) return `Commit unknown: ${c.error}`;
    const lines = c.running
        ? [`Running ${describe(c.running)}`, `The checkout is at ${describe(c)} — restart to run it.`]
        : [`Running ${describe(c)}`];
    if (c.changedCount) lines.push(`${changedText(c.changedCount)}: ${c.changed.join(", ")}${c.changedCount > c.changed.length ? ", …" : ""}`);
    return lines.join("\n");
};

/** On a Bots / Sites card: the short sha the project runs. */
export function CommitTag({ commit }) {
    if (!commit || commit.error) return null;
    const run = commit.running || commit;
    return (
        <span title={commitTitle(commit)} style={commit.running ? { color: "var(--warning)" } : undefined}>
            <Icon name="gitBranch" size={12} />
            <span className="mono">{run.short}</span>
            {commit.running && <span>· needs restart</span>}
        </span>
    );
}

const ROW = { display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 };
const LABEL = { fontSize: 13, fontWeight: 500, color: "var(--text-muted)", flexShrink: 0 };
const VALUE = { fontSize: 13, color: "var(--text)", textAlign: "right", minWidth: 0, overflowWrap: "anywhere" };

function CommitLine({ label, c, tone }) {
    return (
        <div style={ROW}>
            <span style={LABEL}>{label}</span>
            <span style={VALUE} title={c.sha}>
                <span className="mono" style={{ color: tone || "var(--text)" }}>{c.short}</span>
                {c.subject && <span> {c.subject}</span>}
                {c.committedAt && (
                    <span style={{ color: "var(--text-dim)" }} title={`Committed ${when(c.committedAt)}`}> · {ago(c.committedAt)}</span>
                )}
            </span>
        </div>
    );
}

/**
 * Rows for the project page's Instance metadata card. `commit` undefined while
 * it is read.
 */
export function CommitRows({ commit }) {
    if (commit === undefined) {
        return (
            <div style={ROW}>
                <span style={LABEL}>Commit</span>
                <span style={{ ...VALUE, color: "var(--text-dim)" }}>Reading…</span>
            </div>
        );
    }
    if (!commit || commit.error) {
        return (
            <div style={ROW}>
                <span style={LABEL}>Commit</span>
                <span style={{ ...VALUE, color: "var(--text-dim)" }}>{commit?.error || "Unknown"}</span>
            </div>
        );
    }
    return (
        <>
            {commit.running ? (
                <>
                    <CommitLine label="Running" c={commit.running} tone="var(--warning)" />
                    <CommitLine label="Checkout" c={commit} />
                    <p style={{ fontSize: 12, color: "var(--warning)", margin: 0, textAlign: "right" }}>
                        The checkout moved after the process started — restart to run its commit.
                    </p>
                </>
            ) : (
                <CommitLine label="Commit" c={commit} />
            )}
            {commit.changedCount > 0 && (
                <p
                    style={{ fontSize: 12, color: "var(--text-dim)", margin: 0, textAlign: "right" }}
                    title={commit.changed.join("\n") + (commit.changedCount > commit.changed.length ? "\n…" : "")}
                >
                    {changedText(commit.changedCount)}
                </p>
            )}
        </>
    );
}
