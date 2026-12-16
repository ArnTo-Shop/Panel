import { useEffect, useState } from "react";
import api from "../api/client";

/**
 * The commit each listed project runs, from GET /api/bots/commits:
 * { [botId]: { sha, short, subject, committedAt, changedCount, changed, running } | { error } }.
 *
 * Read on its own, not with the 10 s bots poll: it runs git in every checkout.
 * A start, stop or restart (a new pm2 start time) reads it again at once;
 * otherwise once a minute, which catches a pull that restarted nothing.
 * `type` is "bots" or "website" — the page's own kind of project.
 */
export default function useCommits(projects, type) {
    const [commits, setCommits] = useState({});
    const runs = projects
        .map((p) => `${p._id}:${p.live?.status ?? ""}:${p.live?.uptime ?? ""}`)
        .sort()
        .join("|");

    useEffect(() => {
        if (!runs) return undefined;
        let alive = true;
        const load = () =>
            api.get("/bots/commits", { params: { type } })
                .then((r) => alive && setCommits(r.data || {}))
                .catch(() => {});
        load();
        const timer = setInterval(load, 60_000);
        return () => {
            alive = false;
            clearInterval(timer);
        };
    }, [runs, type]);

    return commits;
}
