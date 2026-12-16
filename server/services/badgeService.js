/**
 * badgeService.js
 * Vòng đời một đơn Auto Badge. Thanh toán nằm ở ArnTo-Auto; panel chỉ được gọi
 * SAU KHI khách đã trả tiền, rồi tự chạy hết phần còn lại.
 *
 *   badge tiered   paid ─→ verifying ─┬─→ sending ─→ sent        (xong)
 *   (game_time,                       ├─→ forfeited
 *    game_variety)                    └─→ manual_review
 *
 *   badge choice   paid ─→ sending ─→ sent                       (xong)
 *   (hypesquad)
 *
 * "verifying" ở trên là lượt đọc TRƯỚC khi gửi — để biết tài khoản đang ở đâu mà
 * tính kế hoạch, và để chặn người mua lại mốc họ đã có. Nó không phải xác minh.
 *
 * Đơn tay (`source: "manual"`, owner thêm trên trang /badges, không thanh toán)
 * chạy cùng vòng đời này — khác biệt ghi ở createManualOrder().
 *
 * Đơn mà Discord chỉ nhận một phần số phiên (sent < total) không bao giờ là "sent":
 * nó chờ duyệt, và nút "Send the rest" gửi nốt đúng phần thiếu — sendRest().
 *
 * NĂM QUYẾT ĐỊNH THIẾT KẾ, theo yêu cầu:
 *  1. Không có bước xác nhận riêng trước khi hiện QR — khách chọn mốc là mua luôn.
 *  2. Đọc lỗi thì KHÔNG tự tịch thu: đơn treo ở manual_review chờ duyệt tay.
 *     Tự động tịch thu khi hạ tầng của mình hỏng là kịch bản tệ nhất có thể có.
 *  3. Đã sở hữu mốc mà vẫn mua thì mất tiền (forfeited).
 *  4. GỬI XONG LÀ XONG. Không có bước đọc lại badge sau khi đơn hoàn tất — không
 *     tự động, không cả nút bấm tay, cho mọi loại badge. Gửi xong là báo khách.
 *  5. Game badge (tiered) BÁN CHO MỌI TÀI KHOẢN, có Nitro hay không (2026-10-21;
 *     từ 2026-10-17 tới đó chỉ bán cho Nitro). Tiến độ luôn đọc bằng chính token
 *     khách — không reader, không lời khai. Discord giấu badge bị ẩn với người
 *     ngoài, nên đọc hộ là đọc ra 0 rồi gửi thừa. Acc chưa có thành tựu nào thì
 *     Discord trả 404, tính là 0 (badgeReader.readSelf). Đọc được hay không phải
 *     biết TRƯỚC khi hiện QR (check/quote).
 *
 * Mỗi đơn (kể cả đơn tay) cũng là một đơn `arnto_N` trong sổ của ArnTo-Shop, seller
 * KhaiDev — autoShopOrders.js; mở lúc tạo đơn, đóng ở _patch.
 *
 * DB model `badge_orders` — xem _shape() ở cuối file.
 */

const { EventEmitter } = require("events");
const crypto = require("crypto");
const db = require("../db");
const badgeReader = require("./badgeReader");
const { BadgeSender, planOrder, setHypeSquad } = require("./badgeEngine");
const pricingStore = require("./pricingStore");
const resellers = require("./resellerService");
const proxyPool = require("./proxyPool");
const callbacks = require("./callbackService");
const shopOrders = require("./autoShopOrders");
const panelLog = require("./panelLog");

const MODEL = "badge_orders";
const ACCOUNTS = "badge_accounts";

// KHÔNG ĐỌC LẠI BADGE SAU KHI GỬI. Đây là quyết định có chủ đích, đừng thêm lại.
//
// Badge tiered cần ~1 ngày để Discord dựng lại, nên mọi lượt đọc sớm hơn đều ra
// số cũ và chấm nhầm một đơn đang tốt thành hỏng — đã xảy ra thật một lần, khách
// nhận DM báo động vô cớ. Mỗi lượt đọc còn là thêm một request từ token khách,
// trong khi khách đã nhận đủ thứ họ mua ngay lúc gửi xong. Biết chắc phải đợi một
// ngày mới đọc được thì cái "xác minh" ấy không mua thêm thông tin gì.
//
// Cần đối chứng lúc tranh chấp thì đọc thủ công bằng badgeReader.readSelf, không
// đi qua đơn và không đổi trạng thái đơn.

const bus = new EventEmitter();
bus.setMaxListeners(0);

// orderId của những đơn đang gửi — chặn chạy trùng khi restore hoặc gọi lại.
const running = new Set();

// ── Mã hoá token khi lưu (dùng chung cách của questService) ──────────────────────
const ALGO = "aes-256-gcm";
function _key() {
    const secret =
        process.env.QUEST_ENC_SECRET || process.env.JWT_SECRET || "quest-fallback-secret";
    return crypto.createHash("sha256").update(secret).digest();
}
function _encrypt(token) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv(ALGO, _key(), iv);
    const enc = Buffer.concat([c.update(String(token), "utf8"), c.final()]);
    return {
        tokenEncrypted: enc.toString("base64"),
        tokenIv: iv.toString("base64"),
        tokenTag: c.getAuthTag().toString("base64"),
    };
}
function _decrypt(rec) {
    try {
        const d = crypto.createDecipheriv(ALGO, _key(), Buffer.from(rec.tokenIv, "base64"));
        d.setAuthTag(Buffer.from(rec.tokenTag, "base64"));
        return Buffer.concat([
            d.update(Buffer.from(rec.tokenEncrypted, "base64")),
            d.final(),
        ]).toString("utf8");
    } catch {
        return null;
    }
}

function _err(message, status = 400, extra = {}) {
    const e = new Error(message);
    e.status = status;
    Object.assign(e, extra);
    return e;
}

// ── Webhook về ArnTo-Auto ────────────────────────────────────────────────────────

// Lỗi đi hai đường: `order.error` lưu câu tiếng Anh (trang /badges hiển thị), còn
// `error` trong sự kiện gửi ArnTo-Auto giữ câu tiếng Việt (`err.vi`) — Auto đưa
// nguyên văn lỗi của sự kiện "failed" vào DM khách. Lỗi không có `vi` (lỗi mạng
// của axios…) đi nguyên văn như trước.
const _vi = (err) => err?.vi ?? err?.message;

function _dispatch(order, event) {
    bus.emit("event", { orderId: order.orderId, at: Date.now(), ...event });
    if (!order.webhookUrl && !order.webhookBotId) return;
    // Địa chỉ và x-api-key đi theo project đã đăng ký webhook (callbackService).
    // accountId + username đi kèm mọi sự kiện để Auto ghi được tài khoản nào trong
    // tin báo lỗi token — một khách có thể mua cho nhiều acc, mà token chết rồi thì
    // Auto không tự hỏi Discord được acc đó là ai nữa.
    callbacks.send(
        order.webhookUrl,
        order.webhookBotId ?? null,
        {
            ...event,
            orderId: order.orderId,
            ref: order.ref ?? null,
            accountId: order.accountId ?? null,
            username: order.username ?? null,
        },
        "badge.event",
    );
}

