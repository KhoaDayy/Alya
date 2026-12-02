---
name: tra-arxiv
description: Tìm, đọc và tóm tắt bài nghiên cứu trên arXiv. Dùng khi người dùng muốn đọc một liên kết arXiv hoặc tìm bài theo mã, tiêu đề hay chủ đề.
license: MIT-0
metadata:
  requires_any: '[web_extract, web_search]'
  source: https://clawhub.ai/ractorrr/skills/arxiv
  source_version: '1.0.4'
---

## Cách dùng trong Alya

Áp dụng các bước này trước phần hướng dẫn nghiên cứu bên dưới. Dùng các công cụ web được cấp trong lượt hiện tại.

1. Nếu tin hiện tại có URL arXiv và có `web_extract`, gửi đúng URL người dùng cung cấp trong `urls`.
2. Để tìm theo mã bài, tiêu đề hoặc chủ đề, dùng `web_search` với `site:arxiv.org/abs` trong `query`. Thêm mốc năm hoặc lĩnh vực nếu người dùng yêu cầu. Nếu chỉ có `web_search` và người dùng đưa URL, tìm theo URL hoặc mã bài trong URL. Ưu tiên trang arXiv của bài và dùng `web_extract` để đọc URL phù hợp trong kết quả tìm kiếm khi công cụ này có sẵn.
3. Nếu chỉ có `web_extract` và tin hiện tại thiếu URL arXiv, hỏi người dùng gửi liên kết arXiv.
4. Khi liên quan, xác nhận mã bài, tác giả, ngày và phiên bản. Nêu câu hỏi nghiên cứu, phương pháp và kết quả chính theo phần đã đọc. Ghi rõ khi tóm tắt từ abstract hoặc trích đoạn. Chỉ xác nhận bài đã phản biện khi nguồn cho biết nơi xuất bản. Gắn mã nguồn ngay cạnh từng bài.
5. Khi gợi ý nhiều bài, chọn vài bài sát câu hỏi và giải thích ngắn điểm khác nhau. Chỉ nêu số trích dẫn khi có nguồn xác nhận.

## Hướng dẫn nghiên cứu

- Với bài cụ thể, mã arXiv hoặc tiêu đề đầy đủ giúp phân biệt công trình có tiêu đề gần giống nhau. Nếu nhiều phiên bản liên quan đến câu hỏi, ghi phiên bản đã đọc và phân biệt ngày đăng lần đầu với ngày cập nhật.
- Với truy vấn tổng quan, bắt đầu từ chủ đề và mốc thời gian, chẳng hạn `site:arxiv.org/abs speculative decoding 2025`. Khi trình bày các bài tìm được, nêu một đóng góp hoặc kết quả của mỗi bài và giải thích vì sao nó liên quan. Nêu giới hạn của nghiên cứu nếu phần đã đọc có đề cập.
