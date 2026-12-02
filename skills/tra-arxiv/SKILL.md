---
name: tra-arxiv
description: Tìm, đọc và tóm tắt bài nghiên cứu trên arXiv. Dùng khi người dùng muốn đọc một liên kết arXiv hoặc tìm bài theo mã, tiêu đề hay chủ đề.
license: MIT-0
metadata:
  requires_any: '[web_extract, web_search]'
  source: https://clawhub.ai/ractorrr/skills/arxiv
  source_version: '1.0.4'
---

1. Nếu tin hiện tại có URL arXiv và lượt này có `web_extract`, dùng công cụ đó để đọc đúng URL người dùng gửi.
2. Khi cần tìm theo mã bài, tiêu đề hoặc chủ đề, dùng `web_search` với `site:arxiv.org/abs` nếu công cụ có sẵn. Nếu lượt chỉ có `web_search`, có thể tìm theo URL hoặc mã bài trong URL. Thu hẹp theo mốc năm hoặc lĩnh vực người dùng yêu cầu. Ưu tiên trang arXiv của bài và dùng `web_extract` để đọc kết quả phù hợp khi có công cụ này.
3. Nếu lượt chỉ có `web_extract` và tin hiện tại thiếu URL, hỏi người dùng gửi liên kết arXiv.
4. Xác nhận mã bài, tác giả, ngày và phiên bản khi chi tiết đó liên quan. Nêu câu hỏi nghiên cứu, phương pháp và kết quả chính theo phần đã đọc. Ghi rõ khi tóm tắt từ abstract hoặc trích đoạn. Chỉ xác nhận đã phản biện khi nguồn cho biết nơi xuất bản. Gắn mã nguồn ngay cạnh từng bài.
5. Khi gợi ý nhiều bài, chọn vài bài sát câu hỏi và giải thích ngắn điểm khác nhau giữa chúng. Chỉ nêu số trích dẫn khi có nguồn xác nhận.