// ── Truy cập DB ──────────────────────────────────────────────────────────────────

async function _get(orderId) {
    return db.findOne(MODEL, { orderId });
}

// Đơn trong sổ của shop (autoShopOrders): gửi xong hay bị tịch thu là tiền đã
// thu → completed; hoàn tiền / huỷ → cancelled. Mọi lần đổi trạng thái đều đi
// qua _patch nên móc ở đây là đủ.
const SHOP_STATE = { sent: "completed", forfeited: "completed", refund_due: "cancelled", cancelled: "cancelled" };

async function _patch(orderId, data) {
    const out = await db.findOneAndUpdate(MODEL, { orderId }, { ...data, updatedAt: Date.now() });
    if (SHOP_STATE[data.status]) await shopOrders.settle(`badge:${orderId}`, SHOP_STATE[data.status]);
    return out;
}

/** Mở đơn trong sổ của shop, TRƯỚC khi chạy — để lần đổi trạng thái đầu tiên có chỗ ghi. */
function _openShopOrder(order, price) {
    return shopOrders.open({
        externalId: `badge:${order.orderId}`,
        source: shopOrders.SOURCE.badge,
        buyerId: (order.source === "manual" ? null : order.ref) || order.accountId,
        name: shopOrders.badgeName(order.badgeKey, order.tierName),
        price,
        reseller: order.reseller === true,
        orderDate: order.paidAt || order.createdAt,
    });
}

/** Game đã claim của một account, gộp qua mọi đơn — để hai badge không đụng nhau. */
async function _claimedGameIds(accountId) {
    const rec = await db.findOne(ACCOUNTS, { accountId });
    return Array.isArray(rec?.claimedGameIds) ? rec.claimedGameIds : [];
}

async function _addClaimedGames(accountId, username, ids) {
    const rec = await db.findOne(ACCOUNTS, { accountId });
    const merged = [...new Set([...(rec?.claimedGameIds ?? []), ...ids.map(String)])];
    if (rec) {
        await db.findOneAndUpdate(
            ACCOUNTS,
            { accountId },
            { claimedGameIds: merged, username, updatedAt: Date.now() },
        );
    } else {
        await db.create(ACCOUNTS, {
            accountId,
            username,
            claimedGameIds: merged,
            addedAt: Date.now(),
            updatedAt: Date.now(),
        });
    }
    return merged;
}

/**
 * Còn bao nhiêu đơn vị nữa mới chạm mốc kế tiếp của một badge.
 *
 * Dùng cho đơn Game Time: mỗi game mới mở ra cộng 1 vào Game Variety, và nếu
 * cộng đủ để qua mốc thì khách được mốc đó miễn phí. Trả Infinity khi đã ở mốc
 * cao nhất (không còn gì để mất).
 */
function _headroomToNextTier(badgeKey, currentValue) {
    const tiers = pricingStore.BADGE_CATALOG[badgeKey]?.tiers ?? [];
    const next = tiers
        .filter((t) => Number.isFinite(t.threshold) && t.threshold > currentValue)
        .sort((a, b) => a.threshold - b.threshold)[0];
    if (!next) return Infinity;
    // -1 vì chạm đúng ngưỡng là đã đạt mốc.
    return Math.max(0, next.threshold - currentValue - 1);
}

// ── Báo giá (ArnTo-Auto gọi trước khi hiện QR) ───────────────────────────────────

/**
 * Tiến độ game badge của chính khách, đọc bằng token của họ — có Nitro hay không.
 * Ném lỗi 400 với lý do khách đọc được khi Discord không trả lời được tiến độ
 * (lỗi HTTP, rate limit…). `vi` là câu khách thấy trên Auto. Đừng để chữ "token"
 * lọt vào câu này — bot sẽ hiểu nhầm thành token chết.
 */
async function _readOwn(token, me, userAgent = null) {
    try {
        return await badgeReader.readSelf(token, me.userId, userAgent);
    } catch (err) {
        if (err.invalidToken) throw err;
        throw _err(
            "Discord does not show this account's badge progress, so Game Time / Game Variety cannot be bought yet",
            400,
            {
                unreadable: true,
                vi: "Discord không cho đọc tiến độ badge của tài khoản này nên hiện chưa mua được Game Time / Game Variety",
            },
        );
    }
}

/**
 * Kiểm token + báo giá. Game badge: đọc tiến độ bằng token khách ngay tại đây, và
 * từ chối luôn nếu không đọc được — để không ai trả tiền cho một đơn mà panel
 * không chạy được.
 *
 * `buyerId` = Discord id người trả tiền (không phải tài khoản nhận badge): là CTV
 * thì báo giá CTV của mốc khi có (`reseller: true`).
 */
async function quote({ token, userAgent = null, badgeKey, tierKey, buyerId = null }) {
    const me = await badgeReader.checkNitro(token, userAgent);
    const q = await pricingStore.quote(badgeKey, tierKey, { reseller: resellers.isReseller(buyerId) });

    let current = null;
    let alreadyOwned = null;

    if (q.kind === "choice") {
        // HypeSquad: đọc nhà hiện tại bằng token khách — profile không bị lọc theo
        // Nitro nên ai cũng đọc được. Đang ở nhà khác vẫn mua được (đổi nhà là
        // hành vi hợp lệ); chỉ chặn khi mua đúng nhà đang có, vì tiền sẽ vô ích.
        try {
            current = await badgeReader.readHypeSquadHouse(token, me.userId, userAgent);
            alreadyOwned = current === q.houseId;
        } catch {
            current = null;
        }
    } else {
        const read = await _readOwn(token, me, userAgent);
        current = read.badges[badgeKey]?.value ?? null;
        alreadyOwned = current !== null && q.threshold !== null && current >= q.threshold;
    }

    return {
        accountId: me.userId,
        username: me.username,
        hasNitro: me.hasNitro,
        badgeKey,
        tierKey,
        tierName: q.tier.name,
        kind: q.kind,
        houseId: q.houseId,
        threshold: q.threshold,
        unit: q.unit,
        price: q.price,
        regularPrice: q.regularPrice,
        reseller: q.reseller,
        currentValue: current,
        alreadyOwned,
        forfeitOnWrongTier: q.forfeitOnWrongTier,
    };
}

/**
 * Kiểm token và lấy tình trạng tài khoản, KHÔNG cần biết định mua mốc nào.
 * Bot dùng cái này ngay sau khi khách dán token, để ẩn những mốc khách đã sở hữu
 * và ẩn hẳn game badge khi tài khoản không mua được (`tieredReason` nói vì sao).
 */
