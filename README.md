# Alya

Alya là bot Discord viết bằng TypeScript. Bot trả lời khi được mention hoặc khi có người reply tin của Alya, kể cả khi tắt ping. Bot hoạt động trong máy chủ và kênh được phép, với persona đọc từ [SOUL.md](SOUL.md) lúc khởi động.

## Mục lục

- [Tính năng](#tính-năng)
- [Kiến trúc](#kiến-trúc)
- [Cài đặt nhanh](#cài-đặt-nhanh)
- [Thiết lập Discord](#thiết-lập-discord)
- [Vận hành](#vận-hành)
- [Phát triển](#phát-triển)
- [Bảo mật và giới hạn](#bảo-mật-và-giới-hạn)

## Tính năng

- **Chat và bộ nhớ.** Alya hiểu chuỗi reply, tìm tin bằng SQLite FTS trong kênh hiện tại và có thể đọc trích đoạn quanh một kết quả. Mem0 OSS lưu ký ức cá nhân theo người và kênh, cùng ký ức chung của kênh. Người dùng quản lý dữ liệu của mình qua `/memory`.
- **Web, thời tiết và vision.** Khi đã cấu hình 9router, Alya tự tìm nguồn cho thông tin chưa chắc hoặc có thể đã đổi và dẫn nguồn đã dùng. Lời chào và chat xã giao được trả lời trực tiếp. Dự báo dùng wttr.in với Open-Meteo dự phòng. Khi bật vision, Alya có thể đọc ảnh liên quan trong ngữ cảnh Discord.
- **Heartbeat.** Quản trị viên Alya đặt lịch qua chat để nhắc một lần, lặp theo khoảng thời gian hoặc chạy theo cron. Báo cáo gửi vào kênh lưu lịch và tắt ping.
- **Kiểm duyệt và theo dõi.** Jev sàng lọc đầu vào, kết quả công cụ và lời đáp. Hy4-flash phân loại dự phòng. `/alya usage` xem ledger chi phí và `/alya trace` xem hoạt động công cụ.
- **Skill.** Skill hoạt động như Hermes Agent: system prompt liệt kê mọi skill đã bật, model tự nạp một hoặc nhiều skill bằng `skill_view` rồi làm theo. Skill là hướng dẫn, không giới hạn công cụ. Người dùng có thể mô tả việc cần làm, nhắc tên skill hoặc dùng `/skill`. [Danh mục và cách dùng](docs/van-hanh.md#skill)
- **Pilot Discord.** Mặc định tắt. Pilot cho phép đọc tên máy chủ, tên hiển thị của thành viên và ghim hoặc bỏ ghim qua thẻ xác nhận riêng tư.
- **Tạo ảnh.** Mặc định tắt. `main` hỗ trợ Gemini Flash Image qua 9router khi đã bật vision. Route Cloudflare FLUX đang ở [PR #12](https://github.com/KhoaDayy/Alya/pull/12).

## Kiến trúc

```text
src/
├── index.ts           Khởi tạo bot và kết nối dịch vụ
├── config.ts          Đọc và kiểm tra cấu hình
├── discord/           Gateway, ngữ cảnh chat và chính sách Discord
├── commands/          Slash command
├── llm/               Guard, vòng gọi model và dispatcher
├── tools/             Registry, công cụ và giới hạn kết quả
├── providers/         9router, Jev và thời tiết
├── memory/ · vision/  Bộ nhớ, lưu lịch sử và xử lý ảnh
├── heartbeat/        Lịch và báo cáo
├── skills/            Thư viện, hub, migration và CLI skill
└── db/ · budget/      SQLite, migration, trace và ledger
```

Gateway lọc guild và kênh, tải ngữ cảnh rồi chuyển lượt qua **guard → registry và policy → dispatcher → result-budget → trace**. Guard kiểm duyệt và cung cấp tín hiệu định tuyến. Registry cấp tool theo quyền và trạng thái dịch vụ. System prompt của lượt chat thường liệt kê skill đủ điều kiện và công cụ sẵn có theo nhóm để model tự chọn. Dispatcher kiểm tra tham số, kiểm lại quyền và chạy tuần tự. Result-budget giới hạn dữ liệu trả về model, trace ghi metadata từng lời gọi. Chat và heartbeat dùng chung vòng gọi model. Guard kiểm tra lời đáp trước khi gửi.

## Cài đặt nhanh

Dùng **Node.js 22 từ 22.13 trở lên** và **pnpm 11.18.0**. Chạy tại thư mục gốc của repo. Nếu chưa có `.env`, tạo từ [mẫu](.env.example).

```powershell
Copy-Item .env.example .env
```

Lấy token và ID máy chủ theo phần [Thiết lập Discord](#thiết-lập-discord), rồi điền cấu hình. Trên Bash, lệnh tạo file tương ứng là `cp .env.example .env`.

| Biến | Mô tả | Mặc định | Bắt buộc |
| --- | --- | --- | --- |
| `DISCORD_TOKEN` | Token của bot Discord | — | Có |
| `ALLOWED_GUILD_IDS` | ID máy chủ được phép, phân cách bằng dấu phẩy | — | Có |
| `BOT_ADMIN_IDS` | ID tài khoản được quản lý heartbeat, phân cách bằng dấu phẩy | Rỗng | Khi dùng heartbeat |
| `DISCORD_ACTION_ALLOWLIST` | Các mục `guild_id:channel_id:action`, phân cách bằng dấu phẩy | Rỗng | Khi bật pilot |
| `SQLITE_PATH` | Đường dẫn SQLite chính | `./data/alya.sqlite` | Không |
| `AI_BASE_URL` | Endpoint tương thích OpenAI của 9router | `http://127.0.0.1:20128/v1` | Không |
| `AI_API_KEY` | Key riêng của Alya tạo trong 9router | — | Khi bật chat và các tính năng AI |
| `AI_CHAT_MODEL` | Route chat và trích ký ức | `deepinfra/tencent/Hy4-flash` | Không |
| `BUDGET_MONTHLY_USD` | Hạn mức tháng cho chi phí định giá được | Rỗng, không giới hạn | Không |
| `AI_VISION_ENABLED` | Bật phân tích ảnh bằng `true` | `false` | Khi dùng vision hoặc tạo ảnh |
| `AI_VISION_MODEL` | Route đọc ảnh | `gemini/gemini-2.5-flash` | Không |
| `AI_WEB_SEARCH_MODEL` | Tên route tìm web hoặc combo 9router, ví dụ `brave`, `exa`, `search-combo` | Rỗng | Khi dùng tìm web |
| `AI_WEB_FETCH_MODEL` | Tên route đọc trang hoặc combo 9router, ví dụ `exa`, `fetch-combo` | Rỗng | Khi dùng đọc trang |
| `AI_WEB_SEARCH_ROUTE_KIND` | Đặt `combo` khi tên combo tìm web trùng tên provider trong bảng giá Alya | `auto` | Không |
| `AI_WEB_FETCH_ROUTE_KIND` | Đặt `combo` khi tên combo đọc trang trùng tên provider trong bảng giá Alya | `auto` | Không |
| `AI_WEB_SEARCH_PRICE_USD` | Giá dự trù mỗi request tìm web cho combo hoặc route ngoài bảng giá | `0.007` USD | Không |
| `AI_WEB_FETCH_PRICE_USD` | Giá dự trù mỗi request đọc trang cho combo hoặc route ngoài bảng giá | `0.001` USD | Không |
| `AI_IMAGE_MODEL` | Route tạo ảnh, ví dụ `gemini/gemini-2.5-flash-image` | Rỗng | Khi dùng tạo ảnh |
| `JEV_API_KEY` | Key TypeSafe để gọi Jev | Rỗng | Khi dùng Jev |
| `JEV_BASE_URL` | Endpoint TypeSafe, HTTPS hoặc HTTP loopback | `https://api.typesafe.ai/v1` | Không |

Kết nối DeepInfra trong 9router và cấp cho key của Alya hai route `deepinfra/tencent/Hy4-flash` và `deepinfra/BAAI/bge-m3` cho chat và embedding. Cấp thêm route Gemini hoặc route và combo web theo tính năng cần dùng. Alya gọi `jev-1.14.0` trực tiếp qua TypeSafe khi có key. [Cấu hình và kiểm tra 9router](docs/van-hanh.md#9router-và-kiểm-tra-provider)

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm start
```

Có thể dùng `pnpm.cmd` trên Windows nếu PowerShell chặn script `pnpm.ps1`. Khi để trống `AI_API_KEY`, bot vẫn đăng ký slash command và có thể quản lý kênh. Sau khi bot online, dùng `/alya channel add` rồi mention Alya trong kênh đó để thử chat.

## Thiết lập Discord

1. Tạo application và lấy token ở mục **Bot**. Bật **Message Content Intent**. Bot dùng Gateway intents `Guilds`, `GuildMessages` và `MessageContent`. [Discord Developer Portal](https://discord.com/developers/applications) · [Privileged Intents](https://support-dev.discord.com/hc/en-us/articles/6207308062871-What-are-Privileged-Intents)
2. Cài theo **Guild Install** với scope `bot` và `applications.commands`. Cấp **View Channel**, **Read Message History** và **Send Messages** cho bot trong kênh thử. Thêm **Send Messages in Threads** khi dùng thread và **Attach Files** khi cần gửi ảnh tạo hoặc bản xuất ký ức dài. Giữ **Administrator** tắt. [Hướng dẫn Discord](https://docs.discord.com/developers/quick-start/getting-started) · [Quyền Discord](https://docs.discord.com/developers/topics/permissions)
3. Bật Developer Mode để sao chép ID vào `ALLOWED_GUILD_IDS`. Alya tự rời máy chủ ngoài danh sách. Người có **Quản lý máy chủ** dùng `/alya channel add` cho từng kênh văn bản, kênh thông báo hoặc thread muốn bật.
4. Điền ID tài khoản quản lý lịch vào `BOT_ADMIN_IDS`. Quyền này thuộc cấu hình Alya. Các lệnh `/alya` kiểm tra quyền **Quản lý máy chủ** trên Discord.

## Vận hành

| Lệnh | Công dụng |
| --- | --- |
| `/alya channel add`, `/alya channel list`, `/alya channel remove` | Thêm, xem và gỡ kênh. Khi gỡ, chọn kênh hoặc nhập `id`. |
| `/alya usage` | Xem riêng ngân sách, chi phí đã tính và khoản đang giữ của bot dùng chung giữa các máy chủ. |
| `/alya trace` | Xem riêng tối đa 20 lời gọi công cụ gần đây trong kênh được phép mà người gọi có quyền xem. |
| `/memory view`, `/memory off`, `/memory on`, `/memory forget` | Xem ký ức, tắt lưu và tra cứu bộ nhớ, bật lại, hoặc xóa ký ức cùng bản lưu tin của mình trong máy chủ. Các phản hồi đều riêng tư. |

- **Skill.** Bot tự chép skill đi kèm trong `skills/` vào `data/skills` (đổi bằng `ALYA_SKILLS_DIR`) khi khởi động. Mỗi skill là thư mục `<nhóm>/<tên>/SKILL.md`; thêm, sửa hoặc xóa thư mục là có hiệu lực ở lượt chat sau. Cài từ hub bằng `pnpm run skills install …`, nguồn và digest được ghi vào `data/skills/.hub/lock.json`. [Lưu trữ và CLI](docs/van-hanh.md#skill)
- **Nâng cấp từ kho skill SQLite.** Lần khởi động đầu sau nâng cấp, Alya chuyển mọi skill trong `data/skills-store.sqlite` sang `data/skills` một lần, kiểm digest từng skill và giữ file SQLite làm bản sao lưu. Chạy `pnpm run skills check` để xác nhận. [Chuyển kho SQLite cũ](docs/van-hanh.md#chuyển-kho-sqlite-cũ)
- **Ghim thử.** Thêm các action `discord_pin_message` và `discord_unpin_message` vào `DISCORD_ACTION_ALLOWLIST` cho kênh thử và khởi động lại. Chọn **Ứng dụng → Alya · Ghim hoặc bỏ ghim** trên tin nhắn rồi xác nhận. Khi cần tắt gấp, dừng bot, bỏ các action ghi và hủy đề xuất còn chờ trước khi khởi động lại. [Quyền, kiểm tra và tắt khẩn cấp](docs/van-hanh.md#pilot-discord)
- **Lịch.** Mention Alya trong kênh đã bật, ví dụ “nhắc tớ họp lúc 09:00 ngày mai”, “tóm tắt kênh mỗi 30 phút” hoặc “báo cáo mỗi tối lúc 21:00” (cron `0 21 * * *` theo giờ Việt Nam). [Quản lý lịch và chạy bù](docs/van-hanh.md#heartbeat)
- **Dữ liệu.** Migration SQLite chạy tự động khi mở DB. Mặc định, DB chính là `data/alya.sqlite`, vector Mem0 ở `data/alya.sqlite.mem0` và skill ở thư mục `data/skills`. [Sao lưu và khôi phục](docs/van-hanh.md#dữ-liệu-và-sao-lưu)

## Phát triển

```sh
pnpm test
pnpm test --test-concurrency=1
```

`pnpm test` tự build. Dùng lệnh thứ hai để truyền `--test-concurrency=1` cho Node.js và chạy các tệp test tuần tự. Đặt các cờ ngay sau tên script khi gọi qua pnpm.

- **Tool.** Dùng [`defineTool`](src/tools/definition.ts) với schema Zod và metadata về quyền, loại lượt, hiệu ứng, giới hạn kết quả. Đưa tool vào danh sách truyền cho registry ở [lượt chat](src/discord/chat-response.ts) hoặc [báo cáo heartbeat](src/heartbeat/report.ts). Heartbeat chỉ nhận tool đọc.
- **Slash command.** Tạo `src/commands/entries/<tên>.command.ts` và export default một `SlashCommand` có `definition` và `execute`. Registry tự nạp file đã build và bot đăng ký lệnh theo guild.
- **Thêm gói skill.** Đặt thư mục `<nhóm>/<tên>/` có `SKILL.md` theo chuẩn Agent Skills vào `skills/` (đi kèm) hoặc `optional-skills/` (cài khi cần), rồi ghi nguồn, giấy phép và `content_hash` vào `.sources.json` của cây đó. Giữ nguyên byte upstream. [Chuẩn Agent Skills](https://agentskills.io/specification)
- **An toàn.** Mỗi tool thực hiện một hành động. Kiểm tra allowlist và quyền của cả người yêu cầu lẫn bot với mục tiêu Discord. Kiểm lại ngay trước khi thực thi. Với thao tác ghi có kết quả mơ hồ, đọc lại trạng thái trước khi cân nhắc yêu cầu mới.

## Bảo mật và giới hạn

- Giữ token, key, `.env`, SQLite và bản sao lưu ngoài Git. Nội dung cần xử lý có thể đi qua 9router, provider AI hoặc TypeSafe. Chỉ bật bot ở kênh đã thống nhất cho phép lưu và xử lý dữ liệu.
- Lịch sử FTS giữ tối đa 90 ngày kể từ thời điểm tin được gửi, cập nhật theo sự kiện sửa hoặc xóa, và bắt đầu thu thập khi tính năng chạy. Bộ lọc bỏ qua dấu hiệu nhạy cảm phổ biến. `/memory off` dừng lưu mới và loại dữ liệu khỏi bộ nhớ dùng trong chat. Dùng `/memory forget` để xóa dữ liệu Alya lưu.
- Lượt chat tối đa 12 lời gọi tool. `skill_view` và `skills_list` vẫn dùng chung giới hạn 64 KiB cho kết quả tool và thời hạn của lượt. Mặc định không giới hạn chi phí theo tháng. Dùng `BUDGET_MONTHLY_USD` để đặt trần cho chi phí định giá được và `/alya usage` để xem chi phí cùng số lượt chưa rõ giá. [Ngân sách và giới hạn runtime](docs/van-hanh.md#ngân-sách-và-giới-hạn-runtime)
