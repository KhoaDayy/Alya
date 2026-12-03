# Alya — Kế hoạch xây dựng Discord AI bot

> Trạng thái: **M0 và M1 đã triển khai và kiểm thử cục bộ**. Đã xác minh bot online, đăng ký slash command và gửi reply trên kênh Discord test qua route DeepInfra. Hội thoại ba người đã được kiểm thử với Discord giả lập.
> **M2 đã bật trên Alya với route Gemini trong Vision Adapter.** Đã thử một ảnh và bốn ảnh mẫu qua 9router thật, kiểm tra tái sử dụng cache và chạy 18 test cục bộ. Còn thử ảnh đính kèm trong kênh Discord thật.
> Cập nhật: 2026-12-01

## 1. Mục tiêu

Alya là **một thành viên AI** của server, không phải chatbot hỏi-đáp:

- Chỉ trả lời khi được **mention** hoặc **reply**, không bao giờ tự chen vào.
- Hiểu hội thoại nhiều người, tiếng Việt, tiếng lóng, meme, sarcasm.
- Tính cách nhất quán, lấy cảm hứng từ Alya trong *Alya bàn bên* (xem `SOUL.md` ở mục 9).
- Xem **mọi ảnh** đính kèm, trả lời kiến thức (có search web), tạo ảnh, chặn 18+.
- Bộ nhớ dài hạn cho từng thành viên và cho cả server bằng **mem0 OSS**, cộng thêm review ngầm và tìm lại lịch sử theo kiểu Hermes.
- **Heartbeat**: Alya tự làm việc theo lịch và báo cáo cho admin. Admin thiết lập bằng chat tự nhiên.
- Chi phí tối đa **5 USD/tháng**, có chặn cứng.

## 2. Quyết định đã chốt

