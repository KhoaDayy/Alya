---
name: tao-anh
description: Viết prompt và tạo một ảnh theo mô tả. Dùng khi người dùng yêu cầu vẽ, tạo ảnh hoặc tạo lại một ảnh theo phong cách khác.
license: MIT-0
metadata:
  requires_tool: image_generate
  source: https://clawhub.ai/bustes01/skills/text-to-image-free
  source_version: '1.3.0'
---

## Cách dùng trong Alya

Áp dụng các bước này trước phần hướng dẫn viết prompt bên dưới. Dùng `image_generate` với duy nhất tham số `prompt` dài từ 3 đến 1.200 ký tự.

1. Lấy mô tả từ tin hiện tại. Dùng chi tiết từ các tin trước mà người dùng nhắc đến, chẳng hạn khi họ muốn tạo lại theo một phong cách khác. Hỏi ngắn nếu còn thiếu chủ thể hoặc ý tưởng chính.
2. Đưa chủ thể, hành động, bối cảnh, bố cục và phong cách đã yêu cầu vào `prompt`. Giữ nguyên chữ người dùng muốn xuất hiện trong ảnh. Diễn đạt yêu cầu khung ngang hoặc dọc bằng mô tả bố cục trong `prompt`.
3. Gọi `image_generate` một lần khi đủ mô tả. Khi công cụ báo thành công, Alya gửi ảnh đính kèm và có thể kèm một câu ngắn. Nếu công cụ báo lỗi, nói chưa tạo được ảnh trong lượt này.

## Hướng dẫn viết prompt

- Mở đầu bằng chủ thể và hành động, sau đó thêm bối cảnh và phong cách. Dùng chi tiết cụ thể về ánh sáng, góc nhìn hoặc màu sắc khi chúng giúp truyền đạt ý tưởng.
- Ví dụ prompt có phong cách rõ ràng là “Mèo cam đội mũ phi hành gia, nhìn ra từ cửa sổ tàu vũ trụ, minh họa hoạt hình, cận cảnh”. Với khung ngang, có thể mô tả cách sắp chủ thể như “Toàn cảnh phố đêm, xe bay chạy ngang qua các biển hiệu neon”.
