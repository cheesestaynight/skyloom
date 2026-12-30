# skyloom-app

Vỏ ứng dụng máy tính của Skyloom (Electron + Vite, TypeScript, không dùng framework giao diện).
Lõi xử lý nằm ở [`../skyloom-core`](../skyloom-core); thiết kế ở [`../docs/skyloom-architecture.md`](../docs/skyloom-architecture.md).

```
npm install            # cài cả binary Electron
npm run dev            # giao diện trên trình duyệt, chế độ chạy thử (nhà cung cấp giả)
npm start              # build rồi mở cửa sổ Electron thật
npm test && npm run typecheck
```

## Ranh giới an toàn

- Lõi chạy ở **tiến trình chính**. Giao diện không có mạng (CSP `default-src 'none'`), không có Node, chỉ gọi 8 hàm cố định qua `contextBridge`.
- **Khoá API** được gửi một lần từ giao diện, mã hoá bằng `safeStorage` của hệ điều hành, lưu `keys.json` (quyền 0600) và không có hàm nào đọc ngược lại ra giao diện.
- Nếu hệ điều hành không có kho khoá an toàn (Linux không keyring dùng backend `basic_text`), ứng dụng **từ chối lưu khoá** thay vì lưu thường.
- Địa chỉ API phải là `https` (chỉ cho `http` với localhost), không chấp nhận tài khoản/mật khẩu trong địa chỉ.
- Cửa sổ không cho mở popup hay điều hướng đi nơi khác; liên kết `https` mở bằng trình duyệt hệ thống.
- Ý tưởng nhập bằng cách dán (mỗi dòng một ý) hoặc nhập từ file `.txt` / `.csv` (cột `prompt`/`idea`/`ý tưởng`, nếu không có tiêu đề thì lấy cột đầu), bằng nút "Nhập từ file" hoặc kéo thả vào ô ý tưởng. Giới hạn 1 MB, 500 ý tưởng, 2000 ký tự mỗi ý.
- Chế độ "Ảnh" (ô "Tạo" ở tab Tạo lô): mỗi ý tưởng thành một ảnh, cạnh dài 1024 px theo tỉ lệ đã chọn, lưu vào `images/NNN.jpg`. Nhà cung cấp loại "Ảnh (fal.ai)", mặc định model `fal-ai/flux/schnell` ($0.003 mỗi megapixel theo fal ngày 17/10/2026, ảnh 576×1024 ≈ $0.0018). **Đã chạy thật** 4 ảnh ngày 18/10/2026; model khác thì tự nhập giá mỗi megapixel.
- Tab "Lịch sử" liệt kê các lô đã chạy (đọc lại từ `batch.json` trong `Documents/Skyloom/`): thời gian, số clip thành công, chi tiêu, chi tiết từng mục, và nút "Mở thư mục". File bị hỏng hoặc quá 5 MB bị bỏ qua.
- Mỗi lô ghi một bản `batch.json` (yêu cầu + kết quả, không có khoá) vào `Documents/Skyloom/<thời gian>/`.

## Đã kiểm

- 15 test (dịch vụ, kho khoá mã hoá, kiểm tra đầu vào) và typecheck.
- Chế độ chạy thử trên Chromium: báo giá, chạy lô 4 video, thử lại lỗi, huỷ, trần ngân sách.
- Electron thật dưới Xvfb: cầu nối đúng 8 hàm, không lộ `require`/`process`, từ chối `http`, từ chối lưu khoá khi không có keyring.

## Chưa có

- **Nhà cung cấp video (fal.ai, Gemini Omni) đã nối vào app nhưng chưa chạy với khoá thật.** Thêm ở tab "Nhà cung cấp".
  - fal.ai: **đã chạy thật ngày 17/10/2026** qua adapter `falVideo`: Kling v3 Standard (3 giây, 9:16, mất 41 giây) và Wan 2.7 (2 giây, 720p) đều trả video; xác nhận `duration` của Wan là số và kết quả nằm ở `video.url`. Chưa kiểm chứng: tải file về (CDN `v3b.fal.media` bị chặn trong môi trường thử) và chạy trọn qua giao diện app. Có mẫu Kling v3 Standard và Wan 2.7, dựng theo schema và giá niêm yết ngày 17/10/2026 trên trang model của fal. Giá mẫu chỉ áp dụng khi dùng đúng model của mẫu và Kling tắt âm thanh (mặc định app tắt); đổi model hoặc bật âm thanh thì phải tự nhập giá.
  - Gemini Omni: xem `docs/gemini-omni-adapter-notes.md`. Không chọn được độ dài clip; chỉ hỗ trợ 9:16 và 16:9.
- Chưa thử trên Windows/macOS, chưa đóng gói bộ cài (electron-builder), chưa có lịch sử lô, chưa tải file media về máy.

## Bản cài đặt

