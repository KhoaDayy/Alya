---
name: thoi-tiet
description: Tra thời tiết hiện tại và dự báo theo địa điểm, thời gian. Dùng khi người dùng hỏi về nhiệt độ, mưa, gió hoặc dự báo thời tiết.
license: MIT-0
metadata:
  requires_tool: weather_forecast
  source: https://clawhub.ai/steipete/skills/weather
  source_version: '1.0.0'
---

## Cách dùng trong Alya

Áp dụng các bước này trước phần hướng dẫn trình bày bên dưới. Dùng `weather_forecast` với tham số `location`.

1. Xác định địa điểm và mốc thời gian từ tin hiện tại. Hỏi lại nếu thiếu địa điểm hoặc địa điểm còn mơ hồ. Chỉ gửi địa danh công khai cho công cụ, như tên thành phố hoặc khu vực, kèm tỉnh hay quốc gia khi cần phân biệt.
2. Gọi `weather_forecast` với địa danh. Công cụ lấy số liệu từ wttr.in và chuyển sang Open-Meteo khi nguồn đầu không trả được dữ liệu.
3. Đối chiếu địa điểm trả về. Dùng `current` cho hiện tại và chọn ngày trong `days` theo giờ địa phương của địa điểm. `maxRainProbabilityPct` là xác suất mưa cao nhất trong ngày. `maxPrecipitationProbabilityPct` là xác suất giáng thủy cao nhất trong ngày. Dùng °C và km/h, trừ khi người dùng yêu cầu đơn vị khác.
4. Trả lời ngay điều được hỏi và gắn mã nguồn cạnh số liệu. Khi thiếu ngày, khung giờ hoặc địa điểm cần thiết trong dữ liệu, nói rõ phần chưa xác minh được.

## Hướng dẫn trình bày

- Khi người dùng hỏi thời tiết hiện tại, câu trả lời ngắn có thể gồm địa điểm, tình trạng trời và nhiệt độ. Chỉ thêm độ ẩm hoặc gió nếu dữ liệu có và chi tiết đó giúp trả lời.
- Với dự báo, ghi ngày hoặc khung giờ mà số liệu áp dụng. Khi hỏi về mưa ngày mai, ưu tiên khả năng mưa của ngày mai và diễn giải đúng phạm vi của số liệu.