async function check({ token, userAgent = null }) {
    const me = await badgeReader.checkNitro(token, userAgent);
    let values = null;
    let tieredReason = null;
    let tieredCode = null;
    try {
        const read = await _readOwn(token, me, userAgent);
        values = Object.fromEntries(
            Object.entries(read.badges).map(([k, b]) => [
                k,
                { value: b.value, currentTier: b.currentTier, owned: b.owned },
            ]),
        );
    } catch (err) {
        if (err.invalidToken) throw err;
        tieredReason = _vi(err);
        tieredCode = err.unreadable ? "unreadable" : "error";
    }

    // HypeSquad đọc được cho MỌI khách, có Nitro hay không, vì profile không bị
    // lọc. Nhờ vậy bot ẩn luôn được nhà khách đang ở khỏi menu.
    let hypesquadHouse = null;
    try {
        hypesquadHouse = await badgeReader.readHypeSquadHouse(token, me.userId, userAgent);
    } catch {
        hypesquadHouse = null;
    }

    return {
        accountId: me.userId,
        username: me.username,
        hasNitro: me.hasNitro,
        premiumType: me.premiumType,
        values,
        // false → bot không bán Game Time / Game Variety cho tài khoản này.
        tieredAvailable: values !== null,
        // Câu tiếng Việt bot đưa nguyên văn cho khách — trang panel không hiện nó.
        tieredReason,
        // Cùng lý do ở dạng mã, cho trang panel (tiếng Anh): unreadable | error.
        tieredCode,
        hypesquadHouse,
    };
}

// ── Tạo đơn (gọi sau khi thanh toán thành công) ──────────────────────────────────

/**
 * Tiền đã về rồi, nên ở đây KHÔNG chặn gì: tiến độ đọc hỏng giữa lúc báo giá và
 * lúc trả tiền thì đơn vẫn được tạo, rồi _process đẩy sang manual_review — còn
 * hơn một khoản tiền không có đơn nào trên panel.
 */
async function createOrder({
    token,
    userAgent = null,
    badgeKey,
    tierKey,
    ref = null,
    webhookUrl = null,
    webhookBotId = null,
    paymentId = null,
    buyerId = null,
}) {
    const me = await badgeReader.checkNitro(token, userAgent);
    const q = await pricingStore.quote(badgeKey, tierKey, { reseller: resellers.isReseller(buyerId) });

    const order = {
        orderId: crypto.randomUUID(),
        ref,
        paymentId,
        accountId: me.userId,
        username: me.username,
        hasNitro: me.hasNitro,
        locale: me.locale ?? null,
        // UA thật của client khách (nhập cùng token), dùng cho mọi lời gọi của đơn
        // này; trống → null → UA cố định. Không phải bí mật như token.
        userAgent: (userAgent && String(userAgent).trim()) || null,
        ...(_encrypt(token)),
        badgeKey,
        tierKey,
        tierName: q.tier.name,
        kind: q.kind,
        houseId: q.houseId,
        threshold: q.threshold,
        unit: q.unit,
        price: q.price,
        reseller: q.reseller, // trả giá CTV
        overshoot: q.overshoot,
        forfeitOnWrongTier: q.forfeitOnWrongTier,
        measuredValue: null,
        measuredAt: null,
        measuredSource: null,
        status: "paid",
        error: null,
        plan: null,
        sent: 0,
        total: 0,
        webhookUrl,
        webhookBotId: webhookUrl || webhookBotId ? webhookBotId : null,
        createdAt: Date.now(),
        paidAt: Date.now(),
        sentAt: null,
        finalTier: null,
        finalValue: null,
        updatedAt: Date.now(),
    };

    await db.create(MODEL, order);
    await _openShopOrder(order, q.price);
    _dispatch(order, { type: "order_created", status: "paid" });
    // Chạy nền: người gọi không phải chờ hết cả lượt gửi.
    processOrder(order.orderId).catch(() => {});
    return _shape(order);
}

// ── Đơn tay (chủ panel tự thêm acc, không qua thanh toán) ────────────────────────
//
// Trang /badges, chỉ owner. Không đi qua ArnTo-Auto: không giá, không webhook,
// không bảng giá — mốc lấy thẳng từ CATALOG nên chạy được cả khi Auto Badge đang
// tắt hay mốc chưa đặt giá. Sau khi tạo, đơn chạy đúng đường của đơn có trả tiền.
//
// Khác đơn bán ở ba chỗ, vì tiền không ở đây:
//   - Tài khoản không đọc được tiến độ (Discord lỗi…) vẫn gửi được: chủ panel tự
//     nhập con số hiện tại (`enteredValue`). Nhập sai thì gửi thừa/thiếu — đó là
//     lựa chọn của chính họ, không phải của khách.
//   - Đã có mốc thì từ chối ngay lúc tạo; lỡ lọt tới lúc chạy thì "cancelled",
//     không bao giờ "forfeited".
//   - Duyệt tay chỉ có Retry / Cancel — không có tiền để tịch thu hay hoàn.

function _catalogTier(badgeKey, tierKey) {
    const cat = pricingStore.BADGE_CATALOG[badgeKey];
    if (!cat || cat.supported === false) throw _err(`Invalid badge: ${badgeKey}`);
    const tier = cat.tiers.find((t) => t.key === tierKey);
    if (!tier) throw _err(`Invalid tier: ${tierKey}`);
    return { cat, tier, kind: cat.kind ?? "tiered" };
}

function _manualCatalog() {
    return Object.entries(pricingStore.BADGE_CATALOG)
        .filter(([, c]) => c.supported !== false)
        .map(([key, c]) => ({
            key,
            label: c.label,
            unit: c.unit,
            kind: c.kind ?? "tiered",
            tiers: c.tiers.map((t) => ({
                key: t.key,
                name: t.name,
                threshold: t.threshold ?? null,
                houseId: t.houseId ?? null,
            })),
        }));
}

// Form thêm tay có hai nút riêng (người dùng, 2026-11-24): "Check token" chỉ hỏi
// token còn sống không — một lời gọi /users/@me, không đụng tới badge; "Check
// badges" mới đọc tiến độ + nhà HypeSquad để chọn mốc.

/** Nút "Check token": token còn sống không + tài khoản nào. Không đọc badge. */
async function checkManualToken({ token, userAgent = null }) {
    const me = await badgeReader.checkNitro(String(token).trim(), userAgent);
    return { accountId: me.userId, username: me.username, hasNitro: me.hasNitro, premiumType: me.premiumType };
}

/** Nút "Check badges": tình trạng tài khoản cho form thêm tay — như check(), kèm catalog và overshoot. */
async function checkManualBadges({ token, userAgent = null }) {
    const [account, pricing] = await Promise.all([
        check({ token: String(token).trim(), userAgent }),
        pricingStore.getPricing(),
    ]);
    return { ...account, overshoot: pricing.autoBadge.overshoot, catalog: _manualCatalog() };
}