Không cần cài Node: workflow `.github/workflows/build-app.yml` build sẵn file cài cho Windows (`.exe`), macOS (`.dmg`, Intel và Apple Silicon) và Linux (`.AppImage`).
Vào tab **Actions** của repo → **Build desktop app** → **Run workflow**, đợi xong rồi tải file trong mục **Artifacts** của lần chạy đó.

- Bản cài **chưa ký số**, nên Windows có thể hiện cảnh báo SmartScreen ("More info" → "Run anyway") và macOS có thể chặn lần mở đầu (chuột phải vào app → Open). Muốn hết cảnh báo cần mua chứng chỉ ký (Windows) và tài khoản Apple Developer (macOS).
- Chưa có biểu tượng riêng, app dùng biểu tượng mặc định của Electron.
- Linux: khoá API chỉ lưu được khi máy có kho khoá (GNOME Keyring hoặc KWallet); không có thì app từ chối lưu khoá thay vì lưu thường.
- Tự build trên máy: `npm install` (trong `skyloom-core` rồi `skyloom-app`), sau đó `npm run dist` (file cài nằm trong `release/`) hoặc `npm run pack` (thư mục chạy thử, không đóng thành file cài).
- Đã kiểm chứng: bản `--dir` cho Linux build được và mở cửa sổ "Skyloom" dưới Xvfb. Chưa kiểm chứng: workflow trên GitHub, file cài Windows và macOS.

## Bản web (Railway)

`server/` là máy chủ web: cùng giao diện và cùng lõi `skyloom-core`, có đăng nhập, chạy trên Railway giống MindFerry (service Dockerfile từ repo GitHub). `Dockerfile` ở gốc repo.

Biến môi trường (đặt trong Railway → service → Variables):

| Biến | Bắt buộc | Ý nghĩa |
|---|---|---|
| `SKYLOOM_SECRET` | có | Chuỗi ngẫu nhiên từ 32 ký tự. Ký cookie đăng nhập và mã hoá khoá API lưu trên đĩa. **Đổi giá trị này thì khoá API đã lưu không giải mã được nữa** (phải nhập lại). |
| `SKYLOOM_PASSWORD_HASH` | có (hoặc `SKYLOOM_PASSWORD`) | Mật khẩu đã băm. Tạo bằng `node scripts/hash-password.mjs 'mật khẩu của bạn'`. |
| `SKYLOOM_USER` | không | Tên đăng nhập, mặc định `admin`. |
| `SKYLOOM_RESET_TOKEN` | không | Token đặt lại mật khẩu **một lần** (từ 32 ký tự). Chỉ đặt khi cần reset, xem mục dưới. Không đặt thì trang reset tắt. |
| `DATA_DIR` | không | Mặc định `/data`. Gắn một **Volume** vào `/data` để giữ cấu hình, khoá (đã mã hoá) và các lô đã chạy qua các lần deploy. |
| `PORT` | do Railway đặt | |

- Khoá API (fal...) nhập trong giao diện, tab "Nhà cung cấp"; lưu mã hoá AES-256-GCM trong `/data/config/keys.json`, không bao giờ trả ngược ra trình duyệt.
- Kết quả lưu trong `/data/runs/<thời gian>/` và xem/tải ở tab "Lịch sử".
- **Quên mật khẩu admin:** trên máy chủ tạo token ngẫu nhiên (`openssl rand -hex 32`), đặt vào `SKYLOOM_RESET_TOKEN` rồi khởi động lại. Mở `https://<domain>/reset#token=<token>` (phần sau dấu `#` không gửi lên máy chủ nên không lọt vào log), đặt mật khẩu mới từ 10 ký tự. Token dùng đúng một lần: dùng xong thì xoá biến này và khởi động lại; quên xoá cũng không dùng lại được vì máy chủ nhớ dấu vân tay của token đã dùng. Mật khẩu mới lưu dạng băm scrypt trong `/data/config/auth-override.json` (quyền 0600) và được ưu tiên hơn `SKYLOOM_PASSWORD_HASH`; muốn quay lại mật khẩu trong biến môi trường thì xoá file đó rồi khởi động lại. Đừng gửi token qua chat/email.
- Bảo vệ: đăng nhập một người dùng, cookie HttpOnly + SameSite=Strict (+ Secure qua https), giới hạn đăng nhập sai theo địa chỉ và toàn cục, chặn CSRF (header riêng + kiểm tra Origin), CSP chặt, thông số bảo mật HTTP. Ai đăng nhập được là **tiêu được tiền trên khoá API của bạn**, nên dùng mật khẩu dài.
- Chạy thử trên máy: `npm run build:web` rồi `SKYLOOM_SECRET=... SKYLOOM_PASSWORD_HASH=... DATA_DIR=./data node dist/server/main.cjs`.
- Chỉ chạy một lô một lúc; lô chạy nền trên máy chủ nên đóng trình duyệt giữa chừng không làm mất lô (xem lại ở Lịch sử). Nếu máy chủ khởi động lại giữa lô thì lô đó dừng.

