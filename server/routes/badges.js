const express = require("express");
const router = express.Router();
const badgeService = require("./../services/badgeService");
const { englishJson } = require("../services/legacyText");

// Mounted at /api/badges behind authMiddleware (see index.js).
// Trang /badges của panel: xem đơn, duyệt những đơn treo ở manual_review, và
// (owner) thêm tay một tài khoản không qua thanh toán.

// Đơn lưu trước khi panel chuyển sang tiếng Anh vẫn giữ `error` tiếng Việt — trang
// hiện bản dịch (services/legacyText.js), dữ liệu để nguyên.
router.use(englishJson);

/** Đơn thêm tay là đơn miễn phí — không phải thứ một quyền staff được trao. */
const ownerOnly = (req, res, next) =>
    req.auth?.kind === "owner"
        ? next()
        : res.status(403).json({ error: "Only the owner can add accounts by hand" });

const fail = (res, err) =>
    res.status(err.status).json({
        error: err.invalidToken ? "The token is invalid or dead" : err.message,
        ...(err.needsValue ? { needsValue: true } : {}),
    });

/** GET /api/badges?status=&ref=&source=manual|auto — danh sách đơn */
router.get("/", async (req, res, next) => {
    try {
        res.json(
            await badgeService.listOrders({
                ref: req.query.ref ? String(req.query.ref) : null,
                status: req.query.status ? String(req.query.status) : null,
                source: req.query.source ? String(req.query.source) : null,
            }),
        );
    } catch (err) {
        next(err);
    }
});

// Hai nút của form thêm tay: check-token chỉ hỏi token còn sống không (không đọc
// badge), check-badges đọc tiến độ để chọn mốc.
const manualCheck = (fn) => async (req, res, next) => {
    try {
        if (!String(req.body?.token ?? "").trim()) {
            return res.status(400).json({ error: "Paste the account's token" });
        }
        res.json(await fn({ token: req.body.token, userAgent: req.body.userAgent ?? null }));
    } catch (err) {
        if (err.status) return fail(res, err);
        next(err);
    }
};

/** POST /api/badges/manual/check-token { token } — token còn sống không + tài khoản nào */
router.post("/manual/check-token", ownerOnly, manualCheck(badgeService.checkManualToken));

/** POST /api/badges/manual/check-badges { token } — tiến độ badge + catalog cho form thêm tay */
router.post("/manual/check-badges", ownerOnly, manualCheck(badgeService.checkManualBadges));

/** POST /api/badges/manual { token, userAgent?, badgeKey, tierKey, currentValue?, note? } — đơn miễn phí */
router.post("/manual", ownerOnly, async (req, res, next) => {
    try {
        const { token, userAgent, badgeKey, tierKey, currentValue, note } = req.body || {};
        if (!badgeKey || !tierKey) return res.status(400).json({ error: "Pick a badge and a tier" });
        res.status(201).json(
            await badgeService.createManualOrder(
                { token, userAgent: userAgent ?? null, badgeKey, tierKey, currentValue: currentValue ?? null, note },
                req.auth.username ?? "owner",
            ),
        );
    } catch (err) {
        if (err.status) return fail(res, err);
        next(err);
    }
});

/** GET /api/badges/:orderId */
router.get("/:orderId", async (req, res, next) => {
    try {
        const order = await badgeService.getOrder(req.params.orderId);
        if (!order) return res.status(404).json({ error: "Order not found" });
        res.json(order);
    } catch (err) {
        next(err);
    }
});

/** POST /api/badges/:orderId/resolve { action: "retry" | "forfeit" | "cancel" } */
router.post("/:orderId/resolve", async (req, res, next) => {
    try {
        res.json(await badgeService.resolveManual(req.params.orderId, req.body?.action));
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        next(err);
    }
});

/**
 * DELETE /api/badges/:orderId — xoá hẳn đơn THÊM TAY đã dừng mà chưa gửi được gì,
 * kèm đơn arnto_N của nó trong sổ Shop (badgeService.deleteManual). Owner only:
 * nó viết lại sổ của Shop, không hoàn tác được.
 */
router.delete("/:orderId", async (req, res, next) => {
    if (req.auth?.kind !== "owner") return res.status(403).json({ error: "Only the owner can delete orders" });
    try {
        res.json(await badgeService.deleteManual(req.params.orderId));
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        next(err);
    }
});

/** POST /api/badges/:orderId/send-rest — gửi nốt các phiên Discord chưa nhận (chạy nền) */
router.post("/:orderId/send-rest", async (req, res, next) => {
    try {
        res.json(await badgeService.sendRest(req.params.orderId));
    } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        next(err);
    }
});

module.exports = router;
