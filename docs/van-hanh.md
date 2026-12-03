# Vận hành Alya

- [9router và kiểm tra provider](#9router-và-kiểm-tra-provider)
- [Ngân sách và giới hạn runtime](#ngân-sách-và-giới-hạn-runtime)
- [Kho skill ngoài](#kho-skill-ngoài)
- [Pilot Discord](#pilot-discord)
- [Heartbeat](#heartbeat)
- [Dữ liệu và sao lưu](#dữ-liệu-và-sao-lưu)

## 9router và kiểm tra provider

1. Chạy 9router trên loopback nếu dùng cùng máy với Alya. Endpoint mặc định của Alya là `http://127.0.0.1:20128/v1`. Với 9router CLI trên Windows, chạy `npx.cmd 9router --host 127.0.0.1 --port 20128` và dùng terminal khác để tiếp tục. [9router CLI](https://github.com/decolua/9router/tree/master/cli)
2. Kết nối DeepInfra trong dashboard. Nếu cần cấu hình thủ công, tạo provider **OpenAI Compatible** loại **Chat Completions** với prefix `deepinfra` và base URL `https://api.deepinfra.com/v1/openai`. Kiểm tra cả hai route `deepinfra/tencent/Hy4-flash` và `deepinfra/BAAI/bge-m3`. BGE-M3 tạo embedding 1.024 chiều cho bộ nhớ. [Hy4-flash](https://deepinfra.com/tencent/Hy4-flash/api) · [BGE-M3](https://deepinfra.com/BAAI/bge-m3)
3. Bật **Require API Key**, tạo key riêng cho Alya và giới hạn key theo các route cần dùng. Giữ route chat cố định và tắt fallback sang model khác, retry tính phí và các chế độ sửa prompt cho kết nối Alya. Client gửi `X-9Router-Token-Saver: off`. [Client 9router của Alya](../src/providers/9router/client.ts)
4. Nếu dùng vision, kết nối Gemini và cấp quyền gọi `gemini/gemini-2.5-flash`. Bật `AI_VISION_ENABLED=true` sau khi kiểm tra route. Để tạo ảnh trên `main`, cấp thêm quyền cho `gemini/gemini-2.5-flash-image` và đặt route đó trong `AI_IMAGE_MODEL`. Alya sàng lọc prompt và ảnh trả về trước khi gửi file. [Bảng giá và tên model được chấp nhận](../src/budget/pricing.ts)
5. Nếu dùng web, kết nối Brave hoặc Exa theo `AI_WEB_SEARCH_MODEL`. Đặt `AI_WEB_FETCH_MODEL=exa` để đọc URL trong yêu cầu, trong tin được reply trực tiếp khi cần tra web, hoặc từ lượt tìm hiện tại. [Adapter web](../src/providers/9router/web.ts)

Sau khi điền cấu hình và build, chạy lệnh tương ứng. Cả hai kiểm tra `/api/health`, rồi gửi một request tính phí đến model. Lệnh thứ hai gửi ảnh mẫu. Ledger được ghi vào cùng `SQLITE_PATH` với bot nếu dùng chung cấu hình. [Mã kiểm tra 9router](../src/llm/check-router.ts)

```sh
npm run check:router
npm run check:router -- --vision
```

Nếu thiếu `JEV_API_KEY` hoặc Jev không trả kết quả dùng được trong thời gian giới hạn, guard dùng Hy4-flash dự phòng. Khi cấu hình Jev, key nằm ở TypeSafe và lượt gọi dùng chung ledger của bot. [Tích hợp Jev](../src/providers/jev.ts)

## Ngân sách và giới hạn runtime

Ledger giới hạn 5 USD/tháng theo giờ Việt Nam cho mỗi DB chính. Các máy chủ dùng chung DB dùng chung ngân sách. Alya giữ tiền trước khi gọi, rồi chốt theo `usage` nếu có đủ thông tin. Request lỗi hoặc thiếu usage có thể giữ khoản dự phòng trong ngân sách. Phản hồi sai model hoặc usage vượt giới hạn đã định giá có thể chặn các lượt chat mới trong tháng. Dùng `/alya usage` để xem số liệu riêng tư.

Các mức dưới đây là mức Alya dùng để tính ledger. Đối chiếu với nguồn trong repo khi đổi route hoặc nâng cấp bot. [Giá model](../src/budget/pricing.ts) · [Giá tool](../src/budget/tool-pricing.ts)

| Route | Giá theo 1 triệu token (USD) | Khoản giữ tối đa mỗi request (USD, xấp xỉ) |
| --- | --- | --- |
| `deepinfra/tencent/Hy4-flash` | 0,07 đầu vào · 0,003 cache · 0,281 đầu ra | 0,074 |
| `gemini/gemini-2.5-flash` | 0,30 đầu vào · 0,03 cache · 2,50 đầu ra | 0,316 |
| `deepinfra/BAAI/bge-m3` | 0,01 đầu vào | 0,000082 |
| `jev-1.14.0` | 0,042 đầu vào | 0,002753 |

Ledger tính 0,005 USD mỗi lượt tìm Brave, 0,007 USD mỗi lượt tìm Exa và 0,001 USD mỗi lượt đọc Exa. Với Gemini Flash Image, Alya giữ theo mức input 0,30 USD và output ảnh 30 USD trên một triệu token, rồi ước tính theo số ảnh trả về vì adapter thiếu usage. Bảng giá vision chấp nhận cả ID phản hồi Gemini 2.5 Flash và 3.5 Flash-Lite theo cấu hình hiện tại.

Chat có cooldown 5 giây mỗi người, tối đa hai lượt đang xử lý và 20 lượt chờ. Alya lấy tối đa 20 tin trước lượt gọi và chuỗi reply cùng kênh. Hạn mức theo ngày dùng chung cho tìm và đọc web, còn tạo ảnh có hạn mức riêng. Ảnh Discord hỗ trợ PNG, JPEG, WebP và GIF. Mô tả ảnh có thời hạn cache 90 ngày.

Trace giữ metadata lời gọi trong bảy ngày, gồm mã lượt, thứ tự, kết quả, mã lỗi, số lần thử, thời lượng và dấu rút gọn. Dispatcher chỉ thử lại tool thuần đọc khi adapter báo có thể thử lại. Nếu thao tác ghi hoặc tính phí bị ngắt sau khi bắt đầu, `execution_unknown` báo cần kiểm tra trạng thái thực tế.

## Kho skill ngoài

CLI chạy độc lập với Discord. Cả CLI và bot dùng `ALYA_SKILLS_STORE`, mặc định `data/skills-store.sqlite`. Nếu đặt đường dẫn riêng, cung cấp biến cho môi trường của cả hai tiến trình. CLI đọc biến từ shell. Tài khoản vận hành cần quyền ghi kho và thư mục chứa nó. Bot mở kho ở chế độ chỉ đọc. Khởi động lại bot nếu kho mới được tạo sau khi bot đã chạy.

| Nguồn | ID | Cách pin |
| --- | --- | --- |
| ClawHub | `clawhub:<owner>/<slug>` | `--version <semver>` chính xác |
| skills.sh | `skills-sh:<owner>/<repo>/<slug>` | `--commit <40-hex>` |
| Hermes | `hermes:<category>/<slug>` hoặc `hermes:optional/<category>/<slug>` | `--commit <40-hex>` |

Các profile hiện dùng được trong Discord nằm cùng pin trong repo. Chọn một thư mục và chạy từ thư mục gốc sau `npm run build`.

| Thư mục | Cách gọi trong kênh đã bật |
| --- | --- |
| [skills/translation/toby-translate](../skills/translation/toby-translate/) | “@Alya dùng skill toby-translate: dịch sang tiếng Việt …”. Có thể reply tin cần dịch. |
| [skills/research/summarize](../skills/research/summarize/) | “@Alya tóm tắt đoạn sau …” hoặc “@Alya tóm tắt https://example.org/bai-viet”. Tóm tắt URL cần `web_extract`. |
| [optional-skills/communication/one-three-one-rule](../optional-skills/communication/one-three-one-rule/) | “@Alya dùng skill one-three-one-rule: giúp tớ chọn giữa các phương án này …”. |

```powershell
$skillDir = 'skills/translation/toby-translate'
$pin = Get-Content -Raw "$skillDir/pin.json" | ConvertFrom-Json
$revision = if ($pin.commit) { @('--commit', $pin.commit) } else { @('--version', $pin.version) }
$installArgs = @('install', $pin.canonicalId) + $revision + @('--profile', "$skillDir/profile.json")
npm run skills -- @installArgs
```

Kiểm tra trạng thái `staged`, verdict `clean`, danh sách file, capability và trường `sha256` khớp `rawManifestSha256` trong pin trước khi kích hoạt. Lần kích hoạt dùng lại chính bytes đã staging và cùng profile.

```powershell
npm run skills -- @installArgs --activate --expect-sha256 $pin.rawManifestSha256
npm run skills -- list --json
```

Khi cập nhật, dùng `update` thay `install` ở cả hai bước, với pin và profile mới. Khi gỡ, có thể thêm `--revoke` để chặn digest đó trên mọi ID dùng chung bundle. Kho giữ các bản đã tải để audit và rollback.

```powershell
npm run skills -- remove $pin.canonicalId
```

Để rollback, lấy SHA-256 của một generation đã từng được duyệt. Thay giá trị mẫu trước khi chạy. Triển khai lại pin và profile runtime tương ứng với generation đó để Discord nhận bản cũ.

```powershell
$previousSha256 = '<sha256-của-generation-đã-duyệt>'
npm run skills -- rollback $pin.canonicalId --expect-sha256 $previousSha256
```

Profile CLI có thể đặt `alias`, `category`, `intentProfile` và `allowedCapabilities`. Mặc định gói chưa có alias và chưa được cấp công cụ. Runtime còn đối chiếu profile, digest và quyền tại từng lượt. Skill ngoài chạy như hướng dẫn văn bản trong chat. Quét tĩnh hỗ trợ cách ly gói có vấn đề. Khi tài liệu upstream của summarize nhắc `fetch-content`, chỉ cài gói summarize. Bản tóm tắt qua reply vào tin có URL cũng có luồng Discord sẵn có.

## Pilot Discord

1. Bật AI qua `AI_API_KEY`, thêm guild vào `ALLOWED_GUILD_IDS` và dùng `/alya channel add` cho kênh pilot. Trong `DISCORD_ACTION_ALLOWLIST`, thêm từng bộ `guild_id:channel_id:action`, phân cách bằng dấu phẩy. Sau đây là cấu hình mẫu cho ghim và bỏ ghim. Thay hai ID mẫu trước khi dùng.
2. Cấp **View Channel**, **Read Message History** và **Pin Messages** cho người thử và bot ở kênh pilot. Người thử cần **Use Application Commands**. Giữ **Administrator** tắt cho bot. [Quyền Discord](https://docs.discord.com/developers/topics/permissions) · [API ghim tin nhắn](https://docs.discord.com/developers/resources/message#pin-message)
3. Khởi động lại. Trên tin nhắn thử, mở **Ứng dụng → Alya · Ghim hoặc bỏ ghim**. Kiểm tra link và trạng thái trong thẻ riêng tư, rồi dùng đúng tài khoản đã mở thẻ để bấm **Xác nhận** trong hai phút. Mở lại menu để bỏ ghim. Thử với tài khoản thiếu **Pin Messages** và ở kênh ngoài pilot để kiểm tra từ chối.

```dotenv
DISCORD_ACTION_ALLOWLIST=111111111111111111:222222222222222222:discord_pin_message,111111111111111111:222222222222222222:discord_unpin_message
```

Bật riêng `discord_get_server_info` hoặc `discord_get_member_info` theo cùng cú pháp. Cả bot và người yêu cầu cần **View Channel**. Chat chỉ đọc tên guild và tên hiển thị của chính người gọi. Menu **Ứng dụng → Alya · Xem tên hiển thị** trên thành viên cần **Use Application Commands** và trả tên của người đã chọn qua phản hồi riêng tư.

### Tắt ghi khẩn cấp

1. Dừng mọi tiến trình Alya đang dùng cấu hình pilot. Bỏ hai action ghim và bỏ ghim khỏi `DISCORD_ACTION_ALLOWLIST`. Để biến rỗng nếu muốn tắt luôn công cụ đọc Discord.
2. Sao lưu DB chính. Khi các tiến trình đã dừng, mở file tại `SQLITE_PATH` bằng SQLite và chạy transaction dưới đây. Nó hủy đề xuất còn chờ và ghi audit tương ứng.
3. Khởi động lại với cấu hình mới. Với các mục từng ở trạng thái `sending` hoặc `execution_unknown`, kiểm tra trạng thái ghim thực tế trên Discord trước khi cân nhắc làm lại. Khi bật lại pilot, tạo đề xuất mới qua menu.

```sql
BEGIN IMMEDIATE;
INSERT INTO discord_action_audit (action_id, event, reason, occurred_at)
SELECT id, 'cancelled', 'pilot_disabled', unixepoch() * 1000
FROM discord_pending_actions
WHERE status IN ('proposed', 'pending', 'claimed');
UPDATE discord_pending_actions
SET status = 'cancelled', updated_at = unixepoch() * 1000
WHERE status IN ('proposed', 'pending', 'claimed');
COMMIT;
```

Xem `/alya trace` trong kênh pilot. Ghép `discord_action_audit.action_id` với `discord_pending_actions.id`. Dùng `turn_id` và `call_id` để nối với `tool_runs`. Với `denied`, xem mã `reason` và đối chiếu quyền, allowlist cùng trạng thái tin đích. Với `execution_unknown`, tìm sự kiện `reconciled` và kiểm tra trên Discord. `rate_limited` có thể đến từ Discord (`discord_rate_limit`) hoặc quota của Alya (`claim_quota`). Chờ hết giới hạn trước khi tạo đề xuất mới.

## Heartbeat

Đặt `BOT_ADMIN_IDS` và khởi động lại. Tạo lịch qua mention hoặc reply trong kênh đã bật. Lịch và nơi nhận báo cáo gắn với kênh đặt lịch. Giữ quyền xem và đọc lịch sử của admin trong kênh. Bot cần thêm quyền gửi tin.

- Lịch một lần cần mốc tương lai. Khoảng lặp và cron dùng khoảng nghỉ tối thiểu 15 phút. Cron có năm trường và dùng giờ Việt Nam.
- Hỏi “@Alya xem danh sách lịch” để lấy ID, năm lượt gần nhất và lỗi gần nhất. Dùng ID khi sửa, tạm dừng, tiếp tục, xóa hoặc chạy ngay. Có thể chọn nhóm tool đọc `default`, `history`, `activity` hoặc `none`.
- Mỗi guild có tối đa 20 lịch chưa hoàn tất, kể cả lịch tạm dừng. Lịch một lần đã chạy vẫn hiện cùng lịch sử chạy. Chạy ngay giữ mốc lịch gốc. Lịch lặp chạy bù tối đa một lượt sau thời gian bot dừng. Lịch một lần quá hạn chạy khi bot hoạt động lại hoặc khi admin tiếp tục lịch đã tạm dừng.

## Dữ liệu và sao lưu

| Dữ liệu | Vị trí mặc định | Nội dung |
| --- | --- | --- |
| DB chính | `data/alya.sqlite` | Kênh được phép, bản lưu và chỉ mục FTS, tùy chọn bộ nhớ, cache ảnh, lịch, ledger, trace và audit Discord |
| Mem0 | `data/alya.sqlite.mem0` | Ký ức và vector. Đường dẫn là `SQLITE_PATH` thêm hậu tố `.mem0`. |
| Kho skill ngoài | `data/skills-store.sqlite` | Bundle, pin, staging, phiên bản đang dùng và audit |

DB chính dùng WAL và tự áp dụng migration theo `user_version` khi mở. Trước khi nâng cấp, dừng bot và CLI đang ghi, rồi sao lưu đồng bộ các DB nói trên cùng cấu hình triển khai trong nơi có kiểm soát truy cập. Giữ file `-wal` và `-shm` đi kèm nếu còn tồn tại khi sao lưu nguội. Với bot đang chạy, dùng chức năng backup của SQLite cho từng DB và chọn thời điểm có dữ liệu nhất quán. Khi khôi phục, dừng các tiến trình trước khi thay file, khôi phục cả cấu hình đường dẫn và pin/profile tương ứng, rồi kiểm tra danh sách kênh, lịch và kho skill.

Mem0 tắt telemetry. Alya có thể rút ký ức từ lời dặn rõ ràng hoặc sau khoảng 10 phút kênh im lặng kể từ đoạn trò chuyện có bot tham gia. Dùng `/memory view`, `/memory off` và `/memory forget` để kiểm soát dữ liệu trực tiếp trong máy chủ. Phạm vi xóa là dữ liệu Alya lưu trong máy chủ đó. Khi phục hồi bản sao lưu cũ, đối chiếu các yêu cầu xóa phát sinh sau thời điểm sao lưu trước khi bật lại bot.

[Quay lại README](../README.md)