| Hạng mục | Quyết định |
|---|---|
| Ngôn ngữ / thư viện | TypeScript, Node 22, discord.js v14, better-sqlite3 (FTS5), `openai` SDK |
| Gateway AI | **9router** (`http://127.0.0.1:20128/v1`). Mọi lời gọi AI đi qua đây, **trừ Jev**. Bot chỉ biết một `AI_BASE_URL`, một key `alya` riêng, và các alias model |
| LLM chính | Gọi route `deepinfra/tencent/Hy4-flash` trực tiếp qua 9router. **Model dự phòng: để sau** (bắt buộc phải có vision và tool calling) |
| Đọc ảnh | Dùng trực tiếp route `gemini/gemini-2.5-flash` có trong Vision Adapter. Ledger dùng giá Gemini và chấp nhận ID Gemini 3.5 Flash-Lite theo lộ trình chuyển đổi của Google. [Thông báo của Google](https://ai.google.dev/gemini-api/docs/deprecations#gemini-2.5-flash-models) |
| Tính năng của 9router | **Tắt** Caveman, Ponytail và RTK cho key `alya` (chúng phá persona và làm sai kết quả tool) |
| Provider trong 9router | Chỉ dùng provider có API key. **Không** dùng gói subscription qua OAuth (Claude Code, Codex, Copilot, Kiro…) cho Alya |
| Chế độ suy nghĩ | `reasoning_effort: "none"` khi chat thường, `"low"` khi cần search |
| Model quyết định | Jev AI, **gọi thẳng, không qua 9router** (`JEV_BASE_URL` đổi được). Có 3 vai trò: router, chặn 18+, lọc trí nhớ |
| Tạo ảnh | M6 gọi `/v1/images/generations` của 9router qua route cấu hình có bảng giá. [Skill tạo ảnh](https://raw.githubusercontent.com/decolua/9router/refs/heads/master/skills/9router-image/SKILL.md) |
| Search web | M6 gọi `/v1/search` qua provider được chọn trong 9router. Khi cần nội dung trang, endpoint là `/v1/web/fetch`. [Skill search](https://raw.githubusercontent.com/decolua/9router/refs/heads/master/skills/9router-web-search/SKILL.md) · [Skill fetch](https://raw.githubusercontent.com/decolua/9router/refs/heads/master/skills/9router-web-fetch/SKILL.md) |
| Ngân sách | **Ledger trong bot quyết định**: chi phí = `usage` × bảng giá của model thực tế trong response. Thống kê của 9router chỉ để đối chiếu |
| Kích hoạt | Mention hoặc reply. Không DM. Không hiện "đang nhập", chỉ gửi khi đã có kết quả |
| Whitelist | Server: `ALLOWED_GUILD_IDS` trong `.env`, bot tự rời server lạ. Kênh: `/alya channel add\|remove\|list` |
| Ngữ cảnh | Đọc chuỗi reply và 20 tin trước lượt gọi, kèm tên người gửi. Trả lời tin đang gọi Alya, chỉ dùng nội dung cũ khi tin hiện tại nhắc lại hoặc cần nối tiếp. |
| Bộ nhớ | **mem0 OSS** (`mem0ai/oss`, chạy ngay trong bot). LLM và embedder (`bge-m3`) đi qua 9router, vector lưu ra đĩa. Tự nhớ mặc định. Lần đầu báo người đó. Có `/memory view\|forget\|off\|on`. Không lưu thông tin nhạy cảm |
| Lịch sử | Lưu 90 ngày trong các kênh whitelist (FTS5). Tin bị xóa trên Discord thì xóa theo. `/memory forget` xóa cả tin |
| Review ngầm | Kênh im lặng 10 phút thì review cuộc trò chuyện có Alya tham gia, rồi cập nhật bộ nhớ |
| An toàn | Chặn hoàn toàn 18+ (cả chữ lẫn ảnh). Được chửi thề vui, cà khịa nhẹ, không xúc phạm thật |
| Hạn mức | Cooldown 5 giây/người, tối đa 2 request song song, 20 lượt search/người/ngày, 5 ảnh/người/ngày, 5 USD/tháng |
| Chạy ở đâu | Máy Windows này trước (chạy 9router và bot song song), sau chuyển lên Oracle Free Tier bằng `docker compose` (bot + 9router). 9router chỉ nghe ở `127.0.0.1`; dashboard vào qua SSH tunnel, không mở ra internet |
| 9router không phản hồi | Alya im lặng, ghi log, không gửi lỗi vào kênh |

## 3. Kiến trúc

```
Discord ──► Gateway (discord.js)
              │  messageCreate / messageDelete / guildCreate / interactions
              ▼
          Gate: whitelist server+kênh → mention/reply? → cooldown → hàng đợi (2 song song)
              ▼
          ContextBuilder: reply chain + 20 tin + tên người gửi + ảnh
              ▼
          Vision: ảnh chính → gửi thẳng; ảnh phụ → caption song song (cache theo hash)
              ▼
          Jev (1 lần gọi, ~0.3s): router + chặn 18+
              │  needs_search? wants_image? nsfw? → chọn bộ tool + mức suy nghĩ
              ▼
          mem0.search: top 5/người có mặt + top 5 của server (embedding qua 9router)
              ▼
          PromptAssembler: SOUL → luật → ký ức server → ký ức người tham gia → transcript
              ▼
          9router ─► DeepInfra Hy4-flash cho chữ, Gemini cho ảnh, tối đa 4 lời gọi công cụ/lượt chat
              │  Công cụ chat: get_calendar_date, search_recent_messages
              │  Công cụ: remember, search_history, web_search*, web_extract*, image_generate*, clarify, heartbeat*
              ▼
          Gửi reply (cắt theo giới hạn 2000 ký tự, đính kèm ảnh nếu có)
              ▼
          Ledger: ghi token/ảnh/search → cộng dồn chi phí tháng

Nền:  ReviewWorker (idle 10 phút) · HeartbeatScheduler · RetentionJob (xóa tin > 90 ngày)
```
Jev là lời gọi AI duy nhất **không** đi qua 9router. Caption ảnh, tạo ảnh và web search đều đi qua 9router.
`*` chỉ bật khi đã cấu hình provider trong 9router. `heartbeat` chỉ mở cho `BOT_ADMIN_IDS`, và **code kiểm tra quyền**, không để model tự quyết.

### Cấu trúc thư mục

```
Alya/
├── SOUL.md                  # persona, bạn sửa được, nạp lại khi bot khởi động lại
├── .env.example
├── src/
│   ├── index.ts             # khởi động, đăng ký slash command
│   ├── config.ts            # đọc .env bằng zod
│   ├── discord/             # gateway, gate, context builder, gửi reply
│   ├── llm/                 # client 9router (OpenAI-compat), vòng tool, prompt assembler
│   ├── vision/              # chọn ảnh chính, caption ảnh phụ, cache
│   ├── jev/                 # client Jev, router, safety, memory-worthiness, fallback sang Hy4
│   ├── tools/               # remember, search_history, web_search, web_extract, image_generate, clarify, heartbeat
│   ├── memory/              # wrapper mem0 (add/search/getAll/deleteAll), lọc nhạy cảm, review worker
│   ├── heartbeat/           # scheduler + lưu lịch
│   ├── budget/              # ledger, bảng giá, hạn mức
│   ├── db/                  # schema, migration, truy vấn
│   └── commands/            # /memory, /alya channel, /alya usage
└── tests/
```

## 4. Bộ nhớ (mem0 OSS + phần khung của Hermes)

| Lớp | Nội dung | Lưu ở đâu | Ai ghi | Khi nào vào prompt |
|---|---|---|---|---|
| `SOUL.md` | Persona | File | Bạn | Luôn luôn, đứng đầu |
| Ký ức server | Meme nội bộ, chuyện cũ server, biệt danh, quy ước | mem0, `userId = server:<guildId>` | mem0 tự rút trong review ngầm | `search` top 5 theo tin hiện tại |
| Ký ức thành viên | Sở thích, cách nói chuyện, những điều đã kể | mem0, `userId = <discordId>` | mem0 tự rút trong review ngầm + tool `remember` | `search` top 5/người, **chỉ người có mặt trong ngữ cảnh** |
| Lịch sử | Tin nhắn 90 ngày trong kênh whitelist | SQLite FTS5 | Tự động | Alya gọi `search_history` khi cần (tìm nguyên văn) |

### Cấu hình mem0
- Dùng thư viện `mem0ai/oss` chạy trong process của bot. Không dùng mem0 Cloud, không chạy server mem0 riêng.
- **LLM rút thông tin**: alias trong 9router (mặc định là Hy4-flash, `reasoning_effort: none`).
- **Embedder**: `BAAI/bge-m3` (đa ngôn ngữ, hiểu tiếng Việt) qua `/v1/embeddings` của 9router. [Skill embedding](https://raw.githubusercontent.com/decolua/9router/refs/heads/master/skills/9router-embeddings/SKILL.md)
- **Vector store**: bắt buộc lưu ra đĩa. Ưu tiên loại lưu bằng SQLite trong file. Tới M3 sẽ kiểm tra SDK TypeScript có hỗ trợ không. Nếu không thì dùng Qdrant chạy bằng Docker, và thêm Qdrant vào `docker compose` khi lên Oracle.
- Thuật toán của mem0 chỉ **thêm**, không sửa hay xóa ký ức cũ. Khi có thông tin mâu thuẫn, mem0 dựa vào mốc thời gian để chọn cái mới hơn. Vì vậy không đặt giới hạn số mục cho mỗi người.

### Ghi
- **Review ngầm**: kênh im lặng 10 phút thì Jev hỏi "đoạn này có thông tin nào đáng nhớ không?". Nếu xác suất ≥ 0.5, bot gọi `memory.add(đoạn chat, { userId })` cho **từng người tham gia chưa tắt nhớ**, và gọi thêm một lần với `server:<guildId>` cho ký ức chung. Nếu thấp hơn thì bỏ qua, không tốn token.
- **Tool `remember`**: khi ai đó nói rõ "Alya nhớ giúp tớ…", Hy4 gọi tool này để ghi ngay, không chờ review. Code chỉ cho ghi vào chính người đang nói, hoặc vào ký ức server.

### Rào chắn (trong code)
- Người đã `/memory off` thì bot không bao giờ gọi `add` cho họ.
- Lần đầu ghi ký ức cho một người, bot gửi một câu báo trong kênh: "tớ sẽ nhớ vài điều về cậu, `/memory off` nếu không muốn".
- **Lọc nhạy cảm, 2 lớp**:
  - Prompt rút thông tin của mem0 được ghi rõ là không lấy nhóm nhạy cảm (sức khỏe, địa chỉ, số điện thoại, tài chính, xu hướng tính dục, chính trị).
  - Ngay sau mỗi lần `add`, Jev kiểm tra từng mẩu mới. Mẩu nào nhạy cảm thì xóa ngay.
- `/memory view` dùng `getAll({ userId })`. `/memory forget` dùng `deleteAll({ userId })` và xóa luôn tin của họ trong FTS5.
- Alya **không tiết lộ** ký ức của người này cho người khác. Luật nằm trong prompt, và code chỉ `search` ký ức của những người có mặt trong ngữ cảnh.

## 5. Jev AI: ba vai trò

Mỗi lượt phân loại đầu vào gộp nhiều câu hỏi vào **một** lần gọi Jev:

| Câu hỏi | Kiểu | Dùng để |
|---|---|---|
| `nsfw` | có/không | ≥ 0.3 thì từ chối theo giọng Alya, không gọi Hy4 |
| `needs_search` | có/không | ≥ 0.5 thì cho Hy4 tool `web_search` và bật `reasoning_effort: low` |
| `wants_image` | có/không | ≥ 0.5 thì cho Hy4 tool `image_generate` |
| `needs_history` | có/không | ≥ 0.5 thì cho Hy4 tool `search_history` |

- Router giúp Hy4 chỉ nhận đúng các tool cần dùng: ít token hơn, và model ít gọi tool sai hơn.
- **Tiếng Việt**: Jev kém chính xác với tiếng Việt. Nếu câu hỏi nằm trong vùng không chắc (0.35–0.65), bot đưa đủ tool cho Hy4 tự quyết.
- **Dự phòng**: Jev lỗi, timeout 2 giây, hoặc hết credit thì bot hỏi Hy4 các câu tương tự bằng structured output (JSON).
- **Prompt tạo ảnh** được kiểm tra `nsfw` thêm một lần nữa (ngưỡng 0.2) ngay trước khi gọi model ảnh.
- **Ảnh người dùng gửi lên**: dùng route Gemini đang cấu hình để kiểm tra và caption ảnh, rồi Jev kiểm tra `nsfw` trên phần caption. Chỉ đưa ảnh đã qua kiểm tra vào lượt sinh câu trả lời.
- Phản hồi do model sinh và kết quả công cụ lấy nội dung cũ được sàng lọc trước khi dùng. Trước khi lưu ký ức, Jev kiểm tra từng câu trích.

## 6. Heartbeat (thiết lập bằng chat)

- Admin (`BOT_ADMIN_IDS`) nói chuyện tự nhiên, ví dụ: *"@Alya mỗi tối 9h tóm tắt server hôm nay rồi gửi vào kênh này nhé"*. Alya gọi tool `heartbeat_manage` với một trong các thao tác `create | list | update | pause | resume | delete | run_now`.
- Mỗi heartbeat gồm: lịch chạy (cron, múi giờ `Asia/Ho_Chi_Minh`), **lệnh đứng** (nội dung việc cần làm), và **kênh báo cáo** (kênh nơi admin thiết lập, hoặc kênh admin chỉ định).
- Được tạo nhiều heartbeat. Lịch lưu trong SQLite nên khởi động lại không mất. Mỗi lần chạy, bot đọc lại lệnh đứng mới nhất.
- Mỗi lần chạy là một lượt Alya đầy đủ: dùng được `search_history`, xem các lần chặn 18+ và lỗi gần đây. Báo cáo viết bằng giọng Alya, gửi vào kênh báo cáo. Nếu không có gì đáng báo, Alya trả lời ngắn hoặc im lặng tùy lệnh đứng.
- Người không có trong `BOT_ADMIN_IDS` nhờ đặt heartbeat thì code không đưa tool `heartbeat_manage` cho Hy4, và Alya từ chối theo kiểu nhân vật.
- Chi phí heartbeat tính chung vào giới hạn 5 USD/tháng.

## 7. Dữ liệu (SQLite)

`messages` (+ bảng FTS5 `messages_fts`) · `member_settings` (đã tắt nhớ / đã được báo) · `channel_whitelist` · `image_captions` (key = sha256 của URL ảnh) · `usage_ledger` (loại, token, chi phí USD, thời điểm, user) · `user_quotas_daily` · `heartbeats` · `heartbeat_runs` · `moderation_events`.

Ký ức nằm trong vector store của mem0 và lịch sử SQLite riêng của mem0, tách khỏi DB của bot.

## 8. Ước tính chi phí (server ít người gọi)

Giả định 100 lần gọi/ngày, mỗi lần ~8k token vào (phần lớn dùng giá cache) và ~300 token ra:

- Hy4-flash: khoảng **0.3–0.8 USD/tháng**.
- Caption ảnh phụ, review ngầm + mem0 rút thông tin, heartbeat: khoảng **< 0.4 USD/tháng**.
- Embedding bge-m3 cho `mem0.search` và `add`: gần như bằng 0.
- Jev: ledger tính theo `usage.input_tokens` và bảng giá TypeSafe của phiên bản model đang dùng. [Giá Jev](https://docs.typesafe.ai/models)
- Ảnh và search: phụ thuộc lựa chọn sau này. Bị chặn bởi 5 ảnh và 20 search mỗi người mỗi ngày.
- **Chặn cứng**: ledger dừng lượt gọi AI khi đạt hạn mức 5 USD/tháng và làm mới hạn mức vào ngày 1 theo giờ Việt Nam. Số liệu chỉ hiển thị trong phản hồi riêng tư của `/alya usage`.

## 9. Persona của Alya

Persona đang dùng nằm trong [SOUL.md](SOUL.md). Nội dung mô tả động lực, giọng chat, mức độ thân thiết và phản ứng theo tình huống. Các nguồn về nhân vật được ghi trong [README.md](README.md#cơ-sở-xây-dựng-persona).

## 10. Lộ trình

| Mốc | Nội dung | Kiểm chứng |
|---|---|---|
| M0 | Khung dự án, config, DB, migration, whitelist, slash command khung. Hướng dẫn cài 9router với key `alya`, route `deepinfra/tencent/Hy4-flash` và Caveman/Ponytail/RTK tắt | `pnpm test`, bot online trên server test, gọi thử Hy4-flash qua 9router |
| M1 | Trả lời mention/reply + SOUL + ngữ cảnh nhiều người + hàng đợi + ledger + chặn ngân sách | Chat thử nhóm 3 người, kiểm tra tên/ngữ cảnh |
| M2 | Vision: ảnh chính + caption ảnh phụ + cache | Gửi 1 ảnh, rồi 4 ảnh trong một tin |
| M3 | Bộ nhớ: mem0 OSS (kiểm tra vector store lưu ra đĩa), embedder bge-m3 qua 9router, tool `remember`, `search_history`, review ngầm, lọc nhạy cảm, `/memory` | Kể một sở thích, khởi động lại bot, hôm sau hỏi lại. `/memory forget` xóa sạch. Kể số điện thoại thì không bị lưu |
| M4 | Jev: router + chặn 18+ + lọc trí nhớ + dự phòng Hy4 | Bộ test prompt 18+ (chặn hết) + câu hỏi cần search |
| M5 | Heartbeat bằng chat + scheduler | Admin đặt heartbeat 2 phút, nhận báo cáo; người thường bị từ chối |
| M6 | Search web + tạo ảnh qua 9router (kiểm tra lại định dạng endpoint search của 9router trước) | Hỏi tin tức hôm nay; nhờ vẽ ảnh; prompt 18+ bị chặn |
| M7 | `docker compose` (bot + 9router) lên Oracle, 9router chỉ nghe ở 127.0.0.1, backup SQLite | Bot chạy 24/7, tự khởi động lại; dashboard 9router không truy cập được từ ngoài |

## 11. Còn mở

1. **Provider tạo ảnh trong 9router**: chưa chốt (các lựa chọn trên DeepInfra: FLUX-2-klein-4b khoảng $0.014, FLUX-1-schnell khoảng $0.002, FLUX-2-pro $0.015).
2. **Provider web trong 9router**: Brave Search và Exa Extract đã xác minh ở M6.
2b. **Model dự phòng**: để sau, bắt buộc phải có vision và tool calling.
2c. **Vector store cho mem0**: SQLite trong file nếu SDK TypeScript hỗ trợ, nếu không thì Qdrant. Kiểm tra ở M3.
3. **Trang Jev**: mình tra trang chính thức của TypeSafe khi tới M4. Bạn cần tạo tài khoản và API key.
4. **Oracle VPS**: bạn chưa có tài khoản. Không chặn M0–M6.
5. **Việc bạn tự làm**: tạo application trên Discord Developer Portal, bật **Message Content Intent**, lấy bot token, tạo API key DeepInfra. Không đưa key vào chat: bạn tự điền vào `.env`.

## 12. Rủi ro

- **Jev kém chính xác với tiếng Việt**: đã giảm rủi ro bằng vùng không chắc và dự phòng Hy4. Nếu router sai nhiều, có thể tắt router và chỉ giữ Jev cho chặn 18+.
- **Mô tả ảnh phụ có thể bỏ sót chi tiết nhỏ**. Bot gửi ảnh chính trực tiếp để model thấy ảnh đầy đủ.
- **Quyền riêng tư**: mọi tin trong ngữ cảnh đều được gửi tới DeepInfra (zero retention) và Jev (bên thứ ba). Nên ghi điều này vào luật server.
- **9router là điểm lỗi duy nhất**: 9router chết thì Alya câm. Đã xử lý bằng cách im lặng và ghi log; có thể cho heartbeat báo việc này sau. Khi cập nhật 9router, cần kiểm tra lại xem Caveman/RTK có bị bật lại cho key `alya` không.
- **mem0 chỉ thêm, không sửa**: ký ức sai hoặc cũ không bị ghi đè, mà chỉ bị xếp hạng thấp hơn khi tìm. Nếu cần sửa thì người đó dùng `/memory forget` rồi để bot học lại. Chất lượng rút thông tin bằng tiếng Việt cần kiểm thử ở M3.
- **Prompt injection**: thành viên có thể cố dụ Alya ghi bậy vào bộ nhớ hoặc lộ ký ức của người khác. Đã chặn bằng luật trong code (đã nêu ở mục 4 và 6), không chỉ dựa vào prompt.
