# Haravan Image Uploader

Công cụ cục bộ (Node.js + Playwright + Web UI) giúp quét đệ quy thư mục ảnh và tự động tải hàng loạt lên trang **Haravan Files** (`/admin/settings/files`), theo dõi tiến trình realtime và xuất danh sách link `cdn.hstatic.net`.

## Cách khởi động nhanh (Windows)

1. Nhấp đúp file **`start.bat`**.
2. Lần chạy đầu tiên sẽ tự động cài đặt `node_modules` và trình duyệt Playwright nếu chưa có.
3. Giao diện điều khiển tự động mở tại `http://127.0.0.1:3179`.

## Quy trình sử dụng

1. **Chọn trang Haravan** (hoặc bấm **Quản lý trang** để thêm/sửa/xóa nhiều shop Haravan).
2. Bấm **Đăng nhập Haravan** (mở Chrome/Edge cài sẵn trên máy để đăng nhập 1 lần duy nhất, sau đó đóng cửa sổ trình duyệt để lưu phiên vào `.haravan-profile/`).
3. Bấm **Chọn từ máy** (mở cửa sổ File Explorer hiện đại) để chọn thư mục chứa ảnh — hệ thống tự động quét toàn bộ ảnh trong các thư mục con.
4. Bấm **Bắt đầu tải lên** và theo dõi tiến trình realtime. Sau khi xong có thể **Export CSV** hoặc **Export JSON** để lấy toàn bộ URL `cdn.hstatic.net`.
