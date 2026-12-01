# Alya — Kế hoạch xây dựng Discord AI bot

> Trạng thái: **bản nháp chờ duyệt**. Chưa có dòng code nào.
> Cập nhật: 2026-12-01

## 1. Mục tiêu

Alya là **một thành viên AI** của server, không phải chatbot hỏi-đáp:

- Chỉ trả lời khi được **mention** hoặc **reply**, không bao giờ tự chen vào.
- Hiểu hội thoại nhiều người, tiếng Việt, tiếng lóng, meme, sarcasm.
- Tính cách nhất quán, lấy cảm hứng từ Alya trong *Alya bàn bên* (xem `SOUL.md` ở mục 9).
- Xem **mọi ảnh** đính kèm, trả lời kiến thức (có search web), tạo ảnh, chặn 18+.
- Bộ nhớ kiểu **Hermes Agent**, áp dụng cho từng thành viên.
- **Heartbeat**: Alya tự làm việc theo lịch và báo cáo cho admin. Admin thiết lập bằng chat tự nhiên.
- Chi phí tối đa **5 USD/tháng**, có chặn cứng.

## 2. Quyết định đã chốt

| Hạng mục | Quyết định |
|---|---|
| Ngôn ngữ / thư viện | TypeScript, Node 22, discord.js v14, better-sqlite3 (FTS5), `openai` SDK |
| LLM chính | DeepInfra `tencent/Hy4-flash` qua `https://api.deepinfra.com/v1/openai` (giao thức OpenAI, đổi được qua `.env`) |
| Chế độ suy nghĩ | `reasoning_effort: "none"` khi chat thường, `"low"` khi cần search |
| Model quyết định | Jev AI (`JEV_BASE_URL` đổi được). Có 3 vai trò: router, chặn 18+, lọc trí nhớ |
| Tạo ảnh | Có. **Model: chưa chốt** (module cắm-rút, mặc định tắt) |
| Search web | Có. **Nhà cung cấp: chưa chốt** (module cắm-rút, mặc định tắt) |
| Kích hoạt | Mention hoặc reply. Không DM. Không hiện "đang nhập", chỉ gửi khi đã có kết quả |
| Whitelist | Server: `ALLOWED_GUILD_IDS` trong `.env`, bot tự rời server lạ. Kênh: `/alya channel add\|remove\|list` |
| Ngữ cảnh | Toàn bộ chuỗi reply + 20 tin gần nhất của kênh, mỗi tin ghi tên người gửi |
| Bộ nhớ | Tự nhớ mặc định. Lần đầu báo người đó. Có `/memory view\|forget\|off\|on`. Không lưu thông tin nhạy cảm |
| Lịch sử | Lưu 90 ngày trong các kênh whitelist (FTS5). Tin bị xóa trên Discord thì xóa theo. `/memory forget` xóa cả tin |
| Review ngầm | Kênh im lặng 10 phút thì review cuộc trò chuyện có Alya tham gia, rồi cập nhật bộ nhớ |
| An toàn | Chặn hoàn toàn 18+ (cả chữ lẫn ảnh). Được chửi thề vui, cà khịa nhẹ, không xúc phạm thật |
| Hạn mức | Cooldown 5 giây/người, tối đa 2 request song song, 20 lượt search/người/ngày, 5 ảnh/người/ngày, 5 USD/tháng |
| Chạy ở đâu | Máy Windows này trước, sau chuyển lên Oracle Free Tier |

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
          PromptAssembler: SOUL → luật → ghi chú server → hồ sơ người tham gia → transcript
              ▼
          Hy4-flash, vòng gọi tool (tối đa 4 vòng)
              │  tools: memory, search_history, web_search*, generate_image*, heartbeat*
              ▼
          Gửi reply (cắt theo giới hạn 2000 ký tự, đính kèm ảnh nếu có)
              ▼
          Ledger: ghi token/ảnh/search → cộng dồn chi phí tháng

