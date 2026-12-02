---
name: tao-anh
description: Viết prompt và tạo một ảnh theo mô tả. Dùng khi người dùng yêu cầu vẽ, tạo ảnh hoặc tạo lại một ảnh theo phong cách khác.
license: MIT-0
metadata:
  requires_tool: image_generate
  source: https://clawhub.ai/bustes01/skills/text-to-image-free
  source_version: '1.3.0'
---

1. Lấy mô tả từ tin hiện tại. Dùng chi tiết từ tin trước khi người dùng nhắc đến, như khi họ yêu cầu tạo lại theo một phong cách khác. Hỏi ngắn nếu còn thiếu chủ thể hoặc ý tưởng chính.
2. Đưa chủ thể, hành động, bối cảnh, bố cục và phong cách đã yêu cầu vào prompt. Giữ nguyên chữ người dùng muốn xuất hiện trong ảnh. Nếu có yêu cầu khung ngang hoặc dọc, mô tả bố cục trong prompt.
3. Gọi `image_generate` một lần khi đủ mô tả. Khi công cụ báo thành công, trả một câu ngắn nếu cần. Alya gửi ảnh đính kèm. Nếu công cụ báo lỗi, nói chưa tạo được ảnh trong lượt này.
