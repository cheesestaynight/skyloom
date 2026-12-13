// Toàn bộ chữ và giá nằm ở đây. Tên thương hiệu: Skyloom. Giá đối thủ kiểm 12/12/2026 (đã gồm credit tạo video); Skyloom là phần mềm, clip tính vào tài khoản API của người dùng.
window.CONTENT = {
  brand: "Skyloom",
  features: [
    { title: "Video AI hàng loạt", text: "Mỗi dòng một ý tưởng, chạy cả danh sách một lượt, có báo giá trước và trần ngân sách.",
      bullets: ["Tối đa 500 ý tưởng mỗi lô", "Kling, Wan và Gemini Omni", "Báo giá trước, trần ngân sách dừng đúng lúc"], media: "Video minh hoạ" },
    { title: "Clip 3–15 giây, dọc hoặc ngang", text: "Clip ngắn chất lượng cao cho nội dung ngắn liên tục, chạy cả lô một lượt.",
      bullets: ["Clip 3–15 giây", "Dọc 9:16 hoặc ngang 16:9", "Độ nét tới 1080p"], media: "Video minh hoạ" },
    { title: "Tạo ảnh hàng loạt", text: "Mỗi dòng một mô tả, chạy cả danh sách một lượt.",
      bullets: ["Độ nét 1K và 2K", "Cả lô trong một lượt", "Mỗi ảnh lưu kèm câu lệnh gốc"], media: "Ảnh minh hoạ" },
    { title: "Tự thử lại và dự phòng", text: "Một clip lỗi không dừng cả lô: thử lại khi lỗi tạm, chuyển nhà cung cấp khác khi cần.",
      bullets: ["Tự thử lại khi gặp lỗi tạm", "Tự chuyển nhà cung cấp khi lỗi", "Một clip lỗi không dừng cả lô"],
      queue: [["Sóng biển lúc hoàng hôn", "Đang render"], ["Mở hộp sản phẩm từ trên xuống", "Đang tải về"], ["Núi lúc bình minh, sương tan", "Đang render"], ["Phố cổ về đêm", "✓ Xong"]] }
  ],
  usecases: [
    { title: "Video giới thiệu sản phẩm", text: "Dựng nhanh nhiều biến thể cho mỗi sản phẩm để thử quảng cáo, giữ nhân vật và bối cảnh nhất quán.",
      bullets: ["Nhiều biến thể để thử nghiệm", "Một ý tưởng một clip, dễ so sánh", "Tăng số lượng video dễ dàng"], media: "Video dọc 9:16" },
    { title: "Video theo kịch bản", text: "Viết kịch bản thành danh sách ý tưởng, mỗi cảnh một clip, chạy cả danh sách một lượt.",
      bullets: ["Mỗi cảnh một clip", "Có tiếng với Gemini Omni, nâng 1080p", "Lịch sử lô lưu kèm câu lệnh gốc"], media: "Video dọc 9:16" },
    { title: "Nội dung ngắn cho mạng xã hội", text: "Đổ danh sách ý tưởng vào hàng đợi và để phần mềm chạy song song, kể cả qua đêm.",
      bullets: ["Chạy cả danh sách một lượt", "Tự thử lại khi lỗi, không dừng lô", "Kho lưu kèm câu lệnh gốc để nhân bản mẫu hiệu quả"], media: "Video dọc 9:16" }
  ],
  // ti: tỉ lệ thanh (0–100) theo giá tháng. Giá đối thủ kiểm 12/12/2026, đã gồm credit tạo video.
  compare: [
    { name: "Runway Pro", price: "913.000đ/tháng", note: "2.250 credit", ti: 100 },
    { name: "Kling Pro", price: "849.000đ/tháng", note: "3.000 credit, hết hạn theo tháng", ti: 93 },
    { name: "Skyloom", price: "299.000đ/tháng", note: "Phần mềm; clip theo giá gốc API của bạn (~6,3k/clip Lite), không markup, không hết hạn credit", ti: 33, chinh: true }
  ],
  compareNote: "Giá đối thủ kiểm 12/12/2026, đã gồm credit tạo video. Skyloom là phần mềm: clip tính vào tài khoản API của bạn theo giá gốc, không markup, không hết hạn credit.",
  models: {
    a: { label: "Mô hình A", desc: "Hình đẹp, clip 8 giây có âm thanh, tải bản 1080p." },
    b: { label: "Mô hình B", desc: "Nhanh, nhẹ máy, chạy đều hàng trăm clip mỗi ngày." }
  },
  // Giá theo kỳ hạn (nghìn đồng / tháng).
  periods: [
    { id: 1, label: "1 tháng", off: "" },
    { id: 6, label: "6 tháng", off: "−20%" },
    { id: 12, label: "1 năm", off: "−33%" }
  ],
  plans: [
    { id: "pro", name: "Pro", price: { 1: 299, 6: 239, 12: 199 },
      bullets: [[1, "Tối đa 500 ý tưởng mỗi lô"], [1, "Tải video không watermark"], [1, "Báo giá trước, trần ngân sách"], [1, "Cập nhật trong thời gian còn hạn"], [1, "Nâng video lên 1080p"], [0, "Công cụ phân tích video xu hướng"]] },
    { id: "unlimited", name: "Unlimited", hot: true, price: { 1: 499, 6: 399, 12: 329 },
      bullets: [[1, "Không giới hạn số lô"], [1, "Mọi thứ của gói Pro"], [1, "Công cụ phân tích video xu hướng"], [1, "Tạo ảnh hàng loạt"], [1, "Hỗ trợ ưu tiên"], [1, "Nhận yêu cầu tính năng riêng"]] }
  ],
  comboOff: "20%",
  footer: {
    cols: [
      ["Sản phẩm", [["Bản demo", "#tinh-nang"], ["Chi tiết", "#"], ["Bảng giá", "#chi-phi"], ["Tải về", "#"]]],
      ["Hỗ trợ", [["Hỏi đáp", "#"], ["Hướng dẫn cài đặt", "#"], ["Yêu cầu máy", "#"], ["Liên hệ", "#"]]],
      ["Tài khoản", [["Đăng nhập", "#"], ["Đăng ký", "#"], ["Quên mật khẩu", "#"]]]
    ],
    legal: "Công cụ tự động hoá thao tác trên tài khoản của chính người dùng với các dịch vụ AI. Người dùng tự chịu trách nhiệm tuân thủ điều khoản của từng dịch vụ.",
    company: "[Tên công ty] · [Mã số thuế] · [Địa chỉ] · [Điện thoại] · [Email]"
  }
};
