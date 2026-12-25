# bot-panel — chuẩn làm việc cho mọi session

Claude Code tự nạp file này đầu mỗi session. **Mục 0 là luật bắt buộc**: không có ngoại lệ trừ khi
người dùng nói rõ trong chat.

> Repo `ArnTo-Shop/Panel` là **PUBLIC**. Không bao giờ ghi vào file này (hay bất kỳ file nào được commit):
> IP, node id, API key/token, mật khẩu, nội dung `.env`, tình trạng firewall/cổng mở. Những thứ đó nằm
> trong file hạ tầng riêng dưới đây — nó chỉ có trên máy của chủ dự án, không nằm trong git.

@~/.claude/bot-panel-infra.md

---

## 0. Luật bắt buộc

### Làm việc với người dùng
1. Trả lời bằng **tiếng Việt**. Identifier, lệnh, đường dẫn giữ nguyên.
2. **Không bàn lại quyết định người dùng đã chốt** (mục 6). Thấy rủi ro thì nói + hỏi, không tự đổi.
3. Làm đúng phạm vi được giao. Việc phát hiện thêm → báo (hoặc đề xuất task riêng), không tự sửa.
   Khi người dùng nói "chỉ điều tra / không sửa khi chưa có lệnh" thì tuyệt đối không sửa.
4. Ý tưởng **voice hosting trả theo giờ (panel ↔ ArnTo-Auto)**: cấm động vào khi chưa có yêu cầu rõ.
5. Báo cáo cuối luôn nói: đã kiểm bằng gì, **chưa** kiểm được gì, commit nào, **đã deploy hay chưa**,
   thứ tự deploy. Không nói "đã xong" cho thứ chưa chạy thật.

### Git
6. **Chỉ commit / push khi người dùng bảo.** Push thẳng nhánh chính (mọi VPS đứng trên nhánh đó; nút
   Rebuild chạy `git pull`). Nhánh chính: panel `main`, ArnTo-Auto `master`, ArnTo-Shop `main`,
   ArnTo-assistant `main`, ArnTo-SelfBot `master`, decor-site `master`.
7. `git add <đường dẫn cụ thể>` — **không** `git add -A` / `git add .`: session khác có thể đang sửa cùng
   checkout. Không commit file của session khác.
8. Trước khi làm trên một repo bot: `git fetch && git status -sb`. Checkout local có thể chậm hơn origin
   (người dùng commit từ máy khác) — làm trên bản cũ thì phải port lại lúc push.
9. Commit message: `Khu vực: câu tiếng Anh nói kết quả` (vd `Auto Badge: add accounts by hand, free,
   from the panel`), thân commit giải thích *vì sao*. Kèm dòng attribution theo hướng dẫn hệ thống.
10. Test/fixture không chứa chuỗi trông như token thật — GitHub push protection chặn (GH013). Ghép token
    giả lúc chạy. Đã lỡ commit thì amend trước khi push (commit sửa chồng lên không cứu được).
11. `panel-launcher`: người dùng tự commit/deploy/quản domain — không git init/push, không đụng DNS.
    `decor-site` phải giữ **public** (Vercel Hobby chặn repo private).

### Deploy & máy chủ
12. **Không tự deploy.** Panel deploy = người dùng bấm **Rebuild & Restart** trên panel. Deploy qua SSH
    chỉ khi người dùng nói rõ. Máy đang chạy panel không có SSH từ đây.
13. SSH vào VPS mặc định **chỉ đọc**. Không đổi UFW/firewall, DNS, cert, nginx, apt/sudo, pm2 của bot
    khi chưa được đồng ý. Không bao giờ đăng nhập VPS bằng mật khẩu. `scripts/panel-cli.js` (`exec`, và
    `post/put/patch/delete`) tính như SSH: mặc định chỉ đọc. Không bao giờ in/đọc ra key trong
    `~/.bot-panel/cli.json`.
14. Thứ tự deploy: **agent trước panel** khi agent đổi. Bot gọi route panel mới → **panel trước bot**.
    Bot phải announce cap bus mới → bot trước khi tính năng panel dùng được. Ghi thứ tự trong báo cáo.
15. **Không chạy server panel thật ở local** (`npm start`, `npm run dev:server`): `.env` local cũ còn
    webhook thật và thiếu `PANEL_NODE_ID`. Kiểm UI bằng mock server cô lập trong scratchpad (route/service
    thật + Discord giả, cổng 127.0.0.1:3999) hoặc bằng test.
16. Không xoá dữ liệu live (DB rows, dòng `.env`, message Discord, cert) khi chưa hỏi — liệt kê phần còn
    sót để người dùng quyết. Không gỡ / thêm probe vào overlay WireGuard.
17. Trước khi nói "VPS X sẵn sàng / bot Y chạy ở đâu": kiểm lại (`pm2 jlist`, SSH chỉ đọc). Vị trí bot
    đã đổi nhiều lần.

