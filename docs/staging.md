# Chạy Alya staging trên Windows

Staging dùng để thử tính năng sau khi PR được merge vào `main`. Thư mục riêng trên máy này là `C:\Users\Hasukatsu\Alya-staging`. Chạy các lệnh bên dưới bằng tài khoản Windows của cậu. Mọi thao tác với bot, Git, cơ sở dữ liệu và tác vụ định kỳ đều thực hiện trên staging.

## Thiết lập lần đầu

1. Trong [Discord Developer Portal](https://discord.com/developers/applications), tạo ứng dụng mới, ví dụ **Alya Staging**. Sao chép **Application ID** ở **General Information**. Trong **Bot**, bật **Message Content Intent** và lấy token của bot này. Để trống **Interactions Endpoint URL** và tắt **Event Webhooks**.
2. Tạo server thử riêng. Trong **Installation**, bật **Guild Install** với scope `bot` và `applications.commands`. Mời bot vào server thử với quyền **View Channels**, **Send Messages** và **Read Message History**. Bật **Developer Mode** trong Discord rồi dùng **Copy Server ID**. Chỉ cấp thêm quyền cần cho tính năng đang thử.
3. Kiểm tra `git`, `node` (Node.js 22, từ 22.13) và `pnpm` (phiên bản trong `package.json`) có trong `PATH`. Clone repo và tạo `.env` staging.

   ```powershell
   Set-Location $env:USERPROFILE
   git clone --branch main https://github.com/KhoaDayy/Alya.git Alya-staging
   Set-Location .\Alya-staging
   .\scripts\staging.ps1 Init
   ```

   Nếu đã có tệp chứa cấu hình nhà cung cấp dành cho staging, có thể thay lệnh `Init` trên bằng lệnh sau. Script chỉ nhập `AI_API_KEY`, `JEV_API_KEY`, `AI_CHAT_MODEL`, `AI_IMAGE_MODEL`, `AI_VISION_ENABLED`, `AI_VISION_MODEL`, `AI_WEB_FETCH_MODEL`, `AI_WEB_SEARCH_MODEL` và `JEV_BASE_URL`. Các giá trị không xuất hiện trong đầu ra. `.env` có sẵn được giữ nguyên.

   ```powershell
   .\scripts\staging.ps1 Init -ProviderEnv 'C:\duong-dan\provider-keys.env'
   ```

4. Mở `Alya-staging\.env` bằng trình soạn thảo. Giữ `ALYA_ENV=staging` và tự điền `DISCORD_TOKEN`, `DISCORD_APPLICATION_ID`, `ALLOWED_GUILD_IDS` của ứng dụng và server thử. Nhập đúng một server. Để trống key AI nếu chỉ thử slash command. Khi cần thử chat, điền `AI_BASE_URL` và `AI_API_KEY` của một 9router staging có cấu hình và dữ liệu riêng. Chỉ bật Jev với key và tài khoản thử riêng.
5. Đăng ký hai tác vụ rồi khởi động bot. Nếu PowerShell chặn script trong clone cục bộ, gọi qua `powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\scripts\staging.ps1 Install`. Cách gọi này áp dụng `RemoteSigned` cho riêng tiến trình PowerShell đó. Tác vụ cập nhật dùng cùng chế độ.

   ```powershell
   .\scripts\staging.ps1 Install
   .\scripts\staging.ps1 Start
   .\scripts\staging.ps1 Status
   ```

`Alya-Staging-Supervisor` chạy khi tài khoản Windows đăng nhập. Nếu bot thoát bất ngờ, supervisor thử chạy lại sau khoảng 10 giây. `Alya-Staging-Update` kiểm tra `origin/main` mỗi 5 phút khi tài khoản đang đăng nhập. `Install` chỉ đăng ký tác vụ. Sau khi điền `.env`, dùng `Start` để chạy ngay.

## Vận hành từ thư mục staging

| Việc cần làm | Lệnh PowerShell |
| --- | --- |
| Bật bot | `.\scripts\staging.ps1 Start` |
| Tắt bot đến khi gọi `Start` | `.\scripts\staging.ps1 Stop` |
| Xem SHA và PID đang chạy, SHA đã chọn và SHA trước đó | `.\scripts\staging.ps1 Status` |
| Cập nhật ngay, kể cả khi đang ghim phiên bản | `.\scripts\staging.ps1 Update` |
| Xem log bot hôm nay | `.\scripts\staging.ps1 Logs` |
| Theo dõi log cập nhật hôm nay | `.\scripts\staging.ps1 Logs -Log update -Follow` |
| Ghim bản đang chạy và bỏ ghim | `.\scripts\staging.ps1 Pause` và `.\scripts\staging.ps1 Resume` |
| Quay về bản trước, đồng thời ghim | `.\scripts\staging.ps1 Rollback` |
| Chọn một commit cụ thể từng có trên `origin/main`, đồng thời ghim | `.\scripts\staging.ps1 Rollback -Sha abc1234` (thay bằng SHA thật, từ 7 đến 40 ký tự) |
| Tắt bot và gỡ hai tác vụ | `.\scripts\staging.ps1 Uninstall` |

- `RunningSha` chỉ có sau tín hiệu Discord ready. `SelectedSha` là bản supervisor sẽ chạy. Presence hiển thị `staging · <SHA ngắn>`. `/alya version` trả riêng SHA đầy đủ và thời điểm build theo UTC.
- Updater chỉ fast-forward checkout `main`. Mỗi commit được giải nén và chạy `pnpm install --frozen-lockfile` rồi `pnpm run build` trong thư mục riêng dưới `.alya-staging\releases`. Khi có lỗi cài hoặc build, `SelectedSha` và bản đang chạy được giữ lại, còn checkout có thể đã tiến lên. Xem `logs\update-YYYY-MM-DD.log`. Lượt cập nhật tiếp theo sẽ thử build lại.
- Nếu bản mới thoát trước khi Discord báo ready hoặc chưa ready sau 90 giây, supervisor ghi SHA lỗi vào log bot và khởi động lại bản đã ready gần nhất nếu có. `Status` hiển thị bản khôi phục trong `SelectedSha` và bản lỗi trong `FailedSha`. Lịch cập nhật bỏ qua SHA lỗi cho tới khi `main` có SHA mới. Dùng `Update` để thử lại ngay, ví dụ sau khi sửa token staging.
- Rollback dùng bản build đã lưu hoặc build SHA đã chọn nếu commit đó hỗ trợ staging. Rollback chỉ đổi mã và dependency. Nếu một thay đổi có migration SQLite không tương thích ngược, bản cũ có thể cần bản sao dữ liệu staging từ trước khi cập nhật. `Resume` sẽ cho phép cập nhật lên `origin/main` vào lượt định kỳ tiếp theo.
- `Stop` cũng áp dụng sau lần đăng nhập tiếp theo. Updater vẫn có thể chuẩn bị bản mới lúc bot đang tắt. Sau khi đổi `.env`, dùng `Stop` rồi `Start` để nạp lại. `Uninstall` giữ `.env`, dữ liệu, log và các bản build để dùng lại.
- Log bot và log cập nhật tách riêng theo ngày địa phương trong `logs\`. Dùng `-Follow` với `-Log bot` hoặc `-Log update`. Sau nửa đêm, chạy lại lệnh để theo dõi tệp ngày mới. Nếu cập nhật báo nhánh `main` chưa sạch hoặc không thể fast-forward, kiểm tra `git status` và log trước khi thử lại.

## Kiểm toán cách ly

| Bề mặt | Staging dùng gì |
| --- | --- |
| SQLite và chi phí | `data\alya.sqlite` cùng WAL/SHM riêng. Đây là kho danh sách kênh, lịch sử, cache ảnh, nhật ký công cụ, hành động Discord, heartbeat và sổ chi phí. Supervisor đặt cố định `SQLITE_PATH` và thư mục làm việc trong clone staging. |
| Bộ nhớ | mem0 OSS dùng vector store cục bộ ở `data\alya.sqlite.mem0`, tắt telemetry và history riêng. Khóa bộ nhớ có guild ID và user/channel ID. Không cấu hình mem0 Cloud, vector DB từ xa hay cloud DB cho runtime này. Văn bản embedding vẫn được gửi qua 9router khi bật AI. |
| Kỹ năng và Hub | Kho cũ `data\skills-store.sqlite` chỉ được đọc để chuyển dữ liệu cục bộ. Kỹ năng và trạng thái Hub nằm trong `data\skills`, bao gồm `.hub` và khóa SQLite. Supervisor và launcher CLI ghim các đường dẫn này trong clone staging. ClawHub và GitHub là nguồn tải công khai của lệnh quản trị kỹ năng. |
| Discord, heartbeat và nhắc việc | Token và Application ID riêng, một guild thử, danh sách kênh lấy từ SQLite staging. Bot kiểm tra ID ứng dụng trước khi đăng nhập và bỏ qua guild ngoài danh sách. Heartbeat dùng cấu hình quản trị riêng. Runtime nhận tương tác qua gateway, không cần webhook; tin nhắn webhook bị bỏ qua trong luồng chat/bộ nhớ. |
| 9router, Jev, web và ảnh | Chat, embeddings, tìm web, đọc URL và tạo ảnh dùng các route 9router đã cấu hình. Jev có thể phân loại bằng API riêng. Mặc định các tích hợp này tắt vì thiếu key. Dùng 9router riêng và tài khoản/project thử cho nhà cung cấp nếu cần cách ly lịch sử, quota và hóa đơn phía dịch vụ. Hạn mức SQLite của Alya chỉ theo dõi lượt sử dụng của Alya staging. |
| Log, bản build và dữ liệu thử | Log hằng ngày nằm trong `logs\`; bản build, pnpm store và tệp tạm của bot nằm trong `.alya-staging\`. Harness chạy thủ công mặc định ghi vào `data\harness-lab` tính từ thư mục làm việc. Supervisor chỉ chuyển tiếp các khóa cấu hình nó nhận từ `.env` staging và từ chối liên kết dẫn ra ngoài đường dẫn dữ liệu. |

### Chạy CLI trên staging

Dùng launcher sau để chạy CLI bằng bản build staging đã chọn. Launcher lấy cài đặt từ `.env` staging, ghim SQLite, kho kỹ năng, dữ liệu harness và tệp tạm vào clone này. Launcher bỏ qua biến đường dẫn kế thừa từ cửa sổ PowerShell và từ chối `--store` hoặc liên kết trong cây dữ liệu.

```powershell
.\scripts\staging.ps1 Cli -Tool skills -CliArgs @('list')
.\scripts\staging.ps1 Cli -Tool skills -CliArgs @('uninstall', 'official:ten-skill')
.\scripts\staging.ps1 Cli -Tool harness:lab -CliArgs @('run', '--suite', 'pilot-v1')
.\scripts\staging.ps1 Cli -Tool check:router
```

## Kiểm thử thủ công trên staging

1. Chạy `Start`, rồi `Status`. Trong kênh thử `#alya-staging`, nhập `/alya version`. Kỳ vọng `RunningSha`, SHA trong log startup và SHA trong phản hồi giống nhau. Presence bắt đầu bằng `staging ·` và có 7 ký tự đầu của SHA. Nếu SHA trống, đọc `Logs`. Nếu lệnh vắng mặt, kiểm tra guild ID, scope `applications.commands` và log đăng ký lệnh.
2. Nhập `/alya channel list` bằng tài khoản có quyền **Manage Server** ngay sau khi thiết lập mới. Kỳ vọng danh sách rỗng. Nếu đã bật AI, dùng `/alya channel add channel:#alya-staging`, rồi gửi `@Alya Staging Hãy trả lời đúng một dòng: Kiem thu staging`. Kỳ vọng bot phản hồi trong kênh thử. Nếu không thấy phản hồi, xem log về quyền kênh, token, route AI và ngân sách staging.
3. Ghim bằng `Pause`. Sau khi có commit mới trên `main`, đợi qua một lượt 5 phút và đối chiếu SHA cũ. Bỏ ghim bằng `Resume`; đợi lượt kế tiếp hoặc chạy `Update`. Kỳ vọng SHA mới xuất hiện trong `Status` và `/alya version`. Dùng `Rollback` để kiểm tra SHA cũ trở lại và `AutoUpdatePaused` là `True`. Nếu build lỗi, log cập nhật phải ghi bước lỗi còn bot tiếp tục phục vụ SHA trước.
4. Lấy PID từ **`RunningPid` của staging**. Trong Task Manager, kết thúc đúng tiến trình theo PID đó để mô phỏng crash. Kỳ vọng PID mới xuất hiện sau khoảng 10 giây cộng thời gian nối Discord, còn SHA giữ nguyên. Dùng `Stop` và kiểm tra bot vẫn offline sau thời gian đó. Dùng `Start` để bật lại.

CI xanh xác nhận các bài kiểm thử tự động. Nghiệm thu tính năng cần kết quả thực tế từ server thử.
