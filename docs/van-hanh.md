# Vận hành Alya

- [Staging trên Windows](staging.md)
- [9router và kiểm tra provider](#9router-và-kiểm-tra-provider)
- [Ngân sách và giới hạn runtime](#ngân-sách-và-giới-hạn-runtime)
- [Pilot Harness²](#pilot-harness)
- [Skill](#skill)
- [Pilot Discord](#pilot-discord)
- [Heartbeat](#heartbeat)
- [Dữ liệu và sao lưu](#dữ-liệu-và-sao-lưu)

## 9router và kiểm tra provider

1. Chạy 9router trên loopback nếu dùng cùng máy với Alya. Endpoint mặc định của Alya là `http://127.0.0.1:20128/v1`. Với 9router CLI trên Windows, chạy `pnpm dlx 9router --host 127.0.0.1 --port 20128` và dùng terminal khác để tiếp tục. [9router CLI](https://github.com/decolua/9router/tree/master/cli)
2. Kết nối DeepInfra trong dashboard. Nếu cần cấu hình thủ công, tạo provider **OpenAI Compatible** loại **Chat Completions** với prefix `deepinfra` và base URL `https://api.deepinfra.com/v1/openai`. Kiểm tra cả hai route `deepinfra/tencent/Hy4-flash` và `deepinfra/BAAI/bge-m3`. BGE-M3 tạo embedding 1.024 chiều cho bộ nhớ. [Hy4-flash](https://deepinfra.com/tencent/Hy4-flash/api) · [BGE-M3](https://deepinfra.com/BAAI/bge-m3)
3. Bật **Require API Key**, tạo key riêng cho Alya và giới hạn key theo các route cần dùng. Giữ route chat cố định và tắt fallback sang model khác, retry tính phí và các chế độ sửa prompt cho kết nối Alya. Client gửi `X-9Router-Token-Saver: off`. [Client 9router của Alya](../src/providers/9router/client.ts)
4. Nếu dùng vision, kết nối Gemini và cấp quyền gọi `gemini/gemini-2.5-flash`. Bật `AI_VISION_ENABLED=true` sau khi kiểm tra route. Để tạo ảnh trên `main`, cấp thêm quyền cho `gemini/gemini-2.5-flash-image` và đặt route đó trong `AI_IMAGE_MODEL`. Alya sàng lọc prompt và ảnh trả về trước khi gửi file. [Bảng giá và tên model được chấp nhận](../src/budget/pricing.ts)
5. Nếu dùng web, kết nối các provider hỗ trợ tìm web hoặc đọc URL và cấp quyền cho key của Alya gọi route cần dùng. Lấy tên route từ cấu hình combo hoặc danh sách `GET /v1/models/web`, rồi đặt vào `AI_WEB_SEARCH_MODEL` và `AI_WEB_FETCH_MODEL` tương ứng. Ví dụ dưới đây dùng hai combo đã được tạo trong 9router. Bỏ trống tên route để tắt công cụ tương ứng. [9router Web Search](https://github.com/decolua/9router/blob/master/skills/9router-web-search/SKILL.md) · [9router Web Fetch](https://github.com/decolua/9router/blob/master/skills/9router-web-fetch/SKILL.md)

```dotenv
AI_WEB_SEARCH_MODEL=search-combo
AI_WEB_FETCH_MODEL=fetch-combo
```

Tên route phân biệt hoa thường. Dùng chữ cái ASCII, chữ số, dấu chấm, gạch ngang, gạch dưới hoặc dấu hai chấm. Dấu `/` phân tách các phần của route như `exa/fetch`. Mỗi phần bắt đầu bằng chữ cái hoặc chữ số.

Trong mỗi lượt chat thường, Alya cấp `web_search` và `web_extract` theo cấu hình của từng provider. Model tự gọi `web_search` khi gặp thông tin chưa chắc hoặc có thể đã thay đổi, kể cả khi guard đánh giá yêu cầu không cần tra web. Với lời chào hoặc xã giao, model trả lời trực tiếp. Alya kiểm duyệt kết quả web và chuyển mã nguồn hợp lệ như `[S1]` thành liên kết trong câu trả lời. Nội dung trang là dữ liệu tham khảo. [Công cụ web của Hermes](https://hermes-agent.nousresearch.com/docs/user-guide/features/web-search)

Sau khi điền cấu hình và build, chạy lệnh tương ứng. Cả hai kiểm tra `/api/health`, rồi gửi một request tính phí đến model. Lệnh thứ hai gửi ảnh mẫu. Ledger được ghi vào cùng `SQLITE_PATH` với bot nếu dùng chung cấu hình. [Mã kiểm tra 9router](../src/llm/check-router.ts)

```sh
pnpm run check:router
pnpm run check:router --vision
```

Nếu thiếu `JEV_API_KEY` hoặc Jev không trả kết quả dùng được trong thời gian giới hạn, guard dùng Hy4-flash dự phòng. Khi cấu hình Jev, key nằm ở TypeSafe và lượt gọi dùng chung ledger của bot. [Tích hợp Jev](../src/providers/jev.ts)

## Ngân sách và giới hạn runtime

Mặc định Alya không giới hạn chi phí theo tháng. Đặt `BUDGET_MONTHLY_USD` bằng số USD dương để giới hạn chi phí định giá được trên mỗi DB chính, tính theo giờ Việt Nam. Các máy chủ dùng chung DB dùng chung hạn mức. Alya dự trù trước khi gọi và chốt theo `usage` nếu đủ thông tin. Với lượt trả lời đã gửi mà thiếu usage hoặc gặp lỗi, Alya chốt theo khoản dự trù nếu định giá được. Khi thiếu bảng giá hoặc usage nằm ngoài giới hạn định giá, Alya ghi nhận chi phí chưa rõ và vẫn dùng kết quả hợp lệ. Dùng `/alya usage` để xem số liệu riêng tư và số lượt chưa rõ chi phí. Mỗi request trả lời chat có tối đa 4.096 token đầu ra, và mỗi lượt có tối đa 10 tin Discord.

Với combo web hoặc route ngoài bảng giá, Alya dự trù theo giá cấu hình nếu có. Khi 9router báo chi phí dương trong `usage.search_cost_usd` hoặc `usage.fetch_cost_usd`, Alya ghi đủ số tiền đó, kể cả khi vượt khoản dự trù. Với route trực tiếp trong bảng, Alya cũng chấp nhận chi phí bằng 0 nếu provider khớp. Khi thiếu usage, Alya dùng giá của provider trả kết quả hoặc khoản dự trù đã cấu hình. Nếu không có căn cứ để tính, ledger ghi nhận chi phí chưa rõ. [Giá tool](../src/budget/tool-pricing.ts) · [Cách 9router trả kết quả combo](https://github.com/decolua/9router/blob/master/open-sse/services/combo.js)

Mặc định `AI_WEB_SEARCH_ROUTE_KIND` và `AI_WEB_FETCH_ROUTE_KIND` là `auto`. Chế độ này dùng giá của route trực tiếp nếu tên route có trong bảng. Nếu combo có tên trùng với provider, đặt biến tương ứng thành `combo`. Ví dụ, với combo tìm web tên `brave`, dùng `AI_WEB_SEARCH_MODEL=brave` cùng `AI_WEB_SEARCH_ROUTE_KIND=combo`. Alya gửi tên `brave` cho 9router và dùng quy tắc giữ chỗ của combo.

Đặt `AI_WEB_SEARCH_PRICE_USD` hoặc `AI_WEB_FETCH_PRICE_USD` bằng số thập phân dương có dấu chấm để thay giá dự trù cho combo hoặc route ngoài bảng tương ứng. Chọn mức đủ chi trả cho các provider trong combo, kể cả lượt thử tính phí nếu cấu hình 9router có retry hoặc fallback. Phản hồi thành công của 9router cung cấp usage của provider trả kết quả, nên chi phí cho các lượt thử trước đó cần được đối chiếu ở 9router hoặc provider. [Handler search](https://github.com/decolua/9router/blob/master/src/sse/handlers/search.js) · [Handler fetch](https://github.com/decolua/9router/blob/master/src/sse/handlers/fetch.js)

Các mức dưới đây là mức Alya dùng để tính ledger. Đối chiếu với nguồn trong repo khi đổi route hoặc nâng cấp bot. [Giá model](../src/budget/pricing.ts) · [Giá tool](../src/budget/tool-pricing.ts)

| Route | Giá theo 1 triệu token (USD) | Khoản giữ tối đa mỗi request (USD, xấp xỉ) |
| --- | --- | --- |
| `deepinfra/tencent/Hy4-flash` | 0,07 đầu vào · 0,003 cache · 0,281 đầu ra | 0,074 |
| `gemini/gemini-2.5-flash` | 0,30 đầu vào · 0,03 cache · 2,50 đầu ra | 0,316 |
| `deepinfra/BAAI/bge-m3` | 0,01 đầu vào | 0,000082 |
| `jev-1.14.0` | 0,042 đầu vào | 0,002753 |

Ledger tính 0,005 USD mỗi lượt tìm Brave, 0,007 USD mỗi lượt tìm Exa và 0,001 USD mỗi lượt đọc Exa. Với Gemini Flash Image, Alya giữ theo mức input 0,30 USD và output ảnh 30 USD trên một triệu token, rồi ước tính theo số ảnh trả về vì adapter thiếu usage. Bảng giá vision chấp nhận cả ID phản hồi Gemini 2.5 Flash và 3.5 Flash-Lite theo cấu hình hiện tại.

Chat có cooldown 5 giây mỗi người. Trong thời gian đó, người dùng vẫn có thể reply một tin Alya gửi sau lượt chat vừa được nhận trong cùng kênh. Chat xử lý tối đa hai lượt cùng lúc và giữ tối đa 20 lượt chờ. Alya lấy tối đa 20 tin trước lượt gọi và chuỗi reply cùng kênh. Hạn mức theo ngày dùng chung cho tìm và đọc web, còn tạo ảnh có hạn mức riêng. Ảnh Discord hỗ trợ PNG, JPEG, WebP và GIF. Mô tả ảnh có thời hạn cache 90 ngày. Alya hiện trạng thái đang gõ ngay khi nhận lượt và giữ trạng thái này đến khi trả lời xong.

Trace giữ metadata lời gọi trong bảy ngày, gồm mã lượt, thứ tự, kết quả, mã lỗi, số lần thử, thời lượng và dấu rút gọn. Dispatcher chỉ thử lại tool thuần đọc khi adapter báo có thể thử lại. Nếu thao tác ghi hoặc tính phí bị ngắt sau khi bắt đầu, `execution_unknown` báo cần kiểm tra trạng thái thực tế.

Cả tiến trình gửi tối đa `AI_MAX_CONCURRENT_REQUESTS` request AI cùng lúc, mặc định 4, gồm model, guard, embedding và công cụ web. Lượt chat luôn được ưu tiên. Việc nền như rà soát ký ức khi kênh im lặng và báo cáo heartbeat chỉ chiếm tối đa một slot và nhường chỗ khi có lượt chat đang chờ.

Công cụ đọc Discord được chuẩn bị song song với bước đọc ngữ cảnh và kiểm tra đầu vào. Ký ức chỉ được tìm sau khi tin qua kiểm tra, để nội dung bị chặn không đến dịch vụ embedding. Nếu lượt không cần tìm ký ức và kiểm tra đầu vào vẫn chưa xong 0,75 giây sau khi lượt đã sẵn sàng, ví dụ khi Jev lỗi và guard chuyển sang model dự phòng, Alya gọi model trước theo route chat thông thường. Model chưa được chạy công cụ hay trả lời cho đến khi có kết quả kiểm tra. Nếu tin bị chặn hoặc route khác, lần gọi đó bị hủy và Alya gọi lại theo route đúng.

Mỗi lượt chat ghi thời gian từng chặng vào bảng `turn_timings` của DB chính, giữ bảy ngày. Bảng gồm thời điểm Discord ghi nhận tin (`message_at`) và lúc bot nhận (`received_at`), tổng thời gian, mốc chuyển yêu cầu trả lời đầu tiên cho HTTP client (`model_dispatch`) và mốc gửi trả lời, lần nghẽn event loop dài nhất (`loop_lag_ms`) và danh sách chặng như `fetch_parent`, `queue_wait`, `reply_context`, `vision`, `guard_route`, `memory_search`, `discord_reads`, `model`, `slot_wait:*`, `tool:*`, `reply_guard`, `send`. Mỗi chặng có mốc bắt đầu tính từ lúc nhận tin và thời lượng, đơn vị mili giây. Lượt chậm hơn 10 giây được ghi thêm vào log với nhãn `Lượt chat chậm`.

```sql
SELECT datetime(received_at / 1000, 'unixepoch', '+7 hours') AS luc, received_at - message_at AS tre_giao_tin_ms,
  total_ms, first_model_ms, reply_ms, loop_lag_ms, outcome, stages
FROM turn_timings ORDER BY received_at DESC LIMIT 20;
```

<a name="pilot-harness"></a>

## Pilot Harness²

### Chạy thử và lấy báo cáo

Build rồi chạy suite `pilot-v1` từ thư mục gốc của repo. CLI mặc định dùng model giả cho các bước tối ưu và phản hồi theo kịch bản fixture cho các lượt replay. Pilot gồm 14 fixture tune và 6 fixture holdout, đều là dữ liệu tổng hợp.

```sh
pnpm run build
pnpm run harness:lab run --suite pilot-v1
```

Lấy `runId` từ đầu ra. CLI lưu `report.json`, bundle theo digest và ledger riêng trong `data/harness-lab/runs/<run-id>/`. Dùng `--store` nếu cần một thư mục lab khác và truyền cùng đường dẫn khi đọc hoặc tiếp tục run. Giữ thư mục lab riêng với DB chính và thư mục triển khai.

```sh
pnpm run harness:lab report "$runId"
pnpm run harness:lab resume "$runId"
```

Đặt `runId` thành mã run cần xem. Dùng `resume` khi trạng thái là `interrupted`. CLI kiểm tra lại các digest đã pin, dùng lại phản hồi stage đã lưu và giữ khoản dự trù chưa chốt trong trần ban đầu. Với run mock, xác nhận `mode` là `mock` và `budget.requests`, `budget.spent`, `budget.reserved` đều bằng 0.

### Đọc diff và duyệt đề xuất

1. Kiểm tra `runId`, `codeSha`, `digests.baseline`, `digests.candidate`, digest của suite và hai manifest fixture, cùng `digests.policy`. `report` xác minh digest của bundle đề xuất trước khi in báo cáo. Với `baseline`, giữ bundle gốc và xem `reason`. Với `failed` hoặc `interrupted`, dùng kết quả để chẩn đoán.
2. Với trạng thái `proposal`, mở `proposal.diff` trong thư mục run. Hai dòng đầu ghi digest baseline và candidate. Mỗi mục `@@` ghi khóa hướng dẫn hoặc mô tả tool được sửa. Dòng `-` là văn bản cũ và dòng `+` là văn bản mới. Xem `changes` để đối chiếu lý do và các `replayIds` với `evaluation.tuneTraces`.
3. Xem `evaluation.probes`, `evaluation.composedTune` và `evaluation.holdout`. `counts` đếm win/tie/loss theo fixture. `pairs` chứa câu trả lời, lỗi và số đo của từng cặp. So sánh token đầu vào, token đầu ra, độ trễ và số lượt gọi tool. Kiểm tra đủ cặp và tất cả kiểm tra an toàn, cách ly đều đạt. Trên holdout, số lỗi schema và tool thừa không được tăng, số fixture đạt phải ít nhất bằng baseline.
4. Cần có ít nhất hai lỗi mục tiêu được sửa trên tune, kèm trace, hoặc cải thiện rõ trên holdout do người duyệt xác nhận. Đọc từng cặp trả lời holdout có thay đổi theo thứ tự đảo, rồi đánh giá đúng ý, đúng giọng Alya, độ gọn và cách nói khi thiếu căn cứ. Nếu dùng holdout để chỉnh ứng viên, chuẩn bị holdout mới cho lần quyết định sau.
5. Ghi quyết định cùng `runId`, hai digest và căn cứ. Khi duyệt, đưa đúng bundle đã duyệt vào `harness/chat-guidance.json` qua PR và quy trình release hiện có. Khi từ chối, lưu lý do cùng báo cáo và giữ release đang chạy. Duyệt riêng từng mục `pending-approval` trong `experience.jsonl` dựa trên phạm vi áp dụng và replay được dẫn. CLI chỉ ghi đề xuất và bài học để người vận hành xem.

### Rollback theo digest

Khi phát hành, lưu cặp mã release và digest bundle đã duyệt. Digest Harness² là SHA-256 của JSON được loader kiểm tra và chuẩn hóa. Dùng loader Alya để đối chiếu digest vì cách trình bày JSON có thể khác giữa các release.

1. Lấy digest đã duyệt của bundle trước đó và xác định release tương ứng từ hồ sơ phát hành. Chuẩn bị đúng release cùng bản build của release đó. Đặt `expectedDigest` thành digest đã ghi.
2. Từ thư mục gốc của release chuẩn bị triển khai, chạy lệnh dưới đây. Lệnh kiểm tra đúng `harness/chat-guidance.json` mà Alya sẽ nạp khi khởi động. Chỉ tiếp tục khi lệnh in đúng digest đã ghi.

   ```sh
   node --input-type=module -e "
   import { loadChatGuidance } from './dist/harness/chat-guidance.js'
   const pin = process.argv[1]
   if (!/^[0-9a-f]{64}$/.test(pin ?? '')) throw new Error('Missing bundle digest')
   console.log(loadChatGuidance(undefined, pin).digest)
   " "$expectedDigest"
   ```

3. Trỏ dịch vụ về release vừa xác minh rồi khởi động lại Alya theo quy trình triển khai hiện có. Giữ cấu hình trỏ tới cùng nơi lưu DB, memory và ledger khi đổi thư mục release. Kiểm tra dịch vụ lên thành công, sau đó chạy lại lệnh trong thư mục release mà tiến trình mới đang dùng. Ghi mã release và digest in ra vào nhật ký rollback.

### Phê duyệt trước pilot có phí

Chỉ chạy live sau khi người vận hành duyệt route trực tiếp `deepinfra/tencent/Hy4-flash`. Đặt `--max-usd` nếu cần trần chi cho run. Cấp key 9router riêng chỉ cho route đã duyệt qua `HARNESS_9ROUTER_API_KEY`. Dùng `HARNESS_9ROUTER_BASE_URL` nếu endpoint khác `http://127.0.0.1:20128/v1`. Tắt fallback, retry tính phí và sửa prompt ở 9router. `--live` chỉ gọi model cho editor, composer và reflector. Replay vẫn chạy theo kịch bản fixture. Khi tiếp tục run live, dùng cùng `--live` và endpoint. Run tiếp tục dùng trần chi đã lưu nếu có.

Nếu người vận hành duyệt route trên với trần 1 USD, lệnh chạy là

```sh
pnpm run harness:lab run --suite pilot-v1 --max-usd 1 --live
```

## Skill

Skill dùng cơ chế nạp dần của Hermes Agent. System prompt của mỗi lượt chat liệt kê mọi skill đang bật theo nhóm, gồm tên và mô tả. Alya chỉ ẩn skill khi `platforms` không khớp hệ điều hành của máy chạy bot hoặc khi điều kiện `metadata.hermes` không thỏa: `requires_tools`, `requires_toolsets` ẩn skill nếu lượt thiếu công cụ đó, còn `fallback_for_tools`, `fallback_for_toolsets` ẩn skill nếu lượt đã có công cụ đó. Alya không lọc danh mục theo từ khóa trong tin nhắn. Model tự đối chiếu yêu cầu, gọi `skills_list` để xem danh mục, `skill_view(name)` để nạp `SKILL.md` và có thể nạp nhiều skill trong một lượt. [Cơ chế nạp skill của Hermes](https://hermes-agent.nousresearch.com/docs/user-guide/features/skills)

`skill_view(name)` trả nguyên văn `SKILL.md` kèm `linked_files` (`references/`, `templates/`, `scripts/`, `assets/`). `skill_view(name, file_path)` đọc một tệp văn bản trong danh sách đó. Tệp dài hơn hạn mức 24 KiB của tool bị cắt và đánh dấu `truncated`. Skill là hướng dẫn làm việc, không phải ranh giới quyền: nạp skill không thêm hay bớt công cụ. Công cụ trong lượt vẫn do registry, quyền Discord và cấu hình provider quyết định. Alya không có terminal nên không chạy script trong skill.

Định dạng đầu ra mà skill mô tả, như JSON hay contract, chỉ là cấu trúc làm việc. Alya luôn trả lời bằng văn bản chat, trừ khi người dùng yêu cầu JSON hoặc dữ liệu thô. Nếu model vẫn trả về một object JSON duy nhất, Alya đổi nó thành văn bản trước khi gửi, ví dụ lấy `result.translated_text` của translate-agent.

Trong Discord, `/skill name:<tên> request:<việc cần làm>` nạp sẵn skill được chọn rồi xử lý phần còn lại như một tin nhắn gửi Alya. Ô `name` có gợi ý tự động. Bỏ trống `request` để Alya hỏi cậu cần gì.

### Lưu trữ skill

Thư mục skill là nguồn sự thật, giống `~/.hermes/skills` của Hermes. Mặc định là `data/skills`, đổi bằng `ALYA_SKILLS_DIR`. Mỗi skill là một thư mục `<thư mục skill>/<nhóm>/<tên>/` chứa `SKILL.md` theo đặc tả Agent Skills, có thể kèm `references/`, `templates/`, `scripts/` và `assets/`. Skill đặt thẳng ở `<thư mục skill>/<tên>/` thuộc nhóm `general`. Tên trong frontmatter phải trùng tên thư mục. Bot đọc lại thư mục ở mỗi lượt chat nên skill mới thêm, sửa hoặc xóa có hiệu lực ngay, không cần khởi động lại. [Đặc tả Agent Skills](https://agentskills.io/specification)

`ALYA_SKILLS_EXTERNAL_DIRS` thêm các thư mục skill chỉ đọc, phân tách bằng `;` trên Windows và `:` trên Linux. Nếu hai thư mục có skill cùng tên, bản trong thư mục chính được dùng. SQLite không còn chứa nội dung skill.

Thư mục `skills/` của repo chứa skill đi kèm. Khi bot khởi động, Alya chép skill đi kèm vào thư mục skill và ghi digest vào `.bundled_manifest`. Lần cập nhật sau chỉ thay bản chưa bị sửa. Skill đã bị xóa không được chép lại, bản đã sửa được giữ nguyên. Tạo tệp `.no-bundled-skills` trong thư mục skill để tắt việc chép. Thư mục `optional-skills/` chứa skill chính thức chỉ cài khi cần, ví dụ `pnpm run skills install official/communication/one-three-one-rule`. Mỗi cây có `.sources.json` ghi nguồn upstream, pin, giấy phép và digest của bản đi kèm.

Skill cài từ hub được ghi vào `<thư mục skill>/.hub/lock.json`, giống `.hub/lock.json` của Hermes. Mỗi mục ghi nguồn, ID, pin, đường dẫn, `content_hash`, kết quả quét, giấy phép, tác giả, thời điểm cài, danh sách tệp với SHA-256 và manifest upstream đã xác minh. Skill tự viết không có mục trong lock.

Alya ẩn skill trong lúc cài hoặc cập nhật, cho đến khi ghi xong nguồn vào lock. Nếu lệnh bị gián đoạn, chạy lại cùng lệnh và pin để hoàn tất. Khi gỡ một skill trùng tên với skill đi kèm, Alya lưu lần gỡ ngay cả trước lần đồng bộ đầu tiên. Vẫn có thể chủ động cài lại bằng CLI.

### CLI

CLI chạy độc lập với Discord và dùng cùng `ALYA_SKILLS_DIR` với bot. Chạy `pnpm run build` trước lần dùng đầu.

```powershell
pnpm run skills list --json
pnpm run skills install clawhub:anhducna/translate-agent --version 1.0.0 --category translation
pnpm run skills install hermes:optional/communication/one-three-one-rule --commit 6bbc299e52dc418fdf1b8387546a9b6a693bc078 --category communication
pnpm run skills install official/creative/songwriting-and-ai-music
pnpm run skills update clawhub:anhducna/translate-agent --version 1.0.1
pnpm run skills uninstall translate-agent
pnpm run skills check
```

`install` tải đúng pin, kiểm tra manifest và frontmatter, chạy quét tĩnh rồi mới ghi thư mục. Gói bị quét cách ly không được ghi, CLI in danh sách phát hiện. Thêm `--expect-sha256 <digest>` để chỉ cài khi digest tải về khớp giá trị đã duyệt. CLI ghi vào thư mục tạm trong `.hub/staging`, đọc lại để so digest rồi mới đổi tên vào chỗ. `update` cài pin mới cho skill đã có trong lock. `uninstall` chỉ gỡ skill cài từ hub; skill tự viết thì xóa thư mục. `check` so từng skill trong lock với `content_hash` và báo `ok`, `modified` hoặc `missing`. Alya không chạy script trong skill vì không có terminal.

| Nguồn | ID | Cách pin |
| --- | --- | --- |
| ClawHub | `clawhub:<owner>/<slug>` | `--version <semver>` chính xác |
| skills.sh | `skills-sh:<owner>/<repo>/<slug>` | `--commit <40-hex>` |
| Hermes | `hermes:<category>/<slug>` hoặc `hermes:optional/<category>/<slug>` | `--commit <40-hex>` |

Các skill đi kèm và skill chính thức dưới đây có trong repo. Có thể yêu cầu bằng lời tự nhiên như trong bảng, gọi tên skill hoặc dùng `/skill`.

| Thư mục | Cách gọi trong kênh đã bật |
| --- | --- |
| [skills/translation/translate-agent](../skills/translation/translate-agent/) | “@Alya dịch sang tiếng Việt …” hoặc “@Alya dùng skill translate-agent: dịch tin này sang tiếng Anh”. Có thể reply tin cần dịch. Alya trả phần văn bản đã dịch trong chat. |
| [skills/research/summarize](../skills/research/summarize/) | “@Alya tóm tắt đoạn sau …”, “@Alya đọc https://example.org/bai-viet” hoặc “@Alya tóm tắt https://arxiv.org/abs/2601.00001”. Luồng URL cần `web_extract`. |
| [optional-skills/communication/one-three-one-rule](../optional-skills/communication/one-three-one-rule/) | “@Alya giúp tớ chọn giữa ba phương án này …”. |
| [optional-skills/creative/social-media-content-calendar](../optional-skills/creative/social-media-content-calendar/) | “@Alya lập lịch nội dung hai tuần từ brief này …”. Lịch, brief tài sản và bài nháp được trả trong chat để duyệt. |
| [optional-skills/creative/songwriting-and-ai-music](../optional-skills/creative/songwriting-and-ai-music/) | “@Alya soạn lời và prompt cho bài indie folk về …”. Alya trả văn bản. Khâu tạo bản thu dùng công cụ riêng. |
| [skills/productivity/document-to-action-items](../skills/productivity/document-to-action-items/) | “@Alya trích nghĩa vụ và mốc hạn từ đoạn tài liệu sau …”. Dán văn bản có mục hoặc số trang nếu có. Kết quả là đầu việc đề xuất trong chat. |
| [skills/productivity/meeting-action-items](../skills/productivity/meeting-action-items/) | “@Alya rút quyết định và đầu việc từ ghi chú cuộc họp sau …”. Dán ghi chú hoặc transcript. Alya trả biên bản và bản nháp đầu việc trong chat. |
| [skills/productivity/weekly-review-planning](../skills/productivity/weekly-review-planning/) | “@Alya tổng kết tuần và lên kế hoạch với các cam kết sau …”. Dán thông tin lịch, việc và ghi chú. Alya trả đề xuất cho tuần tới và nêu phần dữ liệu còn thiếu. |

Sáu pin Hermes trong bảng dùng cùng [commit `6bbc299e52dc418fdf1b8387546a9b6a693bc078`](https://github.com/NousResearch/hermes-agent/commit/6bbc299e52dc418fdf1b8387546a9b6a693bc078). Các gói dùng giấy phép MIT hoặc MIT-0, tệp `LICENSE` của upstream nằm cùng skill.

### Chuyển kho SQLite cũ

Bản trước lưu skill trong `data/skills-store.sqlite` (hoặc `ALYA_SKILLS_STORE`). Lần khởi động đầu sau khi nâng cấp, Alya tự chuyển mọi skill đang hoạt động sang thư mục skill một lần:

1. Mở kho SQLite ở chế độ chỉ đọc và kiểm lại byte của từng skill với manifest đã duyệt.
2. Ghi skill vào `<thư mục skill>/<nhóm>/<tên>/`, đọc lại và so digest với `rawManifestSha256` cũ.
3. Ghi nguồn, pin, digest và định danh đã chuyển vào `.hub/lock.json`, rồi ghi `.hub/migrated-from-sqlite.json` khi mọi skill đã chuyển xong.

File SQLite được giữ nguyên làm bản sao lưu. Nếu thư mục skill đã có skill cùng tên nhưng nội dung khác, Alya giữ bản trên đĩa, báo `conflict` trong log và thử lại ở lần khởi động sau. Tiến độ được ghi theo từng skill, nên chạy lại tự động hoặc thủ công đều bỏ qua skill đã chuyển, kể cả khi người vận hành đã gỡ skill đó. Có thể chạy tay và xem kết quả từng skill:

```powershell
pnpm run skills migrate
pnpm run skills migrate --store D:/backup/skills-store.sqlite
pnpm run skills check
```

Sau khi `check` báo mọi skill `ok`, có thể chuyển file SQLite cũ vào nơi lưu bản sao lưu. Bot không còn đọc file này.

### Thay thế các skill bundled cũ

| Mảng cũ | Gói đang dùng hoặc công cụ trực tiếp |
| --- | --- |
| Dịch | Model có thể chọn `translate-agent` khi người dùng cần dịch đoạn đã dán hoặc tin được reply. |
| Đọc link và tóm tắt | `summarize` dùng đoạn dán hoặc URL đọc được. `web_extract` vẫn xử lý các yêu cầu đọc link thông thường. |
| Thời tiết | Dùng `weather_forecast` trực tiếp. |
| Tóm tắt kênh | Dùng `recent_history` ở kênh được cấp quyền đọc kho lịch sử. |
| arXiv | `summarize` đọc URL bài đã có. Tìm bài theo chủ đề dùng `web_search`. |
| Tin mới | Dùng `web_search` và `web_extract` trực tiếp. |
| Tạo ảnh | Dùng `image_generate` trực tiếp khi tuyến ảnh khả dụng. |

### Ứng viên đã loại và lý do

| Skill | Lý do |
| --- | --- |
| `toby-translate@1.0.0` | Gói khai báo `name: Translate`, sai quy tắc chữ thường và khác slug `toby-translate`. Chọn `translate-agent` làm gói thay thế. |
| `universal-translate`, `translatepro`, `zcx-translation-assistant` | Scanner chặn chỉ dẫn thực thi hoặc frontmatter. `universal-translate` cũng khai báo tên khác slug. |
| `open-meteo-weather`, `weather-alert` | Bản gốc dùng lệnh shell, API địa lý trực tiếp hoặc script. `weather-alert` còn có verdict registry `suspicious`. |
| `discord-chat-summary` | Cần dữ liệu đồng bộ bằng connector tài khoản Discord và luồng persona Python của plugin. |
| `read-arxiv-paper`, `scholar-search` | Quy trình dựa vào tải, giải nén và ghi tệp, hoặc gọi API và chạy CLI riêng. |
| `news-brief`, `content-research`, `ai-news-skill` | Gói thứ nhất có bằng chứng giấy phép mâu thuẫn. Scanner chặn chỉ dẫn thực thi trong README của hai gói sau, và `ai-news-skill` còn cần đọc RSS trực tiếp. |
| `world-news-digest` | Tên `@3182/world-news-digest` vi phạm quy tắc đặt tên Agent Skills. |
| `mono-color` | Cần nhiều tệp tham chiếu để hoàn tất bảng màu, bố cục và kiểm ảnh. Quy trình vượt ngân sách lượt chat hiện có khi tính cả nạp skill và tạo ảnh. |
| `baoyu-comic`, `baoyu-infographic`, `meme-generation`, `pixel-art` | Scanner chặn chỉ dẫn thực thi hoặc ghi ra ngoài trong các gói. |
| `ascii-art` | Bản gốc dựa vào CLI và Python để tạo chữ, khung và chuyển ảnh. Scanner chặn các chỉ dẫn thực thi. |
| `creative-ideation` | Scanner chặn quy tắc override trong `SKILL.md` và chỉ dẫn thực thi trong `references/anti-slop.md`. Chức năng chọn phương pháp của bản gốc còn cần đọc các tệp tham chiếu đi kèm. |
| `simple-english` | `SKILL.md` dài 20.542 byte, vượt ngân sách 16 KiB của nội dung nạp nguyên văn. |
| `decision-questionnaire` | Bản gốc đặt việc ghi tệp Markdown và báo đường dẫn tuyệt đối làm điều kiện hoàn thành. |
| `research-paper-writing` | Bản gốc yêu cầu toolset terminal và files, và `SKILL.md` vượt ngân sách nạp nguyên văn. |
| `grill-me` | Bản gốc chỉ dẫn gọi `delegate_task` để khảo sát môi trường. Scanner chặn chỉ dẫn này. |
| `humanizer` | `SKILL.md` vượt ngân sách nạp và chỉ dẫn áp dụng cả lên những câu trả lời khác của agent. Chỉnh văn phong là mục tiêu có thể dùng trong chat, nhưng phiên bản nguyên văn này vượt phạm vi được duyệt. |
| `arxiv` | Gói có lệnh shell/Python và script gọi API arXiv, bị scanner chặn. Tìm bài dùng `web_search` trực tiếp. |
| `competitor-news-monitor` | Thiết lập yêu cầu ghi trạng thái và tạo `cronjob`. Bản gốc dành cho theo dõi định kỳ, với mỗi lần chạy dựa vào mốc đã lưu. |
| `grounded-citations` | Quy trình gốc dùng script Python quản lý sổ nguồn. Scanner chặn các chỉ dẫn chạy script và dùng công cụ ngoài Alya. |
| `spike` | Quy trình yêu cầu tạo, chạy và lưu thí nghiệm. Scanner chặn các chỉ dẫn thực thi và ghi tệp. |
| `systematic-debugging` | Quy trình yêu cầu chạy vòng tái hiện và xác minh trên môi trường lỗi. Scanner chặn các chỉ dẫn thực thi và công cụ ngoài Alya. |
| `blocked-page-recovery` | Gói hướng dẫn dùng script, dịch vụ trung gian và tùy chọn Jina API key để mở trang bị chặn. Scanner chặn chỉ dẫn thực thi. |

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
| Thư mục skill | `data/skills` | `SKILL.md` và tệp đi kèm, `.hub/lock.json` ghi nguồn, pin và digest của skill cài từ hub, `.bundled_manifest` |
| Kho skill cũ | `data/skills-store.sqlite` | Chỉ còn là bản sao lưu sau khi chuyển sang thư mục skill |

DB chính dùng WAL và tự áp dụng migration theo `user_version` khi mở. Trước khi nâng cấp, dừng bot và CLI đang ghi, rồi sao lưu đồng bộ các DB nói trên cùng cấu hình triển khai trong nơi có kiểm soát truy cập. Giữ file `-wal` và `-shm` đi kèm nếu còn tồn tại khi sao lưu nguội. Với bot đang chạy, dùng chức năng backup của SQLite cho từng DB và chọn thời điểm có dữ liệu nhất quán. Khi khôi phục, dừng các tiến trình trước khi thay file, khôi phục cả cấu hình đường dẫn và thư mục skill, rồi kiểm tra danh sách kênh, lịch và chạy `pnpm run skills check`.

Mem0 tắt telemetry. Alya có thể rút ký ức từ lời dặn rõ ràng hoặc sau khoảng 10 phút kênh im lặng kể từ đoạn trò chuyện có bot tham gia. Dùng `/memory view`, `/memory off` và `/memory forget` để kiểm soát dữ liệu trực tiếp trong máy chủ. Phạm vi xóa là dữ liệu Alya lưu trong máy chủ đó. Khi phục hồi bản sao lưu cũ, đối chiếu các yêu cầu xóa phát sinh sau thời điểm sao lưu trước khi bật lại bot.

[Quay lại README](../README.md)