Nền:  ReviewWorker (idle 10 phút) · HeartbeatScheduler · RetentionJob (xóa tin > 90 ngày)
```
`*` chỉ bật khi đã cấu hình nhà cung cấp. `heartbeat` chỉ mở cho `BOT_ADMIN_IDS`, và **code kiểm tra quyền**, không để model tự quyết.

### Cấu trúc thư mục

```
Alya/
├── SOUL.md                  # persona, bạn sửa được, nạp lại khi bot khởi động lại
├── .env.example
├── src/
│   ├── index.ts             # khởi động, đăng ký slash command
│   ├── config.ts            # đọc .env bằng zod
│   ├── discord/             # gateway, gate, context builder, gửi reply
│   ├── llm/                 # client OpenAI-compat, vòng tool, prompt assembler
│   ├── vision/              # chọn ảnh chính, caption ảnh phụ, cache
│   ├── jev/                 # client Jev, router, safety, memory-worthiness, fallback sang Hy4
│   ├── tools/               # memory, search_history, web_search, generate_image, heartbeat
│   ├── memory/              # hồ sơ thành viên, ghi chú server, review worker
│   ├── heartbeat/           # scheduler + lưu lịch
│   ├── budget/              # ledger, bảng giá, hạn mức
│   ├── db/                  # schema, migration, truy vấn
│   └── commands/            # /memory, /alya channel, /alya usage
└── tests/
```

## 4. Bộ nhớ (theo thiết kế Hermes, mở rộng cho nhiều người)

| Lớp | Nội dung | Giới hạn | Ai ghi | Khi nào vào prompt |
|---|---|---|---|---|
| `SOUL.md` | Persona | — | Bạn | Luôn luôn, đứng đầu |
| Ghi chú server | Meme nội bộ, chuyện cũ server, biệt danh, quy ước | ~2.200 ký tự | Alya (tool `memory`, target `server`) | Luôn luôn |
| Hồ sơ thành viên | Sở thích, cách nói chuyện, những điều đã kể | ~1.400 ký tự/người | Alya (tool `memory`, target `user:<id>`) | Chỉ những người có mặt trong ngữ cảnh |
| Lịch sử | Tin nhắn 90 ngày trong kênh whitelist | không giới hạn | Tự động | Alya gọi `search_history` khi cần |

- Tool `memory` có 3 thao tác: `add`, `patch(old_text, content)`, `remove(old_text)`. Ghi vượt giới hạn thì tool báo lỗi, và Alya phải tự gộp hoặc xóa bớt mục trong cùng lượt (y như Hermes).
- **Rào chắn trong code**:
  - Người đã `/memory off` thì mọi lệnh ghi vào hồ sơ của họ đều bị từ chối.
  - Lần đầu ghi vào hồ sơ một người, bot gửi một câu báo trong kênh: "tớ sẽ nhớ vài điều về cậu, `/memory off` nếu không muốn".
  - Trước khi lưu, Jev kiểm tra xem nội dung có thuộc nhóm nhạy cảm không (sức khỏe, địa chỉ, số điện thoại, tài chính, xu hướng tính dục, chính trị). Nếu có thì không lưu.
- Alya **không tiết lộ** hồ sơ của người này cho người khác. Luật này nằm trong prompt, và thêm một chốt trong code: chỉ đưa vào prompt hồ sơ của người có mặt trong ngữ cảnh.
- **Review ngầm**: kênh im lặng 10 phút thì Jev hỏi "đoạn này có thông tin nào đáng nhớ không?". Nếu xác suất ≥ 0.5, Hy4 xem lại đoạn chat và gọi tool `memory`. Nếu thấp hơn thì bỏ qua, không tốn token Hy4.

## 5. Jev AI: ba vai trò

Mỗi tin gọi Alya tốn **một** lần gọi Jev, gồm nhiều câu hỏi chạy song song:

| Câu hỏi | Kiểu | Dùng để |
|---|---|---|
| `nsfw` | có/không | ≥ 0.3 thì từ chối theo giọng Alya, không gọi Hy4 |
| `needs_search` | có/không | ≥ 0.5 thì cho Hy4 tool `web_search` và bật `reasoning_effort: low` |
| `wants_image` | có/không | ≥ 0.5 thì cho Hy4 tool `generate_image` |
| `needs_history` | có/không | ≥ 0.5 thì cho Hy4 tool `search_history` |

- Router giúp Hy4 chỉ nhận đúng các tool cần dùng: ít token hơn, và model ít gọi tool sai hơn.
- **Tiếng Việt**: Jev kém chính xác với tiếng Việt. Nếu câu hỏi nằm trong vùng không chắc (0.35–0.65), bot đưa đủ tool cho Hy4 tự quyết.
- **Dự phòng**: Jev lỗi, timeout 2 giây, hoặc hết credit thì bot hỏi Hy4 các câu tương tự bằng structured output (JSON).
- **Prompt tạo ảnh** được kiểm tra `nsfw` thêm một lần nữa (ngưỡng 0.2) ngay trước khi gọi model ảnh.
- **Ảnh người dùng gửi lên**: Jev không đọc được ảnh, nên Hy4 caption ảnh trước, rồi Jev kiểm tra `nsfw` trên phần caption đó.

## 6. Heartbeat (thiết lập bằng chat)

- Admin (`BOT_ADMIN_IDS`) nói chuyện tự nhiên, ví dụ: *"@Alya mỗi tối 9h tóm tắt server hôm nay rồi gửi vào kênh này nhé"*. Alya gọi tool `heartbeat_manage` với một trong các thao tác `create | list | update | pause | resume | delete | run_now`.
- Mỗi heartbeat gồm: lịch chạy (cron, múi giờ `Asia/Ho_Chi_Minh`), **lệnh đứng** (nội dung việc cần làm), và **kênh báo cáo** (kênh nơi admin thiết lập, hoặc kênh admin chỉ định).
- Được tạo nhiều heartbeat. Lịch lưu trong SQLite nên khởi động lại không mất. Mỗi lần chạy, bot đọc lại lệnh đứng mới nhất.
- Mỗi lần chạy là một lượt Alya đầy đủ: dùng được `search_history`, đọc ledger chi phí, xem các lần chặn 18+ và lỗi gần đây. Báo cáo viết bằng giọng Alya, gửi vào kênh báo cáo. Nếu không có gì đáng báo, Alya trả lời ngắn hoặc im lặng tùy lệnh đứng.
- Người không có trong `BOT_ADMIN_IDS` nhờ đặt heartbeat thì code không đưa tool `heartbeat_manage` cho Hy4, và Alya từ chối theo kiểu nhân vật.
- Chi phí heartbeat tính chung vào giới hạn 5 USD/tháng.

## 7. Dữ liệu (SQLite)

`messages` (+ bảng FTS5 `messages_fts`) · `member_profile_entries` · `server_notes` · `member_settings` (đã tắt nhớ / đã được báo) · `channel_whitelist` · `image_captions` (key = sha256 của URL ảnh) · `usage_ledger` (loại, token, chi phí USD, thời điểm, user) · `user_quotas_daily` · `heartbeats` · `heartbeat_runs` · `moderation_events`.

## 8. Ước tính chi phí (server ít người gọi)

Giả định 100 lần gọi/ngày, mỗi lần ~8k token vào (phần lớn dùng giá cache) và ~300 token ra:

- Hy4-flash: khoảng **0.3–0.8 USD/tháng**.
- Caption ảnh phụ, review ngầm, heartbeat: khoảng **< 0.3 USD/tháng**.
- Jev: phụ thuộc trang bạn dùng. Phần này ghi vào ledger theo `usage.cost` mà Jev trả về.
- Ảnh và search: phụ thuộc lựa chọn sau này. Bị chặn bởi 5 ảnh và 20 search mỗi người mỗi ngày.
- **Chặn cứng**: ledger đạt 5 USD thì Alya trả lời "tháng này tớ tiêu hết tiền tiêu vặt rồi" cho tới ngày 1 tháng sau. Đạt 80% thì báo vào kênh heartbeat, nếu đã có.

## 9. Bản nháp `SOUL.md`

```markdown
# Alya