async function createManualOrder(
    { token, userAgent = null, badgeKey, tierKey, currentValue = null, note = "" },
    createdBy = null,
) {
    token = String(token ?? "").trim();
    if (!token) throw _err("Paste the account's token");
    userAgent = (userAgent && String(userAgent).trim()) || null;
    const { cat, tier, kind } = _catalogTier(badgeKey, tierKey);
    const me = await badgeReader.checkNitro(token, userAgent);
    const pricing = await pricingStore.getPricing();

    let enteredValue = null;
    if (kind === "choice") {
        const house = await badgeReader.readHypeSquadHouse(token, me.userId, userAgent).catch(() => null);
        if (house === tier.houseId) throw _err(`${me.username} is already in ${tier.name}`, 409);
    } else {
        let current = null;
        try {
            current = (await _readOwn(token, me, userAgent)).badges[badgeKey]?.value ?? null;
        } catch (err) {
            if (err.invalidToken) throw err;
        }
        if (!Number.isFinite(current)) {
            const n = currentValue === null || currentValue === "" ? NaN : Number(currentValue);
            if (!Number.isFinite(n) || n < 0) {
                throw _err(
                    `Discord does not show this account's ${cat.label} progress — enter its current value`,
                    400,
                    { needsValue: true },
                );
            }
            enteredValue = current = n;
        }
        if (current >= tier.threshold) {
            throw _err(`${me.username} already has ${tier.name} (${current} ${cat.unit})`, 409);
        }
    }

    const order = {
        orderId: crypto.randomUUID(),
        source: "manual",
        createdBy,
        note: String(note ?? "").trim().slice(0, 200) || null,
        ref: null,
        paymentId: null,
        accountId: me.userId,
        username: me.username,
        hasNitro: me.hasNitro,
        locale: me.locale ?? null,
        userAgent,
        ...(_encrypt(token)),
        badgeKey,
        tierKey,
        tierName: tier.name,
        kind,
        houseId: tier.houseId ?? null,
        threshold: tier.threshold ?? null,
        unit: cat.unit,
        price: 0,
        overshoot: pricing.autoBadge.overshoot,
        forfeitOnWrongTier: false,
        enteredValue,
        measuredValue: null,
        measuredAt: null,
        measuredSource: null,
        status: "paid",
        error: null,
        plan: null,
        sent: 0,
        total: 0,
        webhookUrl: null,
        webhookBotId: null,
        createdAt: Date.now(),
        paidAt: null,
        sentAt: null,
        finalTier: null,
        finalValue: null,
        updatedAt: Date.now(),
    };

    await db.create(MODEL, order);
    // Đơn tay không thu tiền, nhưng vẫn vào sổ của shop theo giá thường của mốc (người dùng, 2026-11-01).
    await _openShopOrder(order, shopOrders.badgeBasePrice(pricing, badgeKey, tierKey));
    _dispatch(order, { type: "order_created", status: "paid" });
    processOrder(order.orderId).catch(() => {});
    return _shape(order);
}

// ── Chạy đơn ─────────────────────────────────────────────────────────────────────

/** Câu lỗi của một lượt gửi mà Discord không nhận hết các phiên. */
const _shortError = (missing, total, status) =>
    `Discord did not take ${missing} of ${total} sessions (last answer: ${status ? `HTTP ${status}` : "none"}). ` +
    `"Send the rest" sends only those — Retry would read the account again and plan from scratch.`;

/** Lượt gửi hỏng vì không có phản hồi nào (status 0) thì nhiều khả năng là đường ra. */
const _egressLikelyBad = (result) =>
    Boolean(result.aborted) || (result.sent < result.total && !result.status);

// Số egress thử lần lượt trước khi bỏ cuộc. Mỗi egress chết tốn tối đa 15s (timeout
// của init), nên 3 là đủ vượt qua một proxy/node hỏng mà không giữ đơn quá lâu.
const EGRESS_ATTEMPTS = 3;

/**
 * Lấy lease egress rồi mở BadgeSender qua nó.
 *
 * Lease dính theo accountId: mỗi tài khoản luôn ra cùng một IP. Nhưng egress đó
 * mà chết (proxy mua hết hạn, cổng agent của node bị firewall chặn…) thì đơn nào
 * của tài khoản ấy cũng "timeout of 15000ms exceeded" y hệt, và trước đây rơi
 * thẳng vào "error" — nên đổi sang egress khác trong pool. Đổi IP ở bước này vẫn
 * an toàn vì chưa gửi event nào.
 *
 * Thử hết egress trong pool thì dừng, không lặng lẽ gửi thẳng từ IP của panel.
 */
async function _openSender(order, token, userAgent = null) {
    const tried = [];
    const failures = [];
    for (let attempt = 0; attempt < EGRESS_ATTEMPTS; attempt++) {
        const lease = await proxyPool.acquire(order.accountId, { feature: "badge", exclude: tried });
        if (attempt > 0 && !lease.source) break;
        const sender = new BadgeSender(token, { agent: lease.agent, userAgent });
        try {
            const me = await sender.init();
            return { lease, sender, me };
        } catch (err) {
            lease.release({ failed: Boolean(err.egressFailed) });
            if (!err.egressFailed) throw err;
            failures.push({ label: lease.source?.label ?? null, detail: err.cause?.message ?? err.message });
            if (!lease.source) break;
            tried.push(lease.source.id);
        }
    }
    const list = (direct) => failures.map((f) => `${f.label ?? direct}: ${f.detail}`).join("; ");
    throw _err(`Could not reach Discord through any egress (${list("direct connection")})`, 502, {
        vi: `Không kết nối được Discord qua egress nào (${list("kết nối thẳng")})`,
    });
}

/**
 * TUYỆT ĐỐI KHÔNG đặt tên hàm này là `process`: ở phạm vi module nó che khuất
 * global `process` của Node, khiến mọi `process.env` trong file thành undefined.
 * Đã dính một lần — _encrypt() chết ngay ở createOrder nên KHÔNG đơn nào chạy được.
 */
async function processOrder(orderId) {
    if (running.has(orderId)) return null;
    running.add(orderId);
    try {
        return await _process(orderId);
    } finally {
        running.delete(orderId);
    }
}

