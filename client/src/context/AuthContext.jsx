import { createContext, useContext, useState, useEffect, useCallback } from "react";
import { useLocation } from "react-router-dom";
import api from "../api/client";
import { accessTo, hasGrant, pageForPath } from "./access";

// Two kinds of user (server: middleware/auth.js):
//   owner  { kind: "owner", role: "owner", username }   the .env account, everything
//   staff  { kind: "staff", role, username, userId, avatar, perms, grants }
//          Discord login — role admin | staff | supporter, with that role's pages
const AuthContext = createContext(null);

const STATE_KEY = "bp_oauth_state";
const DEVICE_KEY = "bp_device";

const OWNER = (username) => ({ kind: "owner", role: "owner", username });
const shape = (d) =>
    d.kind === "staff"
        ? { kind: "staff", role: d.role || "staff", username: d.username, userId: d.userId, avatar: d.avatar || null, perms: d.perms || {}, grants: d.grants || [] }
        : OWNER(d.username);

/** A random id this browser keeps, so the owner hears about logins from a new device. */
const deviceId = () => {
    try {
        let id = localStorage.getItem(DEVICE_KEY);
        if (!id) {
            id = (window.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^A-Za-z0-9_-]/g, "");
            localStorage.setItem(DEVICE_KEY, id);
        }
        return id;
    } catch {
        return null;
    }
};

export function AuthProvider({ children }) {
    const [user, setUser] = useState(null);
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        const token = localStorage.getItem("token");
        // The Discord callback page signs in itself; an old token checked here
        // in parallel could only get in its way.
        if (!token || window.location.pathname === "/auth/discord/callback") { setLoading(false); return; }

        api.get("/auth/verify")
            .then((res) => setUser(shape(res.data)))
            .catch(() => { if (localStorage.getItem("token") === token) localStorage.removeItem("token"); })
            .finally(() => setLoading(false));
    }, []);

    // Their role, or the role's pages, can change while they are signed in:
    // pick that up now and then, so the menu follows what the server already enforces.
    useEffect(() => {
        if (user?.kind !== "staff") return;
        const t = setInterval(() => {
            api.get("/auth/verify").then((res) => setUser(shape(res.data))).catch(() => {});
        }, 60_000);
        return () => clearInterval(t);
    }, [user?.kind]);

    /**
     * The owner's sign-in. Returns null once signed in — or, on a device the
     * owner account does not know yet, { id, key, name, ip, expiresAt }: Allow /
     * Deny waits on Discord, and the page asks pollApproval() until it is answered.
     * The device itself is an httpOnly cookie the server sets (ownerAccess.js).
     */
    const login = async (username, password) => {
        const res = await api.post("/auth/login", { username, password });
        if (res.status === 202) return res.data.pending;
        localStorage.setItem("token", res.data.token);
        setUser(OWNER(res.data.username));
        return null;
    };

    /** "pending" | "approved" (now signed in) | "denied" | "expired" */
    const pollApproval = async ({ id, key }) => {
        const { data } = await api.post("/auth/login/pending", { id, key });
        if (data.status === "approved") {
            localStorage.setItem("token", data.token);
            setUser(OWNER(data.username));
        }
        return data.status;
    };

    /** Off to Discord; it comes back to /auth/discord/callback (through the launcher). */
    const startDiscordLogin = async () => {
        const { data } = await api.post("/auth/discord/start");
        sessionStorage.setItem(STATE_KEY, data.state);
        window.location.assign(data.url);
    };

    /** The callback page hands over what Discord sent back. Returns the user. */
    const finishDiscordLogin = async (code, state) => {
        const expected = sessionStorage.getItem(STATE_KEY);
        sessionStorage.removeItem(STATE_KEY);
        if (!expected || expected !== state) {
            throw new Error("This sign-in did not start in this browser tab — start again from the login page.");
        }
        const { data } = await api.post("/auth/discord", { code, state, device: deviceId() });
        localStorage.setItem("token", data.token);
        const u = shape(data);
        setUser(u);
        return u;
    };

    const logout = () => {
        // Ends a staff session on the server too; an owner token just expires.
        // The token goes along explicitly: it is gone from storage before
        // axios's (async) request interceptor would read it.
        const token = localStorage.getItem("token");
        if (token) api.post("/auth/logout", null, { headers: { Authorization: `Bearer ${token}` } }).catch(() => {});
        localStorage.removeItem("token");
        setUser(null);
    };

    const can = useCallback((page, level = "view") => {
        const a = accessTo(user, page);
        return level === "edit" ? a === "edit" : !!a;
    }, [user]);

    /** Does the user's role hold this part of a page (accessRoles.GRANTS)? The owner always. */
    const has = useCallback((grant) => hasGrant(user, grant), [user]);

    return (
        <AuthContext.Provider value={{ user, loading, isOwner: user?.kind === "owner", can, has, login, pollApproval, startDiscordLogin, finishDiscordLogin, logout }}>
            {children}
        </AuthContext.Provider>
    );
}

export const useAuth = () => useContext(AuthContext);

/**
 * May the current user change things on this page? `page` defaults to the one
 * the URL belongs to. View-only staff get the page without its buttons that
 * write — the server refuses those writes anyway.
 */
export const usePageAccess = (page) => {
    const { user } = useAuth();
    const { pathname } = useLocation();
    const level = accessTo(user, page || pageForPath(pathname));
    return { canEdit: level === "edit", readOnly: level === "view" };
};
