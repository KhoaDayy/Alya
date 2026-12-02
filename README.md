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

Để bật `image_generate`, cấu hình Cloudflare Account ID và Workers AI API token trong provider Cloudflare ở dashboard 9router. Cho phép key `alya` gọi route `cf/@cf/black-forest-labs/flux-2-klein-9b` và đặt `AI_VISION_ENABLED=true` để kiểm duyệt ảnh. Alya kiểm tra prompt trước khi tạo và duyệt ảnh trả về trước khi đính kèm trên Discord. Ledger ghi 0,015 USD cho mỗi ảnh 1024×1024 được provider xác nhận. [Skill tạo ảnh](https://raw.githubusercontent.com/decolua/9router/refs/heads/master/skills/9router-image/SKILL.md) · [Giá Cloudflare Workers AI](https://developers.cloudflare.com/workers-ai/platform/pricing/#image-model-pricing)

Khi chưa đặt `AI_IMAGE_MODEL`, Alya mặc định dùng `cf/@cf/black-forest-labs/flux-2-klein-9b`. Nếu `.env` đang dùng `gemini/gemini-2.5-flash-image`, hãy chuyển sang route Cloudflare sau khi cấu hình provider. Với model chưa hỗ trợ, Alya ghi cảnh báo lúc khởi động, tắt tạo ảnh và vẫn đăng nhập Discord. Đặt `AI_IMAGE_MODEL=` để chủ động tắt tạo ảnh.

`clarify` cho Alya hỏi lại một câu khi thiếu dữ kiện. `search_history` hỗ trợ giới hạn theo ngày Việt Nam trong kênh hiện tại. Hạn mức nội bộ dùng chung giữa tìm và đọc web, còn tạo ảnh có hạn mức theo ngày riêng.

Alya đọc `skills/*/SKILL.md` khi khởi động. Mỗi lượt, system prompt chỉ chứa tên và mô tả của những skill dùng được với công cụ Jev đã định tuyến. Model gọi `skill_view` để đọc hướng dẫn khi cần cho tin hiện tại. Khi thêm skill, đặt `name` trùng với tên thư mục, thêm `description` một dòng và `requires_tool` nếu skill cần một công cụ cụ thể. [Hermes Skills System](https://hermes-agent.nousresearch.com/docs/user-guide/features/skills)

Các skill chuyển thể từ ClawHub dùng công cụ sẵn có của Alya.

| Skill | Ví dụ | Công cụ |
| --- | --- | --- |
| [Dịch](https://clawhub.ai/ivangdavila/skills/translate) | `Dịch sang tiếng Anh: Hẹn cậu ngày mai` | Model chat |
| [Thời tiết](https://clawhub.ai/steipete/skills/weather) | `Mai ở Hà Nội có mưa không?` | `weather_forecast` dùng wttr.in, dự phòng Open-Meteo |
| [Tra arXiv](https://clawhub.ai/ractorrr/skills/arxiv) | `Tìm bài arXiv về speculative decoding` | `web_search`, đọc bài bằng `web_extract` khi khả dụng |
| [Tạo ảnh](https://clawhub.ai/bustes01/skills/text-to-image-free) | `Vẽ một chú mèo du hành vũ trụ theo kiểu màu nước` | `image_generate` qua 9router khi đã cấu hình model ảnh |

Phiên bản nguồn của từng bản chuyển thể nằm trong `SKILL.md`.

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

Mỗi lượt chat chạy tối đa bốn lời gọi công cụ. Bot kiểm tra tham số, gửi kết quả công cụ riêng cho model và tính chi phí cho từng lượt gọi 9router. Prompt phân biệt persona, quy tắc trả lời, thời điểm Discord ghi nhận và hội thoại. Cách dựng prompt và xử lý công cụ dựa trên các mẫu của Hermes. [Prompt builder của Hermes](https://github.com/NousResearch/hermes-agent/blob/main/agent/system_prompt.py) · [Vòng gọi công cụ của Hermes](https://hermes-agent.nousresearch.com/docs/developer-guide/tools-runtime)

`/alya trace` gửi riêng cho người có quyền **Quản lý máy chủ** tối đa 20 lượt gọi công cụ gần đây trong kênh hiện tại. SQLite giữ tên công cụ, trạng thái và thời gian chạy trong bảy ngày.

`/alya usage` gửi riêng cho người có quyền **Quản lý máy chủ** số liệu chi phí và số tiền đang giữ của mọi server dùng chung bot. Hạn mức là 5 USD mỗi tháng theo giờ Việt Nam, bao gồm cả lượt chat từ `check:router` khi dùng chung file SQLite. Ledger giữ tối đa khoảng 0,074 USD trước mỗi lượt Hy4-flash và chốt lại theo `usage` khi có phản hồi. Nếu request lỗi hoặc thiếu usage, khoản giữ vẫn được tính vào ngân sách. [Giá và giới hạn Hy4-flash](https://deepinfra.com/tencent/Hy4-flash)

Thử mention Alya kèm một ảnh, rồi thử bốn ảnh trong một tin. Ảnh lấy từ file Discord định dạng PNG, JPEG, WebP hoặc GIF. Gemini nhận trực tiếp ảnh chính và tạo mô tả riêng cho từng ảnh phụ. Mô tả được cache trong SQLite theo SHA-256 của URL ảnh đã bỏ chữ ký tạm, với thời hạn 90 ngày. Tối đa hai request 9router chạy cùng lúc. Ledger giữ trước tối đa khoảng 0,316 USD cho mỗi request Gemini và chốt theo lượng token thực tế. [Giá Gemini](https://ai.google.dev/gemini-api/docs/pricing#gemini-3.5-flash-lite) · [URL có chữ ký của Discord](https://docs.discord.com/developers/reference#signed-attachment-cdn-urls)

Mức giữ dựa trên giá và giới hạn token của DeepInfra Hy4-flash. Nếu có tùy chọn retry tính phí ở gateway, tắt tùy chọn đó cho kết nối này. Nếu 9router trả model khác hoặc trả usage vượt giới hạn, bot dừng các lượt chat mới trong phần còn lại của tháng. Tính năng cảnh báo đến kênh heartbeat nằm ở M5.
