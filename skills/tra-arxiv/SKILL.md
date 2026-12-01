---
name: tra-arxiv
description: Tìm và tóm tắt bài nghiên cứu trên arXiv với nguồn gốc và phạm vi dữ liệu rõ ràng.
requires_tool: web_search
source: https://clawhub.ai/ractorrr/skills/arxiv
source_version: 1.0.4
---

1. Nếu tin hiện tại có URL arXiv và có `web_extract`, đọc URL đó. Với mã bài, tiêu đề hoặc chủ đề, dùng `web_search` để tìm trên `site:arxiv.org/abs` và lọc theo mốc năm hoặc lĩnh vực người dùng yêu cầu.
2. Ưu tiên trang arXiv của bài. Khi có `web_extract`, đọc trang phù hợp từ kết quả tìm kiếm. Xác nhận mã bài, tác giả, ngày và phiên bản khi những chi tiết đó liên quan.
3. Nêu câu hỏi nghiên cứu, phương pháp và kết quả chính theo phần đã đọc. Ghi rõ khi tóm tắt từ abstract hoặc trích đoạn. Chỉ xác nhận đã phản biện khi nguồn cho biết nơi xuất bản. Gắn mã nguồn ngay cạnh từng bài.
4. Khi gợi ý nhiều bài, chọn vài bài sát câu hỏi và giải thích ngắn điểm khác nhau giữa chúng. Chỉ nêu số trích dẫn khi có nguồn xác nhận.