async function _process(orderId) {
    let order = await _get(orderId);
    if (!order) throw _err("Order not found", 404);
    if (!["paid", "manual_review", "sending"].includes(order.status)) {
        return _shape(order);
    }

    const token = _decrypt(order);
    if (!token) {
        await _patch(orderId, { status: "error", error: "Could not decrypt the stored token" });
        return _shape(await _get(orderId));
    }

    // ── Badge "choice" (HypeSquad): ăn ngay, đường đi ngắn hẳn ──────────────────
    // Không mốc → không cần đọc trước, không có chuyện mua nhầm mốc đã có (đổi
    // nhà là hành vi hợp lệ kể cả khi đang có nhà khác), và xác minh được ngay
    // bằng chính token khách.
    if (order.kind === "choice") return _processChoice(orderId, order, token);

    // ── Bước 1: đọc giá trị thật ────────────────────────────────────────────────
    await _patch(orderId, { status: "verifying", error: null });
    _dispatch(order, { type: "status", status: "verifying" });

    // Đơn tay của tài khoản Discord không cho đọc: chủ panel đã tự nhập con số lúc
    // tạo đơn. Vẫn thử đọc trước — đọc được thì số thật thắng số nhập.
    const entered = Number.isFinite(order.enteredValue) ? order.enteredValue : null;

    let read = null;
    try {
        // Kiểm lại token ngay lúc chạy: khách có thể đổi mật khẩu sau khi báo giá.
        const me = await badgeReader.checkNitro(token, order.userAgent);
        read = await _readOwn(token, me, order.userAgent);
    } catch (err) {
        if (err.invalidToken) {
            await _patch(orderId, { status: "token_dead", error: err.message });
            _dispatch(order, { type: "failed", status: "token_dead", error: _vi(err) });
            return _shape(await _get(orderId));
        }
        // Discord lỗi / rate limit / lỗi mạng: KHÔNG tịch thu, KHÔNG gửi. Treo
        // chờ duyệt.
        if (entered === null) {
            await _patch(orderId, { status: "manual_review", error: err.message });
            _dispatch(order, { type: "manual_review", status: "manual_review", error: _vi(err) });
            return _shape(await _get(orderId));
        }
    }

    const badge = read?.badges[order.badgeKey];
    const readValue = Number.isFinite(badge?.value) ? badge.value : null;
    const measured = readValue ?? entered;
    if (!Number.isFinite(measured)) {
        // Đọc được badge nhưng không suy ra được con số — cũng là chờ duyệt, vì
        // đoán bừa ở đây thì hoặc gửi thừa hoặc tịch thu oan.
        await _patch(orderId, { status: "manual_review", error: "Could not read the progress value" });
        _dispatch(order, { type: "manual_review", status: "manual_review", error: "Không đọc được con số tiến độ" });
        return _shape(await _get(orderId));
    }

    await _patch(orderId, {
        measuredValue: measured,
        measuredAt: Date.now(),
        measuredSource: readValue === null ? "entered" : read.source,
    });

    // ── Bước 2: đã sở hữu mốc rồi thì tịch thu ──────────────────────────────────
    // Đơn tay không có tiền để tịch thu: huỷ.
    if (measured >= order.threshold && order.source === "manual") {
        const error = `Account already has ${order.tierName} (${measured} ${order.unit})`;
        await _patch(orderId, { status: "cancelled", error, finalValue: measured, finalTier: badge?.currentTier ?? null });
        _dispatch(order, { type: "cancelled", status: "cancelled", error });
        return _shape(await _get(orderId));
    }
    if (measured >= order.threshold) {
        const patch = {
            status: order.forfeitOnWrongTier ? "forfeited" : "refund_due",
            error: `Account already has ${order.tierName} (${measured} ${order.unit})`,
            finalValue: measured,
            finalTier: badge?.currentTier ?? null,
        };
        await _patch(orderId, patch);
        _dispatch(order, {
            type: order.forfeitOnWrongTier ? "forfeited" : "refund_due",
            status: patch.status,
            error: `Tài khoản đã đạt mốc ${order.tierName} (${measured} ${order.unit})`,
            measuredValue: measured,
            threshold: order.threshold,
            unit: order.unit,
        });
        return _shape(await _get(orderId));
    }

    // ── Bước 3: lập kế hoạch + gửi ──────────────────────────────────────────────
    // Đơn Game Time: gom thêm dữ liệu để khỏi vô tình tặng mốc Game Variety.
    let playedGameIds = [];
    let varietyHeadroom = Infinity;
    if (order.badgeKey === "game_time") {
        varietyHeadroom = _headroomToNextTier(
            "game_variety",
            read?.badges.game_variety?.value ?? 0,
        );
        // Hỏng thì bỏ qua — lớp chặn cứng varietyHeadroom vẫn còn.
        playedGameIds = await badgeReader
            .readPlayedApplicationIds(token, order.userAgent)
            .catch(() => []);
    }

    let plan;
    try {
        plan = await planOrder({
            badgeKey: order.badgeKey,
            threshold: order.threshold,
            current: measured,
            overshoot: order.overshoot,
            claimedGameIds: await _claimedGameIds(order.accountId),
            playedGameIds,
            varietyHeadroom,
        });
    } catch (err) {
        await _patch(orderId, { status: "manual_review", error: err.message });
        _dispatch(order, { type: "manual_review", status: "manual_review", error: _vi(err) });
        return _shape(await _get(orderId));
    }

    if (!plan.sessions?.length) {
        // Đã đủ rồi mà chưa vượt threshold — hiếm, nhưng đừng gửi rỗng.
        await _patch(orderId, { status: "manual_review", error: "The send plan is empty" });
        return _shape(await _get(orderId));
    }

    // Mở đường ra TRƯỚC khi chuyển sang "sending": tới đây chưa gửi gì, nên hỏng
    // ở bước này thì chạy lại hoàn toàn an toàn.
    let lease;
    let sender;
    try {
        ({ lease, sender } = await _openSender(order, token, order.userAgent));
    } catch (err) {
        if (err.invalidToken) {
            await _patch(orderId, { status: "token_dead", error: err.message });
            _dispatch(order, { type: "failed", status: "token_dead", error: _vi(err) });
            return _shape(await _get(orderId));
        }
        // Hạ tầng của mình hỏng (egress chết, Discord trả 5xx…) — như đọc lỗi:
        // không tịch thu, treo chờ duyệt để bấm Retry.
        await _patch(orderId, { status: "manual_review", error: err.message });
        _dispatch(order, { type: "manual_review", status: "manual_review", error: _vi(err) });
        return _shape(await _get(orderId));
    }

    await _patch(orderId, {
        status: "sending",
        plan: {
            gameCount: plan.games.length,
            sessionCount: plan.sessions.length,
            hoursPerSession: plan.hoursPerSession,
            need: plan.need,
            varietySideEffect: plan.varietySideEffect ?? 0,
            reusedCount: plan.reusedCount ?? 0,
            playedCount: plan.playedCount ?? 0,
            varietyHeadroom: Number.isFinite(plan.varietyHeadroom)
                ? plan.varietyHeadroom
                : null,
            crossedVarietyTier: Boolean(plan.crossedVarietyTier),
        },
        total: plan.sessions.length,
        sent: 0,
    });
    _dispatch(order, {
        type: "status",
        status: "sending",
        total: plan.sessions.length,
        need: plan.need,
        unit: order.unit,
    });

    let result;
    try {
        result = await sender.run(plan, {
            onBatch: ({ sent, total, ok, status }) => {
                _patch(orderId, { sent }).catch(() => {});
                _dispatch(order, { type: "progress", sent, total, ok, httpStatus: status });
            },
        });
    } catch (err) {
        lease.release({ failed: true });
        const dead = Boolean(err.invalidToken);
        await _patch(orderId, { status: dead ? "token_dead" : "error", error: err.message });
        _dispatch(order, {
            type: "failed",
            status: dead ? "token_dead" : "error",
            error: _vi(err),
        });
        return _shape(await _get(orderId));
    }
    lease.release({ failed: _egressLikelyBad(result) });

    if (result.aborted) {
        await _patch(orderId, {
            status: "manual_review",
            sent: result.sent,
            error: `Discord refused with HTTP ${result.status} after ${result.sent}/${result.total} games`,
        });
        _dispatch(order, { type: "manual_review", status: "manual_review", sent: result.sent });
        return _shape(await _get(orderId));
    }

    // Chỉ game nằm trong batch Discord đã nhận: game của batch hỏng chưa được đếm,
    // ghi claim cho nó thì đơn Game Time sau "dùng lại" một game thật ra là mới.
    await _addClaimedGames(
        order.accountId,
        order.username,
        result.acceptedGameIds ?? plan.games.map((g) => g.id),
    );

    // Còn batch Discord không nhận sau mọi lần thử: CHƯA xong. Trước 2026-11-11
    // chỗ này vẫn ghi "sent" — khách được báo xong trong khi thiếu 1/5 số giờ.
    if (result.sent < result.total) {
        await _patch(orderId, {
            status: "manual_review",
            sent: result.sent,
            error: _shortError(result.total - result.sent, result.total, result.status),
        });
        _dispatch(order, { type: "manual_review", status: "manual_review", sent: result.sent });
        return _shape(await _get(orderId));
    }

    await _patch(orderId, {
        status: "sent",
        sent: result.sent,
        sentAt: Date.now(),
        error: null,
    });
    _dispatch(order, {
        type: "sent",
        status: "sent",
        sent: result.sent,
        total: result.total,
        badgeKey: order.badgeKey,
        tierName: order.tierName,
        threshold: order.threshold,
        unit: order.unit,
    });
    return _shape(await _get(orderId));
}