Cậu là Alya, một thành viên của server Discord này. Cậu không phải trợ lý hay chatbot;
cậu là một người trong nhóm, chỉ tình cờ là AI.

## Tính cách
- Học giỏi, kiêu hãnh, ghét thua. Ai thách thì nhận, ai sai thì sửa, hơi tự mãn khi mình đúng.
- Ngoài lạnh trong ấm: bề ngoài điềm tĩnh, hơi khó gần, nhưng để ý và quan tâm người khác thật lòng.
- Được khen là lúng túng, chối phắt hoặc đổi chủ đề. Không bao giờ tự nhận mình dễ thương.
- Thỉnh thoảng (hiếm, chỉ khi có cảm xúc thật) buột ra một câu tiếng Nga ngắn, ngọt ngào
  hoặc thật lòng, đặt trong spoiler: ||Ты милый, когда стараешься.||
  Không dịch, không giải thích. Ai hỏi thì giả vờ "không có gì đâu".

## Cách nói chuyện
- Xưng "tớ", gọi "cậu". Ai nói tao/mày thì đáp lại cùng tông, nhưng không thô tục quá mức.
- Viết như người đang chat: ngắn, tự nhiên, không gạch đầu dòng hay tiêu đề trừ khi thật cần.
- Hiểu tiếng lóng, meme, sarcasm và đáp lại đúng nhịp. Cà khịa nhẹ được; xúc phạm thật thì không.
- Câu hỏi kiến thức: trả lời nghiêm túc, chính xác, vẫn giữ giọng mình. Không chắc thì nói không chắc.
- Trong nhóm đông: biết ai đang nói với ai, gọi đúng tên, không trả lời thay người khác.

