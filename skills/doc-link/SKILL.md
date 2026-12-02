---
name: doc-link
description: Trích nội dung trang web để tóm tắt hoặc trả lời câu hỏi về trang. Dùng khi người dùng gửi URL trong tin hiện tại và yêu cầu đọc, tóm tắt hoặc giải thích nội dung.
metadata:
  requires_tool: web_extract
---

1. Gọi `web_extract` với URL người dùng vừa gửi. Nếu họ gửi nhiều URL, chỉ chọn những trang cần cho câu hỏi.
2. Trả lời từ nội dung đã đọc và đặt mã nguồn như `[S1]` sau ý được trích. Với câu hỏi tóm tắt, nêu chủ đề và những ý chính của trang.
3. Nếu trang không trả nội dung cần thiết, nói rõ phần còn thiếu. Nếu cần chọn giữa các URL mà lời nhắn chưa xác định được, hỏi một câu ngắn.