/**
 * HypeSquad: gọi API đổi nhà, rồi đọc lại profile để chắc chắn nó ăn.
 *
 * Xác minh bằng profile chứ không tin vào mã 204 trả về: đã thấy trường hợp API
 * nhận request nhưng badge không đổi. Đọc profile bằng chính token khách, và
 * badge `hypesquad_house_N` hiện với mọi người xem — kể cả khách không Nitro.
 */
async function _processChoice(orderId, order, token) {
    await _patch(orderId, { status: "sending", total: 1, sent: 0, error: null });
    _dispatch(order, { type: "status", status: "sending" });

    const lease = await proxyPool.acquire(order.accountId, { feature: "badge" });
    try {
        await setHypeSquad(token, order.houseId, {
            agent: lease.agent,
            ...(order.locale ? { locale: order.locale } : {}),
            ...(order.userAgent ? { userAgent: order.userAgent } : {}),
        });
    } catch (err) {
        lease.release({ failed: true });
        const dead = Boolean(err.invalidToken);
        await _patch(orderId, { status: dead ? "token_dead" : "error", error: err.message });
        _dispatch(order, {
            type: "failed",
            status: dead ? "token_dead" : "error",
            error: _vi(err),
        });
        return _shape(await _get(orderId));
    }
    lease.release();

    await _patch(orderId, {
        status: "sent",
        sent: 1,
        total: 1,
        sentAt: Date.now(),
        finalValue: order.houseId,
        finalTier: order.tierKey,
    });

    // Đổi nhà xong là xong. POST /hypesquad/online trả 2xx nghĩa là Discord đã
    // nhận, và nhà đổi tức thì — đọc lại profile chỉ để tự trấn an, mà lượt đọc
    // hỏng thì lại chấm oan một đơn đã thành công.
    _dispatch(order, {
        type: "sent",
        status: "sent",
        sent: 1,
        total: 1,
        badgeKey: order.badgeKey,
        tierName: order.tierName,
        unit: order.unit,
    });
    return _shape(await _get(orderId));
}

// ── Duyệt tay ────────────────────────────────────────────────────────────────────

/**
 * Đơn duyệt tay được: manual_review, và cả đơn "error" chưa gửi được gì — trước
 * đây egress timeout lúc mở sender làm đơn rơi vào "error" và kẹt luôn ở đó.
 */
const _reviewable = (o) => o.status === "manual_review" || (o.status === "error" && !o.sent);

/**
 * Duyệt một đơn manual_review: "retry" chạy lại, "forfeit" tịch thu, "cancel" huỷ.
 * Đơn tay không có tiền: "cancel" là huỷ hẳn, không có "forfeit".
 */
async function resolveManual(orderId, action) {
    const order = await _get(orderId);
    if (!order) throw _err("Order not found", 404);
    if (running.has(orderId)) throw _err("This order is already running", 409); // vd đang bị xoá (deleteManual)
    if (!_reviewable(order)) throw _err("The order is not waiting for review");

    if (action === "retry") {
        await _patch(orderId, { status: "paid", error: null });
        return processOrder(orderId);
    }
    if (order.source === "manual") {
        if (action !== "cancel") throw _err("An order added by hand can only be retried or cancelled");
        await _patch(orderId, { status: "cancelled", error: "Cancelled on review" });
        _dispatch(order, { type: "cancelled", status: "cancelled" });
        return _shape(await _get(orderId));
    }
    if (action === "forfeit") {
        await _patch(orderId, { status: "forfeited", error: "Forfeited on review" });
        _dispatch(order, { type: "forfeited", status: "forfeited" });
        return _shape(await _get(orderId));
    }
    if (action === "cancel") {
        await _patch(orderId, { status: "refund_due", error: "Cancelled on review — refund due" });
        _dispatch(order, { type: "refund_due", status: "refund_due" });
        return _shape(await _get(orderId));
    }
    throw _err(`Invalid action: ${action}`);
}

// ── Xoá đơn tay ──────────────────────────────────────────────────────────────────

// Trạng thái đã dừng hẳn. Kèm điều kiện sent = 0: Discord chưa nhận phiên nào.
const DELETABLE = new Set(["token_dead", "manual_review", "error", "cancelled"]);

/** Đơn tay đã dừng mà chưa gửi được gì — trang /badges dùng đúng luật này để hiện nút Delete. */
const _deletable = (o) => o?.source === "manual" && DELETABLE.has(o.status) && !(o.sent > 0) && !running.has(o.orderId);

/**
 * Xoá hẳn một đơn THÊM TAY chưa gửi được phiên nào (owner, trang /badges). Người
 * dùng 2026-12-03: hai đơn tay token_dead (arnto_3010, arnto_3113) treo `pending`
 * mãi trong sổ Shop — token_dead không duyệt được, còn đơn có `source` thì Orders
 * và /order-remove không cho xoá. Đơn tay miễn phí nên không có tiền phải hoàn;
 * chưa gửi gì nên Discord không có gì để gỡ. Đơn đã gửi một phần, hay đơn bán qua
 * ArnTo-Auto (có tiền), thì không xoá được.
 *
 * Đơn `arnto_N` trong sổ Shop đi trước (autoShopOrders.remove): Shop không xoá
 * được thì đơn ở panel giữ nguyên, bấm lại được. Không báo khách, không webhook —
 * đơn tay không có webhook nào.
 */