### Kiến trúc — luật cứng
18. **Panel không bao giờ gọi bot qua mạng.** Bot → panel: HTTP qua gateway agent
    `http://127.0.0.1:4201` với API key riêng của project. Panel → bot: **Discord bus** (lệnh ký HMAC
    trong kênh #api). Bot không có HTTP API cho panel (server HTTP của bot chỉ là trang ping "/").
19. Không `.env` nào hard-code nơi phía bên kia chạy (`localhost`, IP WireGuard). Panel và bot di chuyển
    độc lập, không cái gì tự di chuyển.
20. **Không xử lý riêng** cho arnto-auto / shop / assistant — mọi sửa phải chung cho mọi project.
21. Panel là **control plane**: không chạy pm2/git/nginx/shell của riêng nó. Mọi thao tác project đi qua
    agent của node đó bằng `server/services/executor.js` (một code path, không `if (isRemote)`).
    `executor.target(bot)` là nơi DUY NHẤT quyết định địa chỉ hoá project.
22. Chỉ data **cả hai phía** dùng mới lên panel (`shared.sqlite`); data chỉ bot dùng ở lại bot.
    Shared name mới = Declare trên trang Panel + `PANEL_SHARED` của bot + restart bot.
23. Payload bus chứa bí mật (link gift, DM voucher…) phải `sealed: true`. JSON trong bus escape `<` `>` và
    non-ASCII (`busJson` trong `discordBus.js` + `bot-lib/PanelBus.js` — giữ hai bên giống nhau).
24. Không bao giờ hạ fencing **epoch**; không rollback `PANEL_NODE_ID`.
25. `node.host` là địa chỉ PUBLIC (dùng làm endpoint WireGuard + egress proxy) — không bao giờ loopback;
    panel→agent dùng `node.controlHost`.
26. Root-jail của agent (`agent/utils/paths.js`), `/self/*`, `PANEL_DIR`, `LAVALINK_DIR` không bao giờ
    nhận đường dẫn từ request. Agent không cài package (apt/Java) từ HTTP call.

### Code
27. **Trước khi commit** chạy `npm run lint` (bắt identifier dùng mà không khai báo — Vite/Node không bắt)
    + test liên quan (mục 4). Service mới/logic mới → thêm `scripts/<tên>.test.js`. Đụng data → thêm
    `node scripts/verify.js`.
28. Code giống code xung quanh: **ngôn ngữ comment theo file** (badge/quest/pricing viết tiếng Việt; phần
    lớn service mới hơn viết tiếng Anh), comment giải thích *vì sao* + lịch sử sự cố, đúng mật độ của file.
29. **Toàn bộ site panel luôn bằng tiếng Anh** (luật của người dùng, 2026-10-20). **Bất kỳ giá trị nào
    hiển thị lên giao diện panel đều phải tiếng Anh**: nhãn, nút, tiêu đề, placeholder, tooltip, hint,
    toast/Notice, hộp xác nhận, tên trạng thái, số đơn vị/ngày giờ định dạng, VÀ mọi chuỗi server trả về
    mà trang hiển thị — message lỗi của route `/api/<x>`, trường `error`/`reason`/`note` hệ thống ghi vào
    record, thông báo chuông, log, kết quả kiểm tra, nhãn sinh ra trong service.
    - Chuỗi vừa lên panel vừa tới khách (vd `error` của đơn badge cũng webhook về ArnTo-Auto): **không**
      đổi text khách đang nhận một cách lặng lẽ — panel lưu/hiển thị tiếng Anh (hoặc mã), bot tự diễn đạt
      tiếng Việt cho khách; nếu phải đổi phía bot thì nói rõ với người dùng.
    - Chỉ hiển thị nguyên văn (không dịch) nội dung do người/khách nhập hoặc lấy từ Discord: tên decor,
      tên sản phẩm/dịch vụ, ghi chú, nội dung message soạn trên trang Messages/Webhooks, tên kênh/role.
    - Text khách thấy trong bot = tiếng Việt. Lỗi của `/api/external/*` mà CHỈ bot đọc có thể tiếng Việt.
    - Lỗi đi cả hai phía mang hai câu: `err.message` tiếng Anh (lưu vào record, hiện trên panel) và
      `err.vi` câu tiếng Việt cho bot/khách — route external và payload bus gửi `err.vi ?? err.message`.
    - Record lưu TRƯỚC khi chuyển sang tiếng Anh vẫn giữ `error` tiếng Việt; dữ liệu không bị sửa. Router
      của trang (`/api/quests`, `/api/badges`) dịch khi trả ra bằng `router.use(englishJson)`
      (`server/services/legacyText.js`). Router mới hiện `error` từ record cũ → dùng nó; đổi câu lỗi
      tiếng Việt cũ nào → thêm vào bản đồ trong file đó. Không gắn vào router `/api/external/*`.
    - Số và tiền chỉ định dạng qua `client/src/utils/format.js`: `fmtNum` → `1,234,567`, `money` →
      `1,000,000 VND` (người dùng chọn 2026-10-20); không có giá trị → `—`. Không dùng `vi-VN` / `đ`.
    - Trang CTV hiển thị tên **Resellers**. Code mới hay sửa một trang: không để lọt chuỗi tiếng Việt nào
      ra UI — grep ký tự có dấu trong phần đã đụng trước khi commit.
30. Trang theo vai trò: key phải có ở **cả** `server/services/accessRoles.js` `PAGES` (+ mặc định của từng vai trò
    trong `DEFAULTS`) và `client/src/context/access.js` `STAFF_PAGES`, route mount bằng `pageAuth("<key>")` (trang mở cho
    mọi người đăng nhập — User information, Tools — nằm ở `OPEN_PAGES` của cả hai file, mount bằng `signedInAuth`). Phần
    của một trang giữ lại theo vai trò (tiền, nội dung hàng, xoá…) = một **grant** trong `accessRoles.GRANTS`: server lọc
    bằng `hasGrant(req.auth, key)` / chặn bằng `grantAuth(key, "…")`, client `useAuth().has(key)`. Thao tác cho không
    / tốn tiền (đơn miễn phí…) = **owner only** (`req.auth.kind === "owner"`, client `useAuth().isOwner`).
31. Output Discord của panel → `panelLog.add(kind, text)`. `DISCORD_ALERT_WEBHOOK` chỉ dành cho cảnh báo
    hết hạn / nhắc gia hạn của khách (có thể khách thấy) — không bao giờ IP, lỗi, log ở đó.
32. Chuyển một lời gọi từ exec sang HTTP (hay ngược lại) **không đổi shape** API mà UI đang destructure.
33. Xoá import / destructure → grep cả nháy đơn lẫn nháy kép rồi chạy lint. Xoá chính xác chuỗi, không
    dùng regex nuốt cả khối.
34. Không đặt tên hàm module-level là `process` (che `process.env` — đã làm chết mọi đơn badge một lần).
35. Token khách luôn lưu mã hoá aes-256-gcm; `_shape()` bỏ token khỏi mọi response; không log token.
36. Ảnh trên Discord: không dùng KhaiDevApi — render trong bot (sharp) hoặc URL CDN Discord. QR VietQR:
    bot tự vẽ bằng gói `qrcode` từ chuỗi EMVCo, như pokezone-pay (ArnTo-Auto `functions/vietQr.js`);
    không dùng ảnh `img.vietqr.io` (giờ trả SVG, Discord không hiện).
37. **Không thêm lại** những thứ đã gỡ có chủ đích: hệ thống Robux; Embeds/message templates
    (`client.ui`); badge reader (đọc hộ) + phụ phí non-Nitro; đọc lại badge sau khi gửi; dòng "Backup sent"
    trong panel log; Integrations/HTTP API trong bot; Cloudflare.
38. Không xoay IP proxy giữa lúc một quest đang chạy (lease trong `proxyPool`); không sửa 429 bằng cách
    xoay trong vòng heartbeat.

---

## 1. Dự án là gì

**bot-panel** = web panel (Express + React/Vite) để:
- quản lý bot Discord và website của khách trên nhiều VPS (tạo từ git, start/stop, .env, file, log,
  domain + SSL, egress proxy, di chuyển giữa node, metrics, Lavalink, backup);
- chạy các hệ thống bán hàng của shop **ArnTo**: Orders, Stock (/kho, /giao), Vouchers, Ticket Menus,
  Supporters, Resellers (CTV), Messages + Webhooks (soạn kiểu Discohook), Decors, Pricing, Auto Quest,
  Auto Badge, Auto Deco Gift.

**Đăng nhập:** đúng **một** tài khoản owner = `ADMIN_USERNAME` + `ADMIN_PASSWORD_HASH` trong `.env`
(không có bảng users), chỉ dùng được trên thiết bị đã duyệt (`ownerAccess.js`, mục 6). Mọi người khác đăng nhập bằng
Discord OAuth (redirect qua launcher) với một **vai trò** — admin / staff / supporter (mục 6 "Vai trò") — quyền
none/view/edit theo trang của vai trò, một session mỗi người; audit mọi thao tác. Trang chỉ-owner mãi
mãi: Terminal, Systems/Nodes, Panel manage, Git keys, Proxy/Proxies, Bots, Lavalink, Domains/Sites.

## 2. Repo liên quan (máy local)

| Repo | Đường dẫn local | Vai trò |
|---|---|---|
| panel (repo này) | `E:\Code\NodeJs\Discord\My_Projects\bot-panel` | panel + `agent/` + `bot-lib/` |
| ArnTo-Auto | `E:\Code\NodeJs\Discord\ArnTo\ArnTo-Auto` | bán tự động: AutoBank QR, Auto Quest, Auto Badge, Deco Gift; nhận `quest.event`, `badge.event`, `dm.send` |
| ArnTo-Shop | `…\ArnTo\ArnTo-Shop` | ticket, đơn `arnto_N`, /new /done, /menu, /supporter-*, /ctv-* |
| ArnTo-assistant | `…\ArnTo\ArnTo-assistant` | decor (/decor-load), /kho /giao, /voucher, /check server, gửi Messages, DM link gift |
| ArnTo-SelfBot | `…\ArnTo\ArnTo-SelfBot` | lệnh `$` (chỉ nhận từ bot ArnTo, Staff/Supporter, chính nó) |
| decor-site | `…\My_Projects\decor-site` | site tĩnh trên Vercel, đọc snapshot `data/*.json` |
| panel-launcher | `…\My_Projects\panel-launcher` | hàm Vercel 302 tới panel đang active (dựa vào `url` của `/api/health`) |
| arnto-link | `…\My_Projects\arnto-link` | hàm Vercel nhận OAuth callback của app ArnTo-Check (Server Check), gửi code cho panel phía server, 302 về Discord |

GitHub (2026-12-16): repo của chủ (panel = `Panel`, ArnTo-*, decor-site = `Decoration-Site`, panel-launcher =
`Panel-Launcher`) nằm trong org **`ArnTo-Shop`**; repo của khách nằm trong org **`ArnTo-Customer-Projects`** (org
cài ở Panel Settings → Integrations). `ArnTo-Shop` từng là tên cũ của org khách — remote nào của khách còn
`ArnTo-Shop/<repo khách>` là đang chạy nhờ redirect của GitHub.

Shop/assistant: `node_modules` là bản build Linux → không load được trên Windows (chỉ syntax-check);
better-sqlite3 của assistant không load trên Node máy này → stub QuickDB trong harness.

## 3. Kiến trúc

**Node & agent.** Mỗi VPS chạy `agent/` (pm2 `panel-agent`, cổng 4200, version trong
`agent/package.json`). Máy chạy panel có thêm pm2 `bot-panel`. `PANEL_NODE_ID` trong `.env` panel = node
panel đang ở (bắt buộc). Project git ở `{root}/{buyerID}/{botID}`, pm2 name `{buyerID}-{botID}`.
`bot.source === "local"` nghĩa là "đăng ký từ thư mục có sẵn" (có `localPath` tuyệt đối), KHÔNG phải
"chạy ở node local". `bot.buyerID` = Discord id khách (bắt buộc khi tạo bot).

**Di chuyển panel.** Panel chạy được trên bất kỳ node nào; người dùng chọn tay (Move Panel). Lease +
**epoch fencing**; agent nào cũng nghe gateway `127.0.0.1:4201` và chuyển tiếp tới panel đang giữ lease.
Mỗi node có domain riêng, DNS không bao giờ đổi (DNS ở Vietnix, không Cloudflare); node không chạy panel
302 về node đang chạy. Launcher trên Vercel là địa chỉ cố định. Proxy xoay đã whitelist IP của panel sẽ
chết khi panel đổi máy — cảnh báo người dùng trước khi move.

**Dữ liệu.**
- `data/panel.sqlite` — quick.db (`server/db/QuickDB.js`): mỗi collection là MỘT mảng JSON trong một ô,
  mỗi lần ghi viết lại cả mảng. Migration phải dừng panel và ghi mảng trong một thao tác.
- `data/shared.sqlite` — data dùng chung panel ↔ bot, một row mỗi record; kv nội bộ đặt tên `__xxx`
  (vd `__staff.settings`, `__ticketMenu`, `__messages.map`).
- `data/samples.sqlite` — metrics: raw 15s giữ 3 ngày, rollup 5 phút giữ 30 ngày (không được backup).
- Backup mỗi giờ lên Discord (template-style, gồm cả `.env` — người dùng đã chấp nhận); rollback bằng
  link message. Restore không hạ epoch, giữ `PANEL_NODE_ID` hiện tại.

**Discord bus.** Bot của panel post lệnh JSON đã ký HMAC (key của project đích) vào kênh #api trong
server "Kho"; bot trả lời trong kênh. Bot announce caps; panel tìm handler bằng `discordBus.handlerOf` /
`canHandle`. Panel đọc lại kênh lúc start + mỗi 5 phút để bắt reply bị lỡ; lệnh quá 3 ngày = failed.

**API key & callback.** Mỗi project có key riêng (Panel Settings → API Keys). Route external:
`/api/external/*` sau `apiKeyMiddleware` (`req.apiCaller.botId`). Sự kiện về bot (quest/badge) đi qua
`callbackService` theo project chủ sở hữu.

**Proxy.** `/proxy` (Egress Proxy) = ghim IP public của **một bot** về một VPS bằng proxychains.
`/proxies` (Proxy Pool) = proxy mà **chính panel** đi ra (Auto Quest, Auto Badge). Đăng ký bất kỳ proxy
nào ở `/proxies` (priority `custom`) là thắng hẳn pool node → mọi account đổi IP.

**Lavalink.** Mỗi node có Lavalink do panel quản (`~/lavalink`, pm2 `lavalink`), một config chung, tự
update 02:00 Asia/Ho_Chi_Minh từng node một. `renderYaml()` phải **deterministic** (drift = so sha256);
`applyEdits()` splice theo byte range, bỏ qua field không đổi; node đang dừng không bao giờ bị update khởi
động lại.

## 4. Bản đồ code & kiểm tra

```
server/index.js            mount route, captureConsole → panelLog, start background services
server/routes/*.js         /api/<x> (pageAuth) và /api/external/<x> (apiKeyMiddleware)
server/services/*.js       logic; *Store.js = lưu trữ; executor.js = mọi thao tác qua agent
server/middleware/auth.js  authMiddleware (owner), pageAuth(page), isOwnerToken
client/src/pages/*.jsx     một trang mỗi file; client/src/components/ui = UI kit dùng chung
client/src/context/        AuthContext (useAuth, usePageAccess), access.js (STAFF_PAGES)
agent/                     agent chạy trên mọi VPS (routes/ + services/ + utils/paths.js)
bot-lib/                   PanelBus.js, QuickDB.js — copy vào extensions/ của bot, giữ giống hệt
scripts/*.test.js          test chạy bằng node, không framework; inventory.js + verify.js
```

**Mẫu code server:** lỗi = `_err(message, status, extra)` → route `if (err.status) return
res.status(err.status).json({ error: err.message })`, còn lại `next(err)`. Service export object hàm;
background job đi qua `lifecycle` (dừng khi panel đang move).

**Mẫu code client:** `api` (axios) từ `client/src/api/client`; UI kit `PageHeader`, `Notice`, `Modal`,
`Field`, `StatusBadge`, `EmptyState`, `Icon`, `Toggle`, `SearchInput`, `DataTable`, `StatCard`; class
`page fade-in`, `card`, `input`, `chip`/`chip active`, `btn-primary|btn-ghost|btn-danger` + `btn-sm`;
màu chỉ dùng token CSS (`--text-muted`, `--warning-bg`, `--info`…). Quyền: `usePageAccess(key).canEdit`.

**Mẫu test:** stub module qua `require.cache` (`stub("services/x", {...})`), db in-memory cùng ngữ nghĩa
QuickDB, router express trên cổng 0, in `✓/✗`, exit code ≠ 0 khi fail. Xem
`scripts/questMonthly.test.js`, `scripts/badgeManual.test.js`.

**Lệnh kiểm tra:**
```
npm run lint                          # bắt buộc trước mọi commit
node scripts/<feature>.test.js        # test của phần vừa sửa
node scripts/sampleStore.test.js      # metrics / rollup
node agent/utils/paths.test.js        # root-jail của agent
node scripts/lavalinkConfig.test.js   # renderYaml deterministic
node scripts/verify.js                # mất data so với scripts/snapshots/baseline.json (gitignored, mỗi máy một bản)
cd client && npx vite build --outDir <thư mục tạm ngoài repo>   # kiểm client build được
```
Re-take baseline (`node scripts/inventory.js --save=baseline`) chỉ sau khi mọi dòng LOST đã được giải
thích — re-take là "hợp thức hoá" trạng thái hiện tại.

## 5. Bẫy đã gặp (mỗi cái đã tốn thời gian hoặc data thật)

- **pm2 env rò rỉ:** pm2 export cả `pm2_env` của tiến trình vào environment và CLI đọc lại — biến env
  THẮNG flag. `max_memory_restart` của agent từng đè giới hạn của mọi bot (Lavalink chết mỗi 30s).
  `runPM2()` unset `PORT`, `max_memory_restart`; thêm key rò rỉ mới vào `PM2_ENV_LEAKS`.
  pm2 CLI còn chép **env của chính nó** vào app nó start → đến agent 1.13 mọi bot có `AGENT_API_KEY`. Lệnh
  nào chạy code project (pm2 start, install, `git pull`, terminal) phải dùng `projectEnv()`
  (`agent/utils/projectEnv.js`). Mật khẩu tunnel egress trong thư mục bot = `proxySecret(key)`, không bao giờ là key.
- **Daemon pm2 cũ làm chết HTTP outbound** sau reboot, `pm2 restart` không chữa: `pm2 delete` → start lại
  với `--interpreter` tuyệt đối → `pm2 save`.
- **Watermark ban đầu của job incremental phải lấy từ data**, không từ hằng số retention (đã mất 4 ngày
  metrics). SQLite `GROUP BY` theo alias trùng tên cột nguồn → đặt tên alias khác (`bucket`).
- **Context đổi giá trị đầu từ mặc định dùng được sang `null`** → kiểm mọi consumer ở render đầu.
- **Discord viết lại custom emoji** mà bot post không dùng được → chữ ký bus hỏng. Đã fix bằng escape.
- **ArnTo-assistant `allowedMentions.parse` không có "roles"** → `<@&role>` im lặng trừ khi send tự truyền
  `allowedMentions.roles`. Shop thì parse roles. Role ID cứng phải kiểm còn tồn tại trước khi tin.
- Shop/Assistant rời mọi guild trừ guild chính khi ready/guildCreate — guild bus chỉ được giữ nhờ
  `PANEL_BUS_GUILD_ID`. discord.js 14.22+: dùng `Events.ClientReady`.
- **Tab trình duyệt mở trên domain panel cũ chỉ còn redirect** trông như đã logout và không sửa được gì
  (browser bỏ `Authorization` khi redirect cross-origin) → mở địa chỉ hiện tại, đăng nhập lại.
- Health-check proxy không dựa vào một echo service (ipify từng chậm 16s qua proxy vẫn tốt).
- Thêm node vào mesh WireGuard cũng thêm vào pool egress quest mặc định → xáo IP từng account
  (`questProxy: false` nếu cần giữ).
- Proxy xoay của nhà cung cấp VN có thể tự xoay theo timer của họ — panel không chặn được.
- Lệnh tiếng Việt / Unicode trong bus vẫn ổn; nghi ngờ lỗi chữ ký thì đọc kênh + verify lại, đừng đoán.
- Heredoc qua Bash tool làm hỏng `\r\n`, `\x1b` trong chuỗi → dùng Edit/Write hoặc file script. `/tmp`
  của Git Bash khác Python Windows → dùng thư mục scratchpad.
- **Một token user cho hai bot:** `TOKEN` của ArnTo-SelfBot = `SELF_BOT_TOKEN` của ArnTo-assistant (gọi shop Discord:
  /decor-load, /decor-import, Import decor trên panel). Token chết = SelfBot offline (mọi lệnh `$`: `$d`,
  `$m`/`$mn`/`$n`, `$on`, `$rq`, `$wh`) **và** các lệnh shop của assistant 401. Ngày 2026-12-02 Discord thu hồi token này sau
  khi nó được dùng thêm từ máy dev (IP khác) + gọi storefront → **không bao giờ dùng token user của production từ máy local**;
  cần thử thì hỏi trước hoặc chạy qua bot trên VPS của nó. Đổi token = sửa `.env` của CẢ HAI rồi restart cả hai.

## 6. Quyết định người dùng đã chốt (không bàn lại)

- **Ngôn ngữ panel:** toàn bộ site panel và mọi giá trị hiển thị trên đó bằng tiếng Anh (luật 29);
  tiền hiển thị kiểu `1,000,000 VND`.
- **Kiến trúc:** panel & bot di chuyển độc lập; bus Discord thay HTTP; không Cloudflare; mỗi node một
  domain; chọn node đích bằng tay (không auto-election); không special-case bot ArnTo.
- **Tài khoản:** một owner trong `.env`; mọi người khác = Discord OAuth; panel không bao giờ cho/lấy role Staff.
- **Vai trò** (2026-12-20, thay quyền tick từng trang cho từng staff): 4 vai trò — **owner** (tài khoản `.env`, toàn
  quyền), **admin**, **staff**, **supporter**. Owner sửa bảng quyền của admin/staff/supporter ở **Panel Settings → Access**
  (`accessRoles.js`, kv `__access.roles`; mỗi trang none/view/edit + grant); trang/grant chưa lưu lấy mặc định. Mặc định
  (thiết kế của người dùng): **admin** = cả mục Shop được sửa, Auto Services chỉ xem, các mục khác không thấy; **không xoá
  order, không xoá seller** (grant `orders.delete`, `sellers.delete` — chỉ owner); xoá trong supporters/stock/resellers… được.
  **staff** = như admin nhưng không thấy revenue, Supporters chỉ xem và **không thấy tiền** (số dư, lương, lịch sử, tài khoản
  ngân hàng — grant `supporters.money`), Sellers chỉ xem. **supporter** = Server Check, Orders, Buyers, Transcripts, Stock
  **chỉ xem**, Stock không thấy nội dung hàng (grant `stock.items`), chỉ số lượng / ai giao. Ai vào: admin = owner thêm tay,
  không cần role Discord; staff = owner thêm tay, vẫn phải có role Staff; supporter = **tự động** mọi supporter đang hoạt
  động trên trang Supporters, phải còn trong server shop, bị gỡ khỏi danh sách = mất quyền ngay request sau. Có ở cả bảng
  staff lẫn supporter = theo bảng staff. Staff cũ đều thành vai trò staff (cột `perms`/`grants` cũ giữ, không dùng).
  Trang mở cho mọi người: **User information** (`/me` — trang mặc định sau khi đăng nhập, cả owner) và Tools. User
  information: tên, avatar, ID, vai trò, trang được dùng, phiên + lịch sử đăng nhập, thao tác gần đây; ai có trên trang
  Supporters thấy thêm số dư, lịch sử lương, tài khoản nhận tiền của chính mình (chỉ xem). Quyền trên bot Discord: để sau.
- **Đăng nhập owner theo THIẾT BỊ** (2026-11-02, người dùng đổi từ IP sang thiết bị cùng ngày — server chỉ thấy IP
  mạng, không thấy IP thiết bị; IP mạng thì cả Wi-Fi dùng chung và đổi theo mạng): acc owner chỉ dùng được trên thiết
  bị (trình duyệt) đã duyệt = khoá ngẫu nhiên trong cookie httpOnly `bp_owner_device`, panel chỉ lưu sha256; kiểm ở
  **mọi request** (token mang sang máy khác = 401; đổi mạng không sao). Thiết bị mới + đúng mật khẩu → bot panel đăng
  Allow/Deny **ping @everyone** vào **kênh panel log `1497117161079181433`** (mặc định, `OWNER_APPROVAL_CHANNEL_ID` đổi
  được; server riêng chỉ có chủ — ai bấm cũng tính là chủ, người dùng chốt không kiểm người bấm); vẫn cần mật khẩu, sai
  mật khẩu không bao giờ lên Discord (5 lần/15 phút/IP). Allow = nhớ thiết bị (quên sau 30 ngày không dùng); Deny = IP
  đó không xin lại được 24h. Xoá dữ liệu trình duyệt / ẩn danh / trình duyệt khác / move panel sang domain khác =
  thiết bị mới. `ADMIN_ALLOWED_IPS` (`.env`, IPv6 theo /64) = mọi thiết bị từ IP đó vào được = lối thoát khi
  Discord/bot chết. Request qua gateway agent không được tin `X-Real-IP`. Bot panel phải ở trong server log.
- **CLI access key / panel-cli** (2026-11-17): Claude (hay CLI bất kỳ) vào panel không cần SSH key bằng
  `scripts/panel-cli.js` (`login`, `nodes`, `bots`, `get/post…`, `exec --node|--bot -- <lệnh>`). Script tự sinh key,
  panel chỉ lưu sha256; xin key qua **Discord Allow/Deny** (kênh duyệt owner, ping @everyone, mã trên Discord phải khớp
  mã trong terminal), hạn chọn lúc bấm Allow: 7 / **30 (mặc định)** / 90 ngày / không hạn. Key **luôn Full** = owner
  (mọi trang + shell mọi node qua Terminal WebSocket), không cần thiết bị đã duyệt; mọi thao tác ghi và mọi lệnh exec
  vào panel log. Ai cũng gửi được yêu cầu (người dùng chấp nhận): 3 lần/IP/15 phút, tối đa 3 yêu cầu chờ, Deny chặn
  IP 24h, công tắc "Accept new requests" + Revoke ở Panel Settings → Security. Key nằm ở `~/.bot-panel/cli.json` của
  từng máy, không bao giờ commit/in ra.
- **Backup:** `.env` đi kèm mỗi backup dạng plain text (đã chấp nhận rủi ro); rollback bằng link message.
- **Panel log:** mọi thứ vào `DISCORD_PANEL_LOG_WEBHOOK` trừ cảnh báo hết hạn/gia hạn của khách.
- **Lockfile** (2026-11-04): `package-lock.json` của root, `agent/`, `client/` được **commit** — mọi VPS cài đúng bộ
  version đã test (trước đó lockfile bị ignore: `npm install` trên VPS giữ nguyên gói con cũ dính lỗ hổng dù đã nâng range).
  Mọi lệnh cài deps của chính panel/agent (`update:deps`/`install:agent` mà Rebuild chạy, update agent trong
  `agent/routes/self.js`, `setup-agent.sh`) dùng `npm install --no-save`: cài theo lockfile, không ghi lại nó (lockfile bị
  sửa trên VPS = `git pull` lần sau từ chối merge). Không dùng `npm ci` (xoá `node_modules` trước — Rebuild phải cài tại
  chỗ để lỗi mạng không để panel đang chạy mất deps). Đổi dependency = `npm install <gói>` thường ở máy dev rồi commit cả
  `package.json` lẫn `package-lock.json` của thư mục đó.
- **Lavalink:** bỏ qua bản cài tay cũ; update 02:00 VN từng node; agent không cài Java.
- **Auto Badge:** game badge (Game Time/Variety) BÁN CHO MỌI acc, có Nitro hay không (2026-10-21; trước đó
  chỉ Nitro), đọc bằng token chính khách, không reader; acc chưa có thành tựu nào (Discord 404 cả hai
  đường) tính là 0; gửi xong là xong (không đọc lại); đã có mốc mà mua = mất tiền (forfeit); lỗi đọc → chờ
  duyệt tay, không tự tịch thu. Đơn **thêm tay** trên trang /badges: owner only, miễn phí, acc không đọc
  được thì owner nhập giá trị hiện tại; không bao giờ forfeit (chỉ Retry/Cancel). Đơn tay đã dừng (token dead / needs
  review / error / cancelled) mà **chưa gửi được phiên nào** → owner **Delete** được trên /badges (2026-12-03): xoá luôn
  đơn `arnto_N` của nó trong sổ Shop — Shop xoá trước (bus `order.delete` kèm `externalId`), Shop từ chối thì panel giữ nguyên.
- **Auto Quest:** pause là một công tắc toàn cục (đơn mới vẫn lưu, chưa chạy); "Run now" không tính là
  lượt chạy theo lịch; lỗi token monthly lưu ở key riêng `quest_monthly_outcome`.
- **Deco Gift:** Auto host việc bán, chỉ nói chuyện với panel; panel nhờ Shop tạo đơn `arnto_N`;
  assistant DM link gift (payload sealed); tối đa 5 decor/đơn; đơn tạo trên web panel luôn theo giá Gift.
- **Decor:** cờ bán `noLoginWithNitro` / `noLoginWithoutNitro` / `noGift` nằm trên record decor; deploy
  assistant TRƯỚC (`/decor-load` xoá cờ nếu bản cũ). **Giá gift bundle theo tổ hợp deco lẻ** (2026-10-21):
  khoá = giá Discord Nitro của từng deco × số lượng (`gift-bundle-set`, vd `66000x2`, `66000x1+99000x1`),
  mỗi tổ hợp một giá — KHÔNG theo tổng giá bán gift lẻ nữa (đổi giá lẻ từng làm bundle mất giá). Panel và
  `/decor-find` của assistant phải dựng khoá giống hệt nhau; deploy panel TRƯỚC assistant.
- **Ticket menus:** quản cả dịch vụ + sản phẩm; owner = project import đầu tiên; `/menu` thay lệnh cũ.
- **Stock:** /kho trên ArnTo-assistant quản mọi thứ trừ TẠO loại sản phẩm (chỉ panel).
- **Supporters / CTV:** Supporter = role của bot (/supporter-*); Staff = owner trao tay. CTV trả theo
  từng đơn, admin thêm tay. Giá CTV cho đơn auto (2026-10-21): **giá riêng từng món** đặt cạnh giá
  thường — Quest lẻ + gói tháng, từng mốc Badge, từng bậc gift / tổ hợp bundle; áp cho CTV đang hoạt
  động trên trang Resellers ở cả 4 nơi (Quest, Badge, Deco Gift trên Discord, Deco Gift tạo trên web);
  để trống = giá thường. Đơn ticket vẫn theo kênh giá CTV của owner.
- **Người làm hộ seller** (2026-12-19): seller có danh sách **Delegates** trên trang Sellers (sửa = vai trò có Sellers edit, mặc định admin) — admin làm
  hộ seller khi seller bận (vd người thân). Tiền delegate cộng/trừ cho supporter (`/supporter-add`, `/supporter-deduct`,
  Adjust trên trang Supporters — chọn sẵn) tính là **seller đó nợ**; delegate tự làm đơn thì **không nhận lương** trong
  `/done` (giống seller); lịch sử vẫn ghi delegate là người làm. Một người làm hộ đúng một seller, không là seller.
  `/supporter-pay` giữ nguyên (trả hết một lần). Delegate KHÔNG phải seller thứ ba: đơn, doanh thu, QR vẫn theo seller.
- **Xoá đơn shop** (2026-10-26): xoá được đơn ở **mọi trạng thái** (trừ Deco Gift — Auto quản), không báo
  khách; xoá = gỡ khỏi `orders`, `monthlyOrders` (thống kê tháng), lịch sử + `spent` của buyer,
  tin waiting-list — một hàm `deleteOrder` của Shop cho cả `/order-remove` lẫn panel (bus
  `order.delete`). Nút Delete trên trang Orders: grant **Delete orders** (`orders.delete`) — mặc định chỉ owner.
- **Forms** (2026-10-27): trang Forms quản **toàn bộ** `/form` của ArnTo-assistant (nội dung, ô nhập, câu nhắc
  selfbot, role được xem, số ngày giữ); thông tin khách nhập chỉ nằm ở bot, không lên panel. Câu nhắc: assistant
  gửi `$rq <base64url>` rồi xoá, selfbot giải mã và gửi đúng câu đó. Settings (role xem, số ngày) = grant **Form settings** (`forms.settings`, mặc định admin + staff có Forms edit).
- **Deliveries / giao tay** (2026-11-10): trang Deliveries quản các **loại hàng giao tay** của `/giaotay` (ArnTo-assistant):
  người dùng tự soạn mọi tin bot gửi; mỗi loại là **cần xác nhận** hoặc **không cần**; luật viết một lần (tab Rules), mỗi
  loại tick luật nó cần. Tin xác nhận, nút xác nhận và hàng đều **trong DM**; DM bị chặn → tin trong ticket kèm nút Thử
  lại, hàng không bao giờ hiện trong ticket. Đơn chỉ nằm ở bot, giữ **số ngày đặt theo từng loại hàng** (chốt vào đơn lúc
  gõ lệnh) rồi xoá; quá hạn mà khách chưa nhận → tin hết hạn + báo staff trong ticket. Giao hàng Kho (`/giao`) có cam kết:
  **chưa làm**, người dùng để sau.
- **Feed đơn auto** (2026-11-01): Auto Quest, Auto Badge, Deco Gift = **1 tin mỗi đơn** trong một kênh chung,
  sửa tại chỗ theo trạng thái, gửi bằng **webhook** của ArnTo-Auto (`ORDER_FEED_WEBHOOK_URL`), không phải bot đăng.
  Quest lẻ: đăng lúc đã trả tiền, mỗi quest một dòng ⏳→✅; quest tháng: 1 tin mỗi lượt chạy. Badge giữ mọi DM.
  Deco Gift không vào waiting-list của Shop nữa (Auto gửi link tin feed làm `statusUrl`). Log admin quest/badge và
  kênh staff Deco Gift giữ nguyên. Feed khách thấy: không tiền, không Nitro, không link gift.
- **Đơn auto vào Orders** (2026-11-01): mọi đơn Auto Quest (lẻ + tháng) và Auto Badge — kể cả đơn thêm tay trên
  /quests, /badges (tính **giá thường**, người mua = acc nếu không có ref) — là đơn Shop `arnto_N`, seller **KhaiDev**,
  `source` autoQuest / autoQuestMonthly / autoBadge. Panel giữ sổ (`autoShopOrders.js`, outbox qua bus `order.record`),
  Shop ghi im lặng (không waiting-list, không DM; role vẫn cấp khi hoàn tất). Tiền tính **lúc xong đơn** (tháng: lúc
  trả); badge tịch thu = completed, hoàn/huỷ = cancelled. Đơn có `source` không Done/Cancel/Delete/Edit tay trên Orders /
  `/order-remove` — ngoại lệ duy nhất: hệ thống chạy đơn tự xoá nó (Delete đơn badge tay ở trên). Đơn cũ:
  badge ghi đủ, quest tháng ước từ gói còn trên panel, **quest lẻ cũ bỏ** (không có giá).
- **Buyers** (2026-11-01): trang /buyers = mọi khách + hồ sơ kiểu `/me` + xếp hạng theo Month/Year/All time/khoảng ngày
  (giờ VN, đơn tính theo ngày đặt). Số liệu tính từ `orders` trên panel (giống Orders), **không** từ `buyers` của Shop.
  Trang staff riêng `buyers`; tiền chỉ hiện với owner/staff có "See revenue" (`orders.revenue`), không có thì xếp
  hạng theo số đơn hoàn tất và không gửi số tiền nào.
- **Transcripts** (2026-11-02): trang /transcripts = danh mục kênh transcript của Shop để tìm (số ticket, khách, lý do,
  mã đơn, kỳ theo ngày đóng). File **ở nguyên trên Discord**; panel chỉ giữ danh mục, không lưu chat. Mở file **qua bus
  Shop** (`transcript.get`, kết quả sealed) — người dùng chọn cách này thay vì cho bot panel vào server shop. Panel
  stream các mảnh gzip cho trình duyệt, trang xem chạy với CSP `sandbox` (origin null), URL mang vé xem 15 phút
  (không bao giờ là token đăng nhập).
- **Messages:** staff chỉ post trong server shop, kênh họ có View + Send; server map tải 1 lần/ngày +
  nút Reload (1 lần/10 phút cho mọi người); Sent giữ 3 ngày.
- **Robux:** đã xoá hẳn khỏi ArnTo-Auto. **Message templates/Embeds:** đã gỡ khỏi panel và mọi bot.
- **Customer projects** (2026-11-13): mọi thứ cho project của khách (đồng bộ tên theo ID bot, kênh log/backup trong
  Kho, danh sách dọn Bots → Retired, repo trong GitHub org ở Bots → Repos) chỉ chạy khi project được **bật Customer
  project** — project cá nhân/nhóm không bao giờ bị đụng. Có project khách
  chạy vĩnh viễn: không logic nào được giả định có `expiresAt`. Xoá webhook + thu hồi API key ngay khi project bị xoá;
  kênh, repo thì chủ tự bấm (không tự xoá).
- **Tên repo khách** (2026-11-17, thay "repo không bao giờ bị đổi tên" của 2026-11-13): panel **tạo** repo khách (Bots →
  Repos → New repo: repo **private, trống**, chủ tự push) và đặt tên theo **mẫu** — mặc định `{username}-{botname}`
  (username Discord của khách + tên bot trên Discord), chủ sửa mẫu ở Panel Settings → Integrations. **Mỗi tuần** (thứ Hai
  04:30 VN) **mọi repo khách** trong org được kiểm và **đổi tên** theo mẫu khi tên khách/bot đổi — kể cả repo cũ đặt tay.
  Repo có **tên riêng** (chủ đặt) thì giữ nguyên mãi. Không đổi: repo không còn project nào dùng, repo archived, repo nhiều
  project khách dùng chung. Đổi tên xong phải sửa `repoUrl` của project **và** origin của checkout trên node (agent ≥ 1.15.0,
  `POST /git/remote`) — redirect cũ của GitHub chết khi repo khác lấy tên đó, checkout sẽ kéo code của khách khác. Tên
  GitHub còn redirect = đã có người dùng (lấy `-2`). Kênh Kho vẫn theo `baseName` như cũ.
- **Customer role** (2026-11-14): role của khách đang dùng dịch vụ (ID ở file hạ tầng/settings) tự cấp cho buyer có
  project khách đang chạy (cả website/service, cả project vĩnh viễn), tự gỡ khi hết hạn/xoá/tắt Customer. Chủ gỡ tay
  (trên Discord hay nút trên panel) = **không bao giờ cấp lại**, kể cả khi mua mới, tới khi bấm Allow again. Người được
  cấp tay mà không phải khách thì không đụng. Phần Discord do bot ArnTo-Shop làm qua bus `role.members` / `role.set`.
- **Tools** (2026-12-01): tính năng nhỏ lẻ nằm trong **Extras → Tools** (`/tools`), mỗi tool một dòng trong
  `client/src/pages/tools/registry.js` — không thêm trang/mục sidebar riêng. **Mở cho mọi người đăng nhập được panel**
  (2026-12-20, trước đó owner only) — mọi vai trò: Tools là trang mở (`OPEN_PAGES` ở `accessRoles.js` +
  `client/src/context/access.js`, route `signedInAuth("tools")`), không có trong bảng quyền; thao tác ghi của staff vẫn
  vào audit. Thứ chỉ owner được thấy vẫn của owner: phần "On this panel" của
  Discord ID / Webhook / Server lookup (project, `.env`, settings) không gửi cho staff; mỗi staff chỉ thấy/xoá lượt tải
  video của mình, owner thấy hết kèm tên người tải. Tool mới không được để lộ dữ liệu trang chỉ-owner cho staff — kiểm
  `req.auth.kind` ở server.
  Trang có ô tìm kiếm theo tên/mô tả/`keywords` (từ khoá không hiển thị, được viết tiếng Việt không dấu); phần
  con của một tool (vd từng codec của Encode / Decode) khai báo trong `variants` để tìm ra riêng.
  **Tool không lưu dữ liệu gì** (2026-12-06): không `localStorage`/`sessionStorage`, không lịch sử, không "nhớ lần trước" —
  mỗi lần mở là trạng thái mặc định; kết quả chỉ sống trong trang đang mở. Server chỉ giữ thứ tool cần để chạy (cache tỷ
  giá / danh sách ngân hàng, file video tải xong 1 giờ). `ToolsPage` xoá các key `tools.*` mà bản cũ đã để lại.
- **Video downloader** (2026-12-01): yt-dlp + ffmpeg chạy **trên máy đang chạy panel** (ngoại lệ có chủ đích của
  luật 21 — không qua agent); panel tự tải bản chính thức từ GitHub (yt-dlp/yt-dlp, yt-dlp/FFmpeg-Builds), **kiểm
  sha256**, giữ ở `data/tools/` (không backup, không theo move); yt-dlp kiểm bản mới tối đa 1 lần/ngày khi có người
  dùng. Panel move đi → panel cũ bị fence **xoá sạch `data/tools`** ở máy cũ (người dùng chốt). Site chặn IP panel
  (bot check YouTube, 429, geo) → thử lại qua **Proxy Pool feature `download`** (lease cả lượt tải, không bao giờ
  node của chính panel); URL proxy chỉ đi qua file config 0600, không lên command line. File xong giữ 1 giờ, tải
  về bằng vé trong URL (chỉ route owner trả ra).
- **Rate limit nginx** (2026-12-04): agent ≥ 1.16.0 (`agent/services/nginxLimits.js`) giới hạn theo IP cho vhost panel
  (`/api/` 20 r/s burst 200; đăng nhập / xin key CLI 10/phút; `/api/health`, `/api/public/`, join 5 r/s; 64 kết nối; 429 trả
  JSON) và **mọi site khách, kể cả site đang chạy** (30 r/s burst 300 theo IP + site, 128 kết nối) — tắt từng site ở Website →
  Edit config → Rate limit. IP mọi node + dải WireGuard không bị tính (panel đẩy qua `POST /nginx/limits`). Vhost chỉ nhắc tới
  zone khi zone đã qua `nginx -t` (thiếu zone = mọi reload trên node hỏng). Chỉ chống flood HTTP từ ít IP; flood tầng mạng là
  việc của nhà cung cấp VPS. fail2ban: mục dưới.
- **fail2ban** (2026-12-05): agent ≥ 1.17.0 (`agent/services/fail2ban.js`) viết jail riêng `bot-panel-limit`
  (`jail.d/bot-panel.conf` + filter) chỉ bắt dòng nginx `limiting … by zone "bp_*"`: 50 lần bị từ chối trong 1 phút → chặn
  cổng **80/443** 1 giờ, tái phạm tăng dần tối đa 1 ngày (không bao giờ vĩnh viễn); không bao giờ chặn SSH / cổng agent.
  ignoreip = loopback + IP mọi node + dải WireGuard, thêm `%(known/ignoreip)s` (danh sách của admin máy đó) **chỉ khi**
  cấu hình máy có `[DEFAULT] ignoreip` — fail2ban gốc không có, khi đó `known/` làm fail2ban từ chối CẢ cấu hình (lỗi của
  1.17.0, sửa ở 1.17.1; agent đọc lại mỗi lần push nên admin thêm/bớt danh sách sau vẫn đúng). Agent chỉ
  reload jail của nó (`reload --if-exists`), chạy `fail2ban-client -t` trước, bị từ chối thì rollback; jail/ignore khác của
  máy không bao giờ bị đụng. Agent **không cài** fail2ban — `setup-agent.sh` cài và thêm `fail2ban-client` vào sudoers; node
  cũ phải cài tay (hỏi người dùng). Panel: thẻ **Blocked addresses** ở trang node (owner) + Unban; mỗi lần chặn / hết chặn
  = 1 dòng panel log (đọc từ lần push limits 10 phút; lần đầu sau khi panel start chỉ ghi nhận, không báo).
- **Tài khoản nhận tiền auto** (2026-12-06): owner quản cả danh sách tài khoản ngân hàng trên panel
  (Pricing → Payment account, owner only) và tick **một** tài khoản active dùng CHUNG cho mọi hệ thống thu
  tự động (Auto Quest lẻ + tháng, Auto Badge, Deco Gift, Auto Panel gia hạn/nâng RAM) — không chọn riêng
  từng hệ thống. Panel giữ danh sách (`paymentAccountStore`, key `payment_accounts`), trả tài khoản active
  kèm trong `/api/external/pricing` (`paymentAccount`); ArnTo-Auto đọc qua `functions/pricing.js`
  `paymentAccount()` (chung cache 60s), vẽ QR theo nó và lưu `payment.account` để embed hiện đúng. `.env`
  BANK_* của bot là **fallback** (panel sập / chưa chọn tài khoản) và vẫn là mốc "đã cấu hình" của Deco
  Gift — luôn giữ nó. AutoBank khớp tiền bằng mã CK, không theo tài khoản → đổi tài khoản chỉ đổi nơi QR
  trỏ tới; kênh log VietQR phải nhận báo có của tài khoản đó. Deploy **panel trước, Auto sau**.
- **Server Check** (2026-12-16): lệnh `/check server user:` nằm trên **ArnTo-assistant** = các server người đó **làm chủ**.
  **ArnTo-Check** chỉ là application Discord để khách liên kết (màn Ủy quyền) — không lệnh, không vào server, không chạy bot,
  không project trên panel; panel chỉ giữ Client ID/Secret của nó. Danh sách server lấy qua OAuth `identify guilds` →
  `/users/@me/guilds` cờ `owner`; kết quả **công khai** trong kênh. Dùng lệnh: **staff** (danh sách trang Staff) + **supporter đang hoạt động**; **không có danh sách admin riêng**. Huỷ liên kết: staff (`/check unlink`)
  hoặc trang **Server Check** (trang theo vai trò, edit); supporter vào panel với vai trò Supporter (mặc định chỉ xem). Chưa liên kết → bot ping người đó + link (ký cho
  đúng người, 24h) + nút **Thử lại** sửa tin cũ. Callback Discord đi qua **arnto-link** (Vercel, domain trung tính): gửi code cho
  panel **phía server** rồi 302 về **kênh ticket**; lỗi → trang báo lỗi tiếng Việt — trình duyệt khách không bao giờ thấy domain
  panel (domain callback thì Discord bắt buộc lộ). Domain panel chỉ nằm ở env `PANEL_DOMAINS` của Vercel, không commit. Token
  lưu ở panel (mã hoá), bot không lưu gì, panel không gọi bot. Deploy: panel → arnto-link → assistant.
  **Liên kết tự huỷ sau 7 ngày** kể từ lúc khách liên kết (2026-12-17): panel thu hồi ở Discord + xoá, như staff unlink (job
  mỗi giờ, và `/check` gặp liên kết quá hạn thì huỷ ngay); liên kết lại = tính lại 7 ngày.
- **Proxy API** (2026-12-25): panel làm nguồn proxy cho project bên ngoài: `GET /api/public/proxy?key=…` (`&id=`, `&format=txt`)
  trả `ip:port:user:pass` của một proxy đang bật ở `/proxies` (`proxySource.js`), **không bao giờ** IP VPS/node. Chỉ đọc: không
  lease, không rotate, không đổi trạng thái — panel vẫn dùng và xoay proxy như thường, bên gọi dùng ra sao không ảnh hưởng.
  Key riêng (bật / thay / tắt ở trang Proxies), không dùng API key của project (bot khách cũng có key đó).
- **Proxy relay** (2026-12-26): proxy chỉ nhận IP đã whitelist (proxy.vn) → bật "Relay through the panel" trên proxy đó, Proxy
  API trả địa chỉ máy chạy panel (`PROXY_RELAY_PORT`, mặc định 4280) + user/pass riêng, traffic ra bằng chính proxy đó
  (`proxyRelay.js`, chạy trong tiến trình panel). Proxy lỗi = 502, **không bao giờ** ra thẳng bằng IP VPS. Pass gắn với key
  Proxy API: thay / tắt key = cắt hết. Cổng chỉ mở khi có proxy bật relay; firewall do chủ mở tay. Panel đổi máy → địa chỉ
  relay đổi, phải mở cổng + whitelist lại.
- **WireGuard overlay:** để nguyên như hiện tại.

## 7. Kết thúc một task

1. Lint + test liên quan pass; nói rõ phần nào chỉ kiểm offline (harness/mock) và chưa chạy thật.
2. Chưa commit nếu người dùng chưa bảo; khi commit thì `git add` theo đường dẫn.
3. Báo: commit hash, repo nào, đã deploy chưa, thứ tự deploy, việc người dùng phải làm (env, Rebuild,
   chạy lại lệnh setup trên Discord…).
4. Ghi trạng thái (đã push/deploy hay chưa, quyết định mới của người dùng) vào memory của dự án; quyết
   định mới mang tính luật thì thêm vào mục 0 hoặc 6 của file này.
