---
name: tra-tin-moi
description: Tìm và đối chiếu nguồn tin về các sự kiện gần đây. Dùng khi người dùng hỏi tin mới nhất, diễn biến gần đây hoặc thông tin đang thay đổi.
metadata:
  requires_tool: web_search
---

1. Xác định chủ đề, khu vực và khoảng thời gian từ tin hiện tại. Dùng mốc giờ Việt Nam trong lượt chat để hiểu “hôm nay” và “hôm qua”.
2. Gọi `web_search` với chủ đề và ngày hoặc khoảng thời gian phù hợp. Dùng `time_range: day` cho hôm nay. Ưu tiên thông báo chính thức và bài có ngày đăng phù hợp.
3. Khi có `web_extract`, đọc một hoặc hai nguồn liên quan nhất. Phân biệt thời điểm sự kiện với ngày đăng bài. Nếu trang chưa đọc được, nêu rõ phần chỉ có trong trích đoạn tìm kiếm.
4. Trả lời trực tiếp câu hỏi. Đặt mã nguồn như `[S1]` cạnh từng ý quan trọng mà nguồn xác nhận. Nếu dữ kiện mâu thuẫn hoặc chưa đủ, nói rõ chi tiết cần xác minh.
