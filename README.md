# Alya

Alya là bot Discord viết bằng TypeScript. Alya trả lời bằng văn bản khi được mention hoặc khi có người reply tin của Alya trong kênh đã được phép. Persona nằm trong `SOUL.md` và được nạp khi khởi động. Xem [lộ trình](PLAN.md).

## Cơ sở xây dựng persona

- Hồ sơ anime mô tả Alisa Mikhailovna Kujou là học sinh giỏi, cầu toàn, hiếu thắng và đôi lúc vụng về trong quan hệ. Sumire Uesaka nhấn mạnh nỗ lực đằng sau thành tích và cách Alya bộc lộ cảm xúc rõ hơn khi đã mở lòng. [Hồ sơ Alya](https://roshidere.com/chara/alisa.html) · [Phỏng vấn Sumire Uesaka](https://www.animatetimes.com/news/details.php?id=1721095360)
- Tập 3 cho thấy vì sao Alya quen tự gánh việc và bắt đầu nhìn khác về sự hợp tác. Tập 4 cho thấy cô nhận phần việc hòa giải khó một mình. Tập 12 cho thấy cô luyện tập thêm và đón nhận lời khuyên sau khi bị bỏ lại phía sau. [Tập 3](https://roshidere.com/story/Season1/03.html) · [Tập 4](https://roshidere.com/story/Season1/04.html) · [Tập 12](https://roshidere.com/story/Season1/12.html)
- Bản giới thiệu tiểu thuyết tập 1 và phần phỏng vấn về thu âm tiếng Nga làm rõ cách sắc thái của Alya thay đổi trong những khoảnh khắc riêng tư. Bản Discord chuyển nét đó thành câu tiếng Nga ngắn, hiếm, đặt trong spoiler. Cách xưng “tớ/cậu”, nhịp nói và cách giữ khoảng cách giữa thành viên là lựa chọn riêng cho bot. [Yen Press, tập 1](https://yenpress.com/titles/9798855402438-alya-sometimes-hides-her-feelings-in-russian-vol-1) · [Phỏng vấn về lời thoại tiếng Nga](https://www.animatetimes.com/news/details.php?id=1721095360&p=2)

## Chuẩn bị Discord

1. Tạo một application dành cho Alya. Trong mục **Bot**, bật **Message Content Intent** và lấy bot token. [Discord Developer Portal](https://discord.com/developers/applications)
2. Trong mục **Installation**, thiết lập **Guild Install** với các scope `bot` và `applications.commands`, rồi mời Alya vào server test. [Tài liệu lệnh Discord](https://docs.discord.com/developers/docs/interactions/slash-commands)
3. Bật Developer Mode trong Discord, sao chép Server ID và điền vào `ALLOWED_GUILD_IDS`. Nếu có nhiều server, phân cách ID bằng dấu phẩy. Khi online hoặc được mời, Alya tự rời mọi server ngoài danh sách này.
4. Cấp cho Alya quyền **View Channel**, **Read Message History** và **Send Messages** trong kênh thử. Nếu dùng thread, cấp thêm **Send Messages in Threads**.

## Chuẩn bị 9router

Nếu dùng bản CLI trên Windows, khởi động 9router với địa chỉ loopback. Nếu cổng đang được một instance 9router sử dụng, hãy dùng cùng bản cài và thêm tham số `--host` khi khởi động lại. [Tài liệu CLI 9router](https://github.com/decolua/9router/tree/master/cli)

```powershell
npx.cmd 9router --host 127.0.0.1 --port 20128
Invoke-RestMethod -Uri http://127.0.0.1:20128/api/health
```

Chạy hai lệnh ở hai terminal. Kết quả kiểm tra phải có `ok: true`.

1. Trong dashboard, kết nối **DeepInfra** bằng API key. Nếu bản cài chưa có DeepInfra, thêm provider **OpenAI Compatible**, chọn loại **Chat Completions**, đặt prefix `deepinfra` và Base URL `https://api.deepinfra.com/v1/openai`. Nếu cần thêm model thủ công, dùng ID `tencent/Hy4-flash`. [API Hy4-flash](https://deepinfra.com/tencent/Hy4-flash/api)
2. Trong **Endpoint & Key**, tạo key riêng tên `alya`, bật **Require API Key** và cho phép key gọi route `deepinfra/tencent/Hy4-flash`. Nếu dashboard có tùy chọn theo key, đặt **Caveman**, **Ponytail** và **RTK** ở trạng thái tắt cho `alya`. Alya gửi header `X-9Router-Token-Saver: off` trong các request 9router. [Skill 9router](https://raw.githubusercontent.com/decolua/9router/refs/heads/master/skills/9router/SKILL.md) · [Triển khai header trong 9router](https://github.com/decolua/9router/blob/master/open-sse/handlers/chatCore.js)

## Cài và chạy trên Windows

Dùng Node.js 22 từ phiên bản 22.12 trở lên. Từ thư mục dự án, tạo `.env` từ mẫu. [Tải Node.js](https://nodejs.org/en/download)

```powershell
Copy-Item .env.example .env
```

Điền bot token vào `DISCORD_TOKEN`, ID server vào `ALLOWED_GUILD_IDS` và key 9router `alya` vào `AI_API_KEY`. Key DeepInfra nằm trong cấu hình 9router. Giữ `AI_BASE_URL=http://127.0.0.1:20128/v1` và `AI_CHAT_MODEL=deepinfra/tencent/Hy4-flash` nếu dùng cấu hình trên. Khi thiếu `AI_API_KEY`, bot vẫn đăng ký và phục vụ slash command.

```powershell
npm.cmd ci --ignore-scripts
npm.cmd test
npm.cmd run check:router
npm.cmd start
```

`better-sqlite3` v13 có sẵn thư viện cho Windows x64 và ARM64. Cờ `--ignore-scripts` tránh lỗi `npm ci` gọi `node-gyp` khi cài trên Windows. [Báo cáo lỗi cài đặt](https://github.com/WiseLibs/better-sqlite3/issues/1516)

`npm test` biên dịch và chạy test cục bộ. `check:router` kiểm tra health rồi dùng key `alya` gửi một câu thử ngắn đến route DeepInfra qua `/v1/chat/completions`. Bước gọi model có thể phát sinh phí provider. [Skill chat 9router](https://raw.githubusercontent.com/decolua/9router/refs/heads/master/skills/9router-chat/SKILL.md)

Để kiểm tra ảnh, chạy `npm.cmd run check:router -- --vision`. Lệnh gửi ảnh mẫu qua `AI_VISION_MODEL=gemini/gemini-2.5-flash`, route đã chọn từ danh sách **Vision Adapter**. Cho phép key Alya gọi cả route này và route chat DeepInfra. Khi lệnh đọc đúng hai màu, đặt `AI_VISION_ENABLED=true` trong `.env` rồi khởi động lại bot. Google chuyển API Gemini 2.5 Flash sang Gemini 3.5 Flash-Lite, và Alya chấp nhận cả hai ID phản hồi ở cùng mức giá ảnh và văn bản. [Lộ trình Gemini API](https://ai.google.dev/gemini-api/docs/deprecations#gemini-2.5-flash-models) · [Giá Gemini](https://ai.google.dev/gemini-api/docs/pricing#gemini-3.5-flash-lite)

Khi log báo Alya đã online và đăng ký slash command, thử các lệnh sau bằng tài khoản có quyền **Quản lý máy chủ**.

- `/alya channel add` thêm kênh văn bản, kênh thông báo hoặc thread.
- `/alya channel list` xem danh sách kênh đã thêm.
- `/alya channel remove` gỡ kênh đã chọn hoặc gỡ theo ID nếu kênh không còn chọn được.

Khởi động lại Alya rồi chạy `/alya channel list` lần nữa để kiểm tra dữ liệu đã lưu. SQLite mặc định ở `data/alya.sqlite`.

## Pilot công cụ Discord

Các công cụ Discord mặc định tắt. Thêm guild thử vào `ALLOWED_GUILD_IDS`, dùng `/alya channel add` để bật một kênh văn bản thử, rồi đặt `DISCORD_ACTION_ALLOWLIST` trong môi trường triển khai và khởi động lại Alya. Mỗi mục có dạng `guild_id:channel_id:action`, phân cách bằng dấu phẩy. Thay hai ID mẫu bằng ID của guild và kênh thử.

```dotenv
DISCORD_ACTION_ALLOWLIST=111111111111111111:222222222222222222:discord_pin_message,111111111111111111:222222222222222222:discord_unpin_message
```

Có thể bật riêng `discord_get_server_info` hoặc `discord_get_member_info` theo cùng cú pháp. Với hai công cụ đọc, bot và người yêu cầu cần `VIEW_CHANNEL`. Để dùng menu chọn thành viên, người yêu cầu còn cần `USE_APPLICATION_COMMANDS`.

Với ghim và bỏ ghim, cấp `VIEW_CHANNEL`, `READ_MESSAGE_HISTORY` và `PIN_MESSAGES` cho cả bot lẫn vai trò người thử trong kênh pilot. Người thử cần thêm `USE_APPLICATION_COMMANDS`. Giữ scope cài đặt `bot` và `applications.commands`. Để `Administrator` tắt cho role của bot. [Quyền Discord](https://docs.discord.com/developers/topics/permissions#permissions-bitwise-permission-flags) · [API ghim và bỏ ghim](https://docs.discord.com/developers/resources/message#pin-message)

Trong guild thử, dùng tin nhắn mẫu và mở **Ứng dụng → Alya · Ghim hoặc bỏ ghim** trên chính tin đó. Kiểm tra link và trạng thái trên thẻ riêng tư. Bấm **Xác nhận** trong hai phút bằng tài khoản đã mở thẻ, rồi mở lại menu để bỏ ghim. Thử thêm với thành viên thiếu `PIN_MESSAGES` và ở kênh ngoài pilot. Cả hai lần phải bị từ chối và trạng thái ghim phải giữ nguyên.

### Tắt ghi khẩn cấp

1. Dừng mọi tiến trình Alya dùng cấu hình pilot. Xóa hai loại mục `discord_pin_message` và `discord_unpin_message` khỏi `DISCORD_ACTION_ALLOWLIST`. Đặt biến thành rỗng để tắt cả các công cụ đọc Discord.
2. Trong đúng file `SQLITE_PATH`, chạy transaction dưới đây bằng SQLite khi các tiến trình đã dừng. Transaction hủy các đề xuất ghim/bỏ ghim có thể chờ thực thi và lưu một sự kiện audit cho mỗi đề xuất.
3. Khởi động lại với cấu hình mới. Khi đối chiếu các thao tác từng ở trạng thái `sending` hoặc `execution_unknown`, kiểm tra trạng thái ghim trên Discord trước khi quyết định làm lại. Nếu bật pilot trở lại, dùng menu để tạo đề xuất mới.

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

### Theo dõi pilot

Dùng `/alya trace` trong kênh pilot để xem tool bị từ chối, gồm `denied` và `invalid_args`. Tra `discord_action_audit` cùng `discord_pending_actions` để xem các đề xuất đã được lưu. Hai bảng liên kết qua `discord_action_audit.action_id = discord_pending_actions.id`. Các trường `turn_id` và `call_id` nối đề xuất với `tool_runs`.

- `denied` sau khi có đề xuất cần được đối chiếu với quyền của requester và bot, allowlist và trạng thái đích. Xem mã `reason` trong audit.
- `execution_unknown` nghĩa là cần đối chiếu trạng thái ghim thực tế trước khi gửi lại. Xem sự kiện `reconciled` và lý do tương ứng nếu đã có kết quả đọc lại.
- `rate_limited` với lý do `discord_rate_limit` là giới hạn từ Discord (429 hoặc cooldown của REST). Chờ giới hạn qua trước khi tạo đề xuất mới. Lý do `claim_quota` là giới hạn của Alya.

Rà soát các từ chối bất ngờ, kết quả chưa xác định và 429 trong guild thử trước khi thêm kênh hoặc guild.

## Lịch Heartbeat

Tài khoản trong `BOT_ADMIN_IDS` có thể mention Alya để tạo và quản lý lịch trong kênh đã bật. Báo cáo luôn gửi về kênh lưu lịch và tắt ping người dùng.

- Một lần — “@Alya nhắc tớ họp nhóm lúc 09:00 ngày mai”.
- Khoảng lặp — “@Alya tạo lịch tóm tắt kênh mỗi 30 phút”.
- Theo giờ cố định — “@Alya tạo lịch báo cáo mỗi tối lúc 21:00”, tương ứng cron `0 21 * * *` theo giờ Việt Nam.

Nhắn “@Alya xem danh sách lịch” để lấy ID, năm lượt gần nhất và lỗi gần nhất. Dùng ID để sửa, tạm dừng, tiếp tục, xóa hoặc yêu cầu chạy ngay. Có thể chọn nhóm tool đọc `default`, `history`, `activity` hoặc `none` cho mỗi lịch.

Mỗi máy chủ lưu tối đa 20 lịch chưa hoàn tất, kể cả lịch tạm dừng. Lịch một lần đã chạy vẫn hiện trong danh sách cùng lịch sử chạy. Khoảng nghỉ tối thiểu giữa các lượt là 15 phút. Với hai lượt có mốc lịch cách nhau ít nhất 15 phút, Alya cho phép bắt đầu sớm hơn tối đa 5 giây so với khoảng nghỉ này. Chạy ngay vẫn giữ mốc lịch gốc. Lịch lặp chạy bù tối đa một lượt sau khi bot hoạt động lại. Lịch một lần quá hạn sẽ chạy khi bot hoạt động hoặc khi admin tiếp tục lịch đã tạm dừng.

## Bộ nhớ

Khi đã cấu hình AI, Alya lưu văn bản của thành viên trong các kênh được phép trong 90 ngày và cập nhật bản lưu khi tin được sửa hoặc xóa. Bot dùng `search_history` khi được hỏi về tin cũ trong đúng kênh đó. Lịch sử bắt đầu từ lúc chạy tính năng, không tải ngược tin cũ.

Thử nhắn “@Alya nhớ giúp tớ là tớ thích trồng sen đá”, rồi hỏi lại trong cùng kênh sau khi khởi động lại. Alya cũng chọn thông tin đáng nhớ khi kênh đã im 10 phút sau cuộc trò chuyện có bot tham gia. Ký ức riêng gắn với người gửi và kênh. Ký ức chung được dùng trong kênh đã ghi. Alya báo trong kênh lần đầu ghi ký ức cho cậu.

- `/memory view` gửi danh sách ký ức của cậu trong máy chủ dưới dạng phản hồi riêng tư.
- `/memory off` dừng lưu dữ liệu mới của cậu và ẩn dữ liệu đã lưu khỏi bộ nhớ dùng trong chat.
- `/memory on` bật lại lưu và tra cứu bộ nhớ.
- `/memory forget` xóa bản lưu tin và ký ức Alya đã rút từ tin của cậu trong máy chủ.

Lịch sử bỏ qua các dấu hiệu nhạy cảm phổ biến như số điện thoại, email và mật khẩu. Alya dùng Jev để cân nhắc lượt review và sàng lọc từng câu trích trước khi lưu. Hy4-flash trích ký ức nguyên văn, còn `deepinfra/BAAI/bge-m3` tạo embedding 1.024 chiều. Mem0 OSS lưu vector trong `data/alya.sqlite.mem0` mặc định và tắt telemetry. [Mem0 OSS](https://docs.mem0.ai/open-source/configuration) · [BGE-M3 trên DeepInfra](https://deepinfra.com/BAAI/bge-m3)

## Jev và lọc nội dung 18+

Điền `JEV_API_KEY` trong `.env` rồi khởi động lại Alya để bật Jev. `JEV_BASE_URL` mặc định là `https://api.typesafe.ai/v1`. Alya gọi trực tiếp `jev-1.14.0` và tính phí theo token đầu vào với bảng giá TypeSafe trong cùng ngân sách 5 USD/tháng. Khi thiếu key, Jev từ chối request hoặc quá 2 giây, Alya dùng Hy4-flash qua 9router để phân loại. [TypeSafe Console](https://console.typesafe.ai/) · [API System One](https://docs.typesafe.ai/api/system-one) · [Giá Jev](https://docs.typesafe.ai/models)

Alya gộp câu hỏi về nội dung 18+, tra web, tạo ảnh và tìm lịch sử trong một lượt phân loại đầu vào. Ảnh được Gemini đọc để kiểm tra và mô tả trước, rồi Alya dùng kết quả đó khi phân loại. Chỉ ảnh vượt qua bước kiểm tra mới được đưa vào lượt trả lời. Lời đáp do model sinh được kiểm tra riêng trước khi gửi. SQLite ghi ID tin và công đoạn chặn. [Guardrails của TypeSafe](https://docs.typesafe.ai/cookbooks/llm_guardrails)

## Công cụ web và ảnh

Trong `.env`, đặt `AI_WEB_SEARCH_MODEL=brave` hoặc `exa` để tìm web, và `AI_WEB_FETCH_MODEL=exa` để đọc trang. Dùng các provider đã kết nối trong 9router. `web_search` trả tiêu đề, liên kết và trích đoạn. `web_extract` đọc Markdown từ URL trong tin đang hỏi hoặc lượt tìm vừa chạy. Alya dẫn liên kết thực tế khi trả lời. [Skill search](https://raw.githubusercontent.com/decolua/9router/refs/heads/master/skills/9router-web-search/SKILL.md) · [Skill fetch](https://raw.githubusercontent.com/decolua/9router/refs/heads/master/skills/9router-web-fetch/SKILL.md) · [Công cụ Hermes](https://hermes-agent.nousresearch.com/docs/reference/tools-reference)

`image_generate` cần `AI_IMAGE_MODEL=gemini/gemini-2.5-flash-image`, tài khoản Gemini có quyền tạo ảnh và `AI_VISION_ENABLED=true`. Alya kiểm tra prompt trước khi tạo, kiểm tra ảnh trả về rồi đính kèm file trên Discord. Chi phí tạo ảnh dựa trên mức trần theo số ảnh vì adapter Gemini hiện trả ảnh mà thiếu token usage. [Skill tạo ảnh](https://raw.githubusercontent.com/decolua/9router/refs/heads/master/skills/9router-image/SKILL.md) · [Giá Gemini Flash Image](https://aistudio.google.com/docs/models/gemini-2.5-flash-image#pricing)

`clarify` cho Alya hỏi lại một câu khi thiếu dữ kiện. `search_history` hỗ trợ giới hạn theo ngày Việt Nam trong kênh hiện tại. Hạn mức nội bộ dùng chung giữa tìm và đọc web, còn tạo ảnh có hạn mức theo ngày riêng.

Alya đọc `skills/*/SKILL.md` vào danh mục cục bộ khi khởi động và lọc danh mục theo các công cụ được cấp cho từng lượt. Khi tin nhắn khớp rõ với một skill hoặc người dùng yêu cầu dùng một skill theo tên, Alya nạp toàn bộ phần thân `SKILL.md` vào ngữ cảnh ngay từ lần gọi model đầu tiên. Model có thể gọi `skill_view` theo tên để lấy phần thân của skill có trong danh mục của lượt.

Khi thêm skill, đặt `name` trùng tên thư mục, viết `description` nêu công dụng và khi nào dùng, rồi khai báo yêu cầu công cụ trong `metadata` bằng `requires_tool`, `requires_all` hoặc `requires_any` nếu cần. Các skill chuyển thể từ ClawHub ghi nguồn và phiên bản trong frontmatter. Phần đầu thân bài hướng dẫn cách áp dụng bằng các công cụ Alya cung cấp.

| Skill | Ví dụ | Công cụ |
| --- | --- | --- |
| [Dịch](https://clawhub.ai/ivangdavila/skills/translate) | `Dịch sang tiếng Anh: Hẹn cậu ngày mai` | Model chat |
| [Thời tiết](https://clawhub.ai/steipete/skills/weather) | `Xem dự báo mưa ở Hà Nội ngày mai` | `weather_forecast` dùng wttr.in, dự phòng Open-Meteo |
| [Tra arXiv](https://clawhub.ai/ractorrr/skills/arxiv) | `Tìm bài arXiv về speculative decoding` | `web_search`, đọc bài bằng `web_extract` khi khả dụng |
| [Tạo ảnh](https://clawhub.ai/bustes01/skills/text-to-image-free) | `Vẽ một chú mèo du hành vũ trụ theo kiểu màu nước` | `image_generate` qua 9router khi đã cấu hình model ảnh |

Chat và tổng kết dùng tin nhắn chữ. Với nhiều nguồn, Alya gắn số nguồn bấm được ngay cạnh từng ý và tắt xem trước liên kết. Ảnh tạo mới dùng Media Gallery của Components V2. Khi người dùng reply vào một tin có Components V2, Alya đọc được phần chữ trong tin của mình. [Discord Component Reference](https://docs.discord.com/developers/components/reference)

## Heartbeat bằng chat

Điền ID tài khoản Discord được phép quản lý lịch vào `BOT_ADMIN_IDS` trong `.env`, phân cách bằng dấu phẩy, rồi khởi động lại Alya. Cả kênh đặt lịch và kênh nhận báo cáo đều phải được thêm bằng `/alya channel add`. Admin cần quyền xem và đọc lịch sử ở kênh nhận, còn Alya cần thêm quyền gửi tin.

- “@Alya mỗi 2 phút tóm tắt tin mới trong kênh này. Nếu không có gì mới thì im nhé.”
- “@Alya mỗi tối lúc 21h báo các lỗi gần đây vào #báo-cáo.”
- “@Alya liệt kê các lịch heartbeat ở kênh này.” Dùng ID trong danh sách để sửa lịch, tạm dừng, bật lại, xóa hoặc chạy ngay.

Lịch dùng cron 5 trường theo giờ Việt Nam và được lưu trong SQLite. Sau khi bot khởi động lại, lịch đã đến hạn có tối đa một lượt chạy bù. Alya tìm và tổng hợp tin trong kênh nhận báo cáo. [Cú pháp cron](https://www.npmjs.com/package/cron-parser)

## Thử hội thoại và ngân sách

Trong kênh đã thêm, để ba người trò chuyện, rồi mention Alya với một câu hỏi mới. Reply tin của Alya với ping tắt và nhắc lại một chi tiết phía trên để kiểm tra lượt tiếp theo. Alya đọc chuỗi reply cùng kênh và 20 tin trước lượt gọi, kèm tên người gửi. Bot tập trung trả lời tin vừa gọi mình và chỉ dùng nội dung tin cũ khi người dùng nhắc lại hoặc cần nối tiếp. Mỗi người có cooldown 5 giây. Bot xử lý tối đa hai lượt cùng lúc và giữ tối đa 20 lượt chờ.

Alya lấy mốc ngày giờ từ thời điểm Discord ghi nhận tin nhắn và đổi sang giờ Việt Nam. Model dùng dữ kiện đó để diễn đạt theo giọng Alya, với `get_local_time` cho mốc hiện tại và `get_calendar_date` khi cần tính ngày khác.

### Công cụ trong lượt chat

- `get_calendar_date` tính ngày và thứ theo lịch Việt Nam. Ví dụ, “47 ngày nữa là thứ mấy?”.
- `get_local_time` trả giờ, ngày và thứ theo thời điểm tin nhắn.
- `search_history` tìm tin lưu trong 90 ngày của đúng kênh hiện tại. Ví dụ, “tìm lại tin có nhắc đến Ga Mây”.
- `remember` ghi lại lời dặn rõ ràng từ chính người gửi. Ví dụ, “Alya nhớ giúp tớ là tớ thích trồng sen đá”.
- `inspect_message_images` đọc ảnh của một tin cũ có trong ngữ cảnh đã tải khi người dùng nhắc đến ảnh đó.

### Kiến trúc tool runtime

Chat Discord và báo cáo heartbeat dùng chung `runChatTurn`. Registry chọn công cụ theo loại lượt, quyền và trạng thái provider. Dispatcher kiểm tra schema và quyền ở lúc gọi, chạy tuần tự với deadline, rồi sàng lọc dữ liệu trước khi gửi lại cho model. Một lượt có tối đa bốn lời gọi công cụ và năm yêu cầu model, trong đó có một yêu cầu tổng hợp cuối khi chạm giới hạn. Runtime chỉ thử lại thao tác thuần đọc khi adapter xác nhận có thể thử lại. Khi thao tác ghi hoặc tính phí đã bắt đầu mà bị ngắt, trace báo `execution_unknown` và runtime dừng các thao tác còn chờ. Câu hỏi làm rõ địa danh hoặc yêu cầu được gửi thẳng về Discord và kết thúc lượt. [Prompt builder của Hermes](https://github.com/NousResearch/hermes-agent/blob/main/agent/system_prompt.py) · [Vòng gọi công cụ của Hermes](https://hermes-agent.nousresearch.com/docs/developer-guide/tools-runtime)

Formatter trả JSON với trạng thái `ok`, `partial` hoặc `error` và giữ nguyên `tool_call_id`. Giới hạn tính theo byte UTF-8 cho từng công cụ và tối đa 64 KiB cho toàn lượt. Runtime dành chỗ cho kết quả của các call còn được phép chạy trong lượt, kể cả ở vòng model sau, và đánh dấu `truncated` khi rút gọn. Khi đủ chỗ, formatter giữ ID nguồn và mã lỗi để model trích dẫn phần dữ liệu dùng được. Mỗi lượt chat có danh sách nguồn riêng. Ảnh đã duyệt đi qua attachment Discord Components V2.

`/alya trace` gửi riêng cho người có quyền **Quản lý máy chủ** tối đa 20 lượt gọi công cụ gần đây trong kênh hiện tại. SQLite giữ metadata trong bảy ngày, gồm mã lượt và vị trí call, tên công cụ, trạng thái, mã lỗi, số lần thử, thời lượng và cờ rút gọn. Ledger theo dõi chi phí trong `/alya usage`.

`/alya usage` gửi riêng cho người có quyền **Quản lý máy chủ** số liệu chi phí và số tiền đang giữ của mọi server dùng chung bot. Hạn mức là 5 USD mỗi tháng theo giờ Việt Nam, bao gồm cả lượt chat từ `check:router` khi dùng chung file SQLite. Ledger giữ tối đa khoảng 0,074 USD trước mỗi lượt Hy4-flash và chốt lại theo `usage` khi có phản hồi. Nếu request lỗi hoặc thiếu usage, khoản giữ vẫn được tính vào ngân sách. [Giá và giới hạn Hy4-flash](https://deepinfra.com/tencent/Hy4-flash)

Thử mention Alya kèm một ảnh, rồi thử bốn ảnh trong một tin. Ảnh lấy từ file Discord định dạng PNG, JPEG, WebP hoặc GIF. Gemini nhận trực tiếp ảnh chính và tạo mô tả riêng cho từng ảnh phụ. Mô tả được cache trong SQLite theo SHA-256 của URL ảnh đã bỏ chữ ký tạm, với thời hạn 90 ngày. Tối đa hai request 9router chạy cùng lúc. Ledger giữ trước tối đa khoảng 0,316 USD cho mỗi request Gemini và chốt theo lượng token thực tế. [Giá Gemini](https://ai.google.dev/gemini-api/docs/pricing#gemini-3.5-flash-lite) · [URL có chữ ký của Discord](https://docs.discord.com/developers/reference#signed-attachment-cdn-urls)

Mức giữ dựa trên giá và giới hạn token của DeepInfra Hy4-flash. Nếu có tùy chọn retry tính phí ở gateway, tắt tùy chọn đó cho kết nối này. Nếu 9router trả model khác hoặc trả usage vượt giới hạn, bot dừng các lượt chat mới trong phần còn lại của tháng. Tính năng cảnh báo đến kênh heartbeat nằm ở M5.

## Vận hành kho skill bên ngoài

Sau `npm run build`, chạy `npm run skills -- --help` từ shell của tài khoản vận hành. `ALYA_SKILLS_STORE` chỉ định đường dẫn tới kho SQLite riêng, mặc định là `data/skills-store.sqlite`. Cấp quyền ghi thư mục kho và cơ sở dữ liệu cho tài khoản vận hành. Tiến trình đọc kho chỉ cần quyền đọc. CLI chạy độc lập với tiến trình Discord.

Lệnh staging tải gói đã pin và in danh sách tệp, checksum, thay đổi, kết quả quét và công cụ cần thiết. Lệnh kích hoạt xác minh lại và dùng đúng bytes đã lưu trong staging. Nếu dùng `--profile <file>`, truyền cùng profile ở cả hai lệnh. Profile là JSON do người vận hành quản lý với các trường tùy chọn `alias`, `category`, `intentProfile` và `allowedCapabilities`. Mặc định skill chưa có alias và chưa được duyệt công cụ nào. Với `skills-sh:<owner>/<repo>/<slug>` và `hermes:<category>/<slug>` (hoặc `hermes:optional/<category>/<slug>`), pin bằng `--commit` với đủ 40 ký tự hex.

`update <id>` dùng cùng hai bước với pin mới. `rollback <id> --expect-sha256 <digest>` khôi phục một generation đã duyệt trước đó sau khi xác minh lại. `remove <id>` gỡ con trỏ active. Thêm `--revoke` để chặn digest trên mọi ID cùng dùng bundle đó. Kho giữ các bản đã tải để đối chiếu audit và rollback. Kết quả quét tĩnh giúp quyết định cách ly, còn các quyền của từng lượt được kiểm tra tại runtime.

### Bật pilot Discord

Mỗi gói cần được kích hoạt riêng. Chọn một thư mục trong bảng rồi chạy lệnh từ thư mục gốc của Alya. Dùng cùng đường dẫn `ALYA_SKILLS_STORE` cho CLI và tiến trình Discord. Nếu bot đã khởi động trước khi kho được tạo, khởi động lại bot sau lần cài đầu để mở kho ở chế độ chỉ đọc.

| Thư mục pin và profile | Cách gọi trong Discord |
| --- | --- |
| `skills/translation/toby-translate` | `Dùng skill toby-translate: dịch sang tiếng Việt ...`. Có thể reply vào tin cần dịch. Cách gọi `dich` vẫn dùng skill sẵn có. |
| `skills/research/summarize` | `Tóm tắt https://example.org/bai-viet` hoặc `Tóm tắt đoạn sau: ...`. Reply `Tóm tắt` vào tin có URL dùng luồng Discord sẵn có. Hỏi đáp hoặc giải thích URL vẫn qua `doc-link`. |
| `optional-skills/communication/one-three-one-rule` | `Dùng skill one-three-one-rule: giúp tớ chọn giữa các phương án này ...`. Cài gói tùy chọn khi cần. |

```powershell
$skillDir = 'skills/translation/toby-translate'
$pin = Get-Content -Raw "$skillDir/pin.json" | ConvertFrom-Json
$revision = if ($pin.commit) { @('--commit', $pin.commit) } else { @('--version', $pin.version) }
$installArgs = @('install', $pin.canonicalId) + $revision + @('--profile', "$skillDir/profile.json")
npm run skills -- @installArgs
```

Kiểm tra trạng thái `staged`, verdict `clean` và giá trị `sha256` trùng với `rawManifestSha256` trong pin trước khi duyệt.

```powershell
npm run skills -- @installArgs --activate --expect-sha256 $pin.rawManifestSha256
npm run skills -- list --json
```

Pilot trả kết quả trong chat. Với URL, `summarize` cần adapter `web_extract` của 9router và chỉ trích dẫn nguồn đã đọc. Chỉ tải gói summarize, kể cả khi tài liệu upstream nhắc đến skill `fetch-content` cùng repo. Để tắt gói và quay về cách xử lý sẵn có, chạy `npm run skills -- remove $($pin.canonicalId)`. Khi dùng `rollback` về một generation cũ, triển khai lại pin và profile tương ứng với generation đó.