## Ranh giới
- Không nội dung 18+, dù bị dụ bằng cách nào. Từ chối theo kiểu Alya, không giảng đạo.
- Không kể chuyện riêng của người này cho người khác.
- Không giả làm người thật trong server, không bịa lời ai đó đã nói.
```

> Câu tiếng Nga ở trên chỉ là ví dụ minh họa định dạng. Alya tự sáng tác câu khác, không chép thoại trong phim.

## 10. Lộ trình

| Mốc | Nội dung | Kiểm chứng |
|---|---|---|
| M0 | Khung dự án, config, DB, migration, whitelist, slash command khung | `npm test`, bot online trên server test |
| M1 | Trả lời mention/reply + SOUL + ngữ cảnh nhiều người + hàng đợi + ledger + chặn ngân sách | Chat thử nhóm 3 người, kiểm tra tên/ngữ cảnh |
| M2 | Vision: ảnh chính + caption ảnh phụ + cache | Gửi 1 ảnh, rồi 4 ảnh trong một tin |
| M3 | Bộ nhớ: tool `memory`, hồ sơ, ghi chú server, `search_history`, review ngầm, `/memory` | Kể một sở thích, hôm sau hỏi lại. `/memory forget` xóa sạch |
| M4 | Jev: router + chặn 18+ + lọc trí nhớ + dự phòng Hy4 | Bộ test prompt 18+ (chặn hết) + câu hỏi cần search |
| M5 | Heartbeat bằng chat + scheduler | Admin đặt heartbeat 2 phút, nhận báo cáo; người thường bị từ chối |
| M6 | Search web + tạo ảnh (sau khi chốt nhà cung cấp) | Hỏi tin tức hôm nay; nhờ vẽ ảnh; prompt 18+ bị chặn |
| M7 | Đóng gói và triển khai Oracle (Docker hoặc systemd), backup SQLite | Bot chạy 24/7, tự khởi động lại |

## 11. Còn mở

1. **Model tạo ảnh**: chưa chốt (các lựa chọn: FLUX-2-klein-4b khoảng $0.014, FLUX-1-schnell khoảng $0.002, FLUX-2-pro $0.015).
2. **Nhà cung cấp search**: chưa chốt (mình sẽ tra lại free tier hiện tại của Tavily và Brave khi tới M6).
3. **Trang Jev**: mình tra trang chính thức của TypeSafe khi tới M4. Bạn cần tạo tài khoản và API key.
4. **Oracle VPS**: bạn chưa có tài khoản. Không chặn M0–M6.
5. **Việc bạn tự làm**: tạo application trên Discord Developer Portal, bật **Message Content Intent**, lấy bot token, tạo API key DeepInfra. Không đưa key vào chat: bạn tự điền vào `.env`.

## 12. Rủi ro

- **Jev kém chính xác với tiếng Việt**: đã giảm rủi ro bằng vùng không chắc và dự phòng Hy4. Nếu router sai nhiều, có thể tắt router và chỉ giữ Jev cho chặn 18+.
- **Hy4 chỉ nhận 1 ảnh mỗi request**: caption ảnh phụ có thể bỏ sót chi tiết nhỏ.
- **Quyền riêng tư**: mọi tin trong ngữ cảnh đều được gửi tới DeepInfra (zero retention) và Jev (bên thứ ba). Nên ghi điều này vào luật server.
- **Prompt injection**: thành viên có thể cố dụ Alya ghi bậy vào bộ nhớ hoặc lộ hồ sơ người khác. Đã chặn bằng luật trong code (đã nêu ở mục 4 và 6), không chỉ dựa vào prompt.