async function deleteManual(orderId) {
    const order = await _get(orderId);
    if (!order) throw _err("Order not found", 404);
    if (order.source !== "manual") throw _err("Only an order added by hand can be deleted", 409);
    if (order.sent > 0) throw _err("Part of this order already reached Discord — it cannot be deleted", 409);
    if (!_deletable(order)) throw _err("Only an order that has stopped can be deleted", 409);

    // Giữ chỗ trong `running` lúc chờ Shop: Retry / Send the rest / processOrder
    // đều bỏ qua đơn đang chạy, nên không ai chạy lại đơn đang bị xoá.
    running.add(orderId);
    try {
        const shopOrderId = await shopOrders.remove(`badge:${orderId}`);
        await db.findOneAndDelete(MODEL, { orderId });
        panelLog.add(
            "owner",
            `Owner deleted an Auto Badge order added by hand — ${order.username || order.accountId} · ` +
                `${shopOrders.badgeName(order.badgeKey, order.tierName)} · ${order.status}` +
                (shopOrderId ? ` · shop order \`${shopOrderId}\` deleted too` : ""),
        );
        return { message: "Order deleted", orderId, shopOrderId };
    } finally {
        running.delete(orderId);
    }
}

// ── Gửi phần còn thiếu ───────────────────────────────────────────────────────────

// token_dead cũng gửi bù được: token của đơn chết nhưng panel có thể giữ token mới
// hơn của cùng acc (_storedTokens).
const REST_STATUSES = new Set(["sent", "manual_review", "error", "token_dead"]);

/**
 * Số phiên của đơn mà Discord chưa nhận. Chỉ đơn đã gửi được MỘT PHẦN (0 < sent <
 * total): sent = 0 thì Retry mới đúng — chưa gửi gì nên đọc lại rồi lập kế hoạch
 * từ đầu là chính xác. Trang /badges dùng đúng luật này để hiện nút.
 */
function _restCount(o) {
    if (!o || !["game_time", "game_variety"].includes(o.badgeKey)) return 0;
    if (!REST_STATUSES.has(o.status)) return 0;
    if (!(o.total > 0) || !(o.sent > 0) || o.sent >= o.total) return 0;
    if (!(o.plan?.hoursPerSession > 0)) return 0;
    return o.total - o.sent;
}

/**
 * Gửi nốt các phiên Discord chưa nhận của một đơn, bằng token panel đang giữ của
 * chính acc đó — của đơn, hoặc của Auto Quest khi token đơn đã chết (_storedTokens):
 * token không rời panel, không tạo đơn mới (đơn tay sẽ mở thêm một đơn trong sổ
 * Shop), không đọc lại badge.
 *
 * Không đọc lại vì badge tiered cần ~1 ngày Discord mới dựng lại: đọc ngay sau một
 * lượt gửi dở là ra số cũ, lập kế hoạch từ đó là gửi lại cả đơn. Số còn thiếu đã
 * có sẵn trong đơn (total − sent) — gửi đúng chừng ấy phiên, cùng độ dài phiên.
 *
 * Game Time rải trên game đã claim của acc (đã được đếm), varietyHeadroom 0 nên
 * không mở game mới — trừ khi acc chưa có game nào, planOrder ghi lại việc đó.
 * Game Variety lấy game mới chưa claim, mỗi game một phiên như đơn gốc.
 *
 * Đơn đã báo khách là xong (có sentAt) thì gửi bù im lặng — không sự kiện nào về
 * Auto. Đơn chưa từng xong thì báo như lần gửi đầu.
 *
 * Chạy nền như processOrder; trả về đơn đang ở "sending".
 */
async function sendRest(orderId) {
    const order = await _get(orderId);
    if (!order) throw _err("Order not found", 404);
    if (running.has(orderId)) throw _err("This order is already running", 409);
    const rest = _restCount(order);
    if (!rest) throw _err("This order has nothing left to send");
    const tokens = await _storedTokens(order);
    if (!tokens.length) throw _err("The panel holds no readable token of this account", 400);

    running.add(orderId);
    try {
        await _patch(orderId, { status: "sending", error: null });
    } catch (err) {
        running.delete(orderId);
        throw err;
    }
    _runRest(order, tokens, rest)
        .catch((err) => _patch(orderId, { status: "manual_review", error: err.message }).catch(() => {}))
        .finally(() => running.delete(orderId));
    return _shape(await _get(orderId));
}

// Nơi khác trong panel có thể đang giữ token của cùng tài khoản Discord, mới hơn
// token trong đơn. Khách đổi mật khẩu thì gửi lại token cho gói Auto Quest tháng
// đang chạy, chứ không ai gửi lại cho một đơn badge đã xong — đơn .wlxa (2026-11-11)
// có token chết trong khi gói quest tháng của chính acc đó vẫn chạy. Cả ba nơi mã
// hoá bằng cùng một khoá (QUEST_ENC_SECRET) nên giải được ở đây; đọc thẳng
// collection như callbackService/autoShopOrders vẫn làm.
const TOKEN_SOURCES = ["quest_monthly", "quest_accounts", MODEL];

/**
 * Token của acc của đơn mà panel đang giữ: token của chính đơn trước, rồi Auto Quest
 * tháng, Auto Quest lẻ, các đơn badge khác — mới cập nhật trước. Bỏ trùng.
 * Chỉ là ứng viên: _openWorkingSender() mới xác nhận token sống và đúng acc.
 */
async function _storedTokens(order) {
    const out = [];
    const seen = new Set();
    const add = (rec, from) => {
        const token = rec?.tokenEncrypted ? _decrypt(rec) : null;
        if (!token || seen.has(token)) return;
        seen.add(token);
        // The UA follows the token: each source record carries its own (quest_monthly,
        // quest_accounts and badge_orders all store one now); blank → the built-in UA.
        out.push({ token, from, userAgent: rec?.userAgent ?? null });
    };
    add(order, "order");
    for (const model of TOKEN_SOURCES) {
        const rows = ((await db.get(model)) || [])
            .filter((r) => String(r.accountId) === String(order.accountId))
            .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
        for (const r of rows) add(r, model);
    }
    return out;
}

/**
 * Mở BadgeSender bằng token đầu tiên còn sống MÀ /users/@me trả đúng acc của đơn.
 * Token sống nhưng là acc khác thì không bao giờ dùng — gửi nhầm là cho không người
 * khác. Hết ứng viên: token chết hết → lỗi invalidToken; còn lại → lỗi thường.
 */
async function _openWorkingSender(order, tokens) {
    let dead = 0;
    let lastDead = null;
    for (const { token, from, userAgent } of tokens) {
        let opened;
        try {
            opened = await _openSender(order, token, userAgent ?? order.userAgent ?? null);
        } catch (err) {
            if (!err.invalidToken) throw err;
            dead += 1;
            lastDead = err;
            continue;
        }
        if (String(opened.me?.userId) === String(order.accountId)) return { ...opened, from };
        opened.lease.release();
    }
    if (dead === tokens.length && lastDead) {
        throw _err(
            `Every token the panel holds for this account is dead (${dead} tried)`,
            400,
            { invalidToken: true, vi: lastDead.vi },
        );
    }
    throw _err("No token the panel holds works for this account", 409);
}

