---
name: doc-link
requires_tool: web_extract
description: Đọc, tóm tắt hoặc trả lời câu hỏi về một URL người dùng gửi trong tin hiện tại.
---

1. Gọi `web_extract` với URL người dùng vừa gửi. Nếu họ gửi nhiều URL, chỉ chọn những trang cần cho câu hỏi.
2. Trả lời từ nội dung đã đọc và đặt mã nguồn như `[S1]` sau ý được trích. Với câu hỏi tóm tắt, nêu chủ đề và những ý chính của trang.
3. Nếu trang không trả nội dung cần thiết, nói rõ phần còn thiếu. Nếu cần chọn giữa các URL mà lời nhắn chưa xác định được, hỏi một câu ngắn.
