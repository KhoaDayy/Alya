---
name: thoi-tiet
description: Tra thời tiết hiện tại và dự báo theo địa điểm, thời gian. Dùng khi người dùng hỏi về nhiệt độ, mưa, gió hoặc dự báo thời tiết.
license: MIT-0
metadata:
  requires_tool: weather_forecast
  source: https://clawhub.ai/steipete/skills/weather
  source_version: '1.0.0'
---

1. Lấy địa điểm và mốc thời gian từ tin hiện tại. Hỏi lại nếu thiếu địa điểm hoặc còn mơ hồ. Chỉ gửi địa danh công khai cho công cụ.
2. Gọi `weather_forecast` với địa danh. Công cụ lấy số liệu từ wttr.in và chuyển sang Open-Meteo khi nguồn đầu không trả được dữ liệu.
3. Đối chiếu địa điểm trả về. Dùng `current` cho hiện tại và chọn ngày trong `days` theo giờ địa phương của địa điểm. `maxRainProbabilityPct` là xác suất mưa cao nhất trong ngày. `maxPrecipitationProbabilityPct` là xác suất giáng thủy cao nhất trong ngày. Dùng °C và km/h, trừ khi người dùng yêu cầu đơn vị khác.
4. Trả lời ngay điều được hỏi. Gắn mã nguồn cạnh số liệu. Khi dữ liệu thiếu ngày, khung giờ hoặc địa điểm cần thiết, nói rõ phần chưa xác minh được.