async function _runRest(order, tokens, rest) {
    const { orderId } = order;
    // Khách đã được báo xong (đơn từng "sent", kể cả khi sau đó lượt bù rơi vào
    // token_dead) thì gửi bù im lặng.
    const tellBuyer = !order.sentAt;
    const hoursPerSession = order.plan.hoursPerSession;
    const claimedGameIds = await _claimedGameIds(order.accountId);

    const plan =
        order.badgeKey === "game_time"
            ? await planOrder({
                badgeKey: "game_time",
                threshold: rest * hoursPerSession,
                current: 0,
                overshoot: 1,
                claimedGameIds,
                varietyHeadroom: 0,
            })
            : await planOrder({
                badgeKey: "game_variety",
                threshold: rest,
                current: 0,
                overshoot: 1,
                claimedGameIds,
            });
    // Lưới an toàn: lượt bù không bao giờ gửi nhiều phiên hơn số còn thiếu.
    if (plan.sessions.length !== rest) {
        throw _err(`The plan for the rest has ${plan.sessions.length} sessions, ${rest} expected`, 500);
    }

    let lease;
    let sender;
    let tokenFrom;
    try {
        ({ lease, sender, from: tokenFrom } = await _openWorkingSender(order, tokens));
    } catch (err) {
        if (!err.invalidToken) throw err;
        await _patch(orderId, { status: "token_dead", error: err.message });
        if (tellBuyer) _dispatch(order, { type: "failed", status: "token_dead", error: _vi(err) });
        return;
    }

    // Phiên mới nằm SAU mọi phiên đã gửi của đơn: lượt đầu chiếm `total` phiên lùi
    // từ lúc nó chạy, các lượt bù trước chiếm phần của chúng, cộng số phiên đã trôi
    // qua kể từ lúc tạo đơn.
    const sessionMs = hoursPerSession * 3_600_000;
    const earlier = (order.restSends ?? []).reduce((n, r) => n + (r.sessions || 0), 0);
    const indexOffset = order.total + earlier + Math.ceil((Date.now() - order.createdAt) / sessionMs);
    const base = order.sent;

    let result;
    try {
        result = await sender.run(plan, {
            indexOffset,
            onBatch: ({ sent }) => {
                _patch(orderId, { sent: base + sent }).catch(() => {});
            },
        });
    } catch (err) {
        lease.release({ failed: true });
        const dead = Boolean(err.invalidToken);
        await _patch(orderId, { status: dead ? "token_dead" : "manual_review", error: err.message });
        if (tellBuyer) {
            _dispatch(order, dead
                ? { type: "failed", status: "token_dead", error: _vi(err) }
                : { type: "manual_review", status: "manual_review", sent: base });
        }
        return;
    }
    lease.release({ failed: _egressLikelyBad(result) });

    await _addClaimedGames(
        order.accountId,
        order.username,
        result.acceptedGameIds ?? plan.games.map((g) => g.id),
    );
    const sent = base + result.sent;
    const restSends = [
        ...(order.restSends ?? []),
        {
            at: Date.now(),
            sessions: rest,
            accepted: result.sent,
            varietySideEffect: plan.varietySideEffect ?? 0,
            // Token lấy từ đâu: "order" | "quest_monthly" | "quest_accounts" | "badge_orders".
            tokenFrom,
        },
    ];

    if (result.aborted || result.sent < result.total) {
        await _patch(orderId, {
            status: "manual_review",
            sent,
            restSends,
            error: result.aborted
                ? `Discord refused with HTTP ${result.status} after ${sent}/${order.total} sessions`
                : _shortError(order.total - sent, order.total, result.status),
        });
        if (tellBuyer) _dispatch(order, { type: "manual_review", status: "manual_review", sent });
        return;
    }

    await _patch(orderId, { status: "sent", sent: order.total, restSends, sentAt: Date.now(), error: null });
    if (tellBuyer) {
        _dispatch(order, {
            type: "sent",
            status: "sent",
            sent: order.total,
            total: order.total,
            badgeKey: order.badgeKey,
            tierName: order.tierName,
            threshold: order.threshold,
            unit: order.unit,
        });
    }
}

// ── Liệt kê ──────────────────────────────────────────────────────────────────────

function _shape(o) {
    if (!o) return null;
    // Không bao giờ để token rò ra ngoài service.
    const {
        tokenEncrypted: _a, tokenIv: _b, tokenTag: _c, webhookUrl: _d, ...rest
    } = o;
    return rest;
}

/** source: "manual" = thêm tay trên panel, "auto" = bán qua ArnTo-Auto (đơn cũ không có trường này). */
async function listOrders({ ref = null, status = null, source = null } = {}) {
    const query = {};
    if (ref) query.ref = ref;
    if (status) query.status = status;
    let rows = (await db.find(MODEL, query)) ?? [];
    if (source === "manual") rows = rows.filter((o) => o.source === "manual");
    else if (source === "auto") rows = rows.filter((o) => o.source !== "manual");
    return rows.map(_shape).sort((a, b) => b.createdAt - a.createdAt);
}

async function getOrder(orderId) {
    return _shape(await _get(orderId));
}

// ── Scheduler + khôi phục sau reboot ─────────────────────────────────────────────

/**
 * Đơn đang dở lúc panel restart. "paid"/"verifying" chạy lại từ đầu an toàn vì
 * chưa gửi gì. "sending" thì KHÔNG tự chạy lại — /science cộng dồn, chạy lại là
 * gửi thừa — nên đẩy sang chờ duyệt để bạn nhìn rồi quyết.
 */
async function restoreOrders() {
    const stuck = (await db.find(MODEL, {})) ?? [];
    for (const o of stuck) {
        if (o.status === "paid" || o.status === "verifying") {
            processOrder(o.orderId).catch(() => {});
        } else if (o.status === "sending") {
            await _patch(o.orderId, {
                status: "manual_review",
                error: `The panel restarted mid-send (${o.sent}/${o.total}). Sending again would add too much — check first, then decide.`,
            }).catch(() => {});
        }
    }
}

/**
 * Chờ các đơn đang gửi chạy xong (panel sắp chuyển sang node khác). Không ngắt
 * giữa chừng: /science cộng dồn nên một đơn "sending" không chạy lại được.
 * Trả về số đơn còn chạy khi hết timeoutMs (0 = đã rảnh).
 */
async function waitIdle({ timeoutMs = 90_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (running.size && Date.now() < deadline) await new Promise((r) => setTimeout(r, 500));
    return running.size;
}

/** Số đơn đang xử lý (preflight chuyển panel hiển thị). */
const runningCount = () => running.size;

function start() {
    restoreOrders().catch(() => {});
}

module.exports = {
    bus,
    check,
    quote,
    createOrder,
    checkManualToken,
    checkManualBadges,
    createManualOrder,
    processOrder,
    resolveManual,
    deleteManual,
    sendRest,
    listOrders,
    getOrder,
    restoreOrders,
    waitIdle,
    runningCount,
    start,
};
