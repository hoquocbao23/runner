# Godi Runner

Dùng một trang web để chạy, dừng và xem log của các service GODI (API dotnet và web Vite) trên máy dev. Chạy được trên **macOS và Windows**.

Ngoài chạy service, Runner còn có: gắn debugger VS Code, xem request / response qua gateway (giải mã được payload `X-Encrypted`), quản lý gói NuGet và mã hoá / giải mã chuỗi.

## Cần có

- **Node.js 18 trở lên** (Runner không cần `npm install`).
- .NET SDK và Node cho các service cần chạy.
- Các repo GODI clone **cùng cấp** với `godi-runner`:

```
<thư mục làm việc>/
  godi-runner/      ← repo này
  godicore/
  godigateway/
  godihub/
  godipos/
  ...
```

Runner tìm service theo đường dẫn tương đối từ thư mục cha (`cwd` trong `services.json`). Thiếu repo nào thì service đó báo "Thư mục không tồn tại" và các service khác vẫn chạy bình thường. Muốn trỏ tới thư mục khác thì đặt biến môi trường `GODI_ROOT`.

## Chạy

| | macOS | Windows |
|---|---|---|
| Bấm đúp | `Godi Runner.command` | `Godi Runner.cmd` |
| Dòng lệnh | `node server.js` | `node server.js` |

Runner mở trình duyệt tại <http://localhost:4000>. Không muốn tự mở trình duyệt thì thêm `--no-open`. Muốn chạy ở cổng khác thì đặt `PORT`, ví dụ `PORT=4010 node server.js` (PowerShell: `$env:PORT=4010; node server.js`).

Tắt Runner (Ctrl+C hoặc đóng cửa sổ) sẽ dừng mọi service nó đã bật.

macOS có thêm app riêng: `./build-app.sh --install` sẽ build `Godi Runner.app` vào `/Applications`.

## Gắn debugger VS Code (không bắt buộc)

Cài extension **Godi Runner Bridge** một lần:

- macOS: `./install-vscode-bridge.sh`
- Windows: `powershell -ExecutionPolicy Bypass -File install-vscode-bridge.ps1`

Lệnh `code` phải có trong PATH. Nếu chưa có: trong VS Code, Ctrl+Shift+P (macOS ⇧⌘P) rồi chọn "Shell Command: Install 'code' command in PATH". Trên Windows, bộ cài VS Code có sẵn tuỳ chọn "Add to PATH".

Cài xong thì reload VS Code. Bấm nút 🐞 trên service để gắn debugger.

## Cấu hình service

Mọi service nằm trong `services.json`. Có thể sửa trực tiếp file, hoặc vào nút cấu hình trên giao diện (giao diện có kiểm tra file trước khi lưu). Mỗi service cần:

| Field | Ý nghĩa |
|---|---|
| `id`, `name` | Mã và tên hiển thị |
| `cwd` | Thư mục chạy lệnh, tương đối với thư mục cha của `godi-runner` |
| `cmd` | Lệnh chạy, ví dụ `dotnet run --launch-profile http`, `npm run dev` |
| `port` | Port service listen. Runner dựa vào port này để biết service đã sẵn sàng và để "Kill port" |
| `tasks` | Các lệnh phụ: Build, Watch, npm install… |
| `debug` | Cấu hình launch / attach của VS Code |

Lệnh được chạy qua shell của máy: zsh trên macOS, `cmd.exe` trên Windows. Lệnh viết bằng cú pháp riêng của một shell (ví dụ `VAR=x cmd` hay `export`) sẽ không chạy được trên máy kia. Nếu cần biến môi trường thì khai báo trong field `env` của service.

## Khác biệt giữa các hệ điều hành

| Việc | macOS | Windows |
|---|---|---|
| Dừng service | SIGTERM cho cả process group; sau 6 giây chưa dừng thì SIGKILL | `taskkill /T /F` dừng cả cây process ngay lập tức |
| Tìm process theo port | `lsof` | `netstat -ano` |
| Mở thư mục / URL | `open` | Explorer / trình mở URL mặc định |

Trên Windows, service bị dừng hẳn chứ không được tắt nhẹ nhàng. Vì vậy dotnet không chạy được các đoạn code dọn dẹp lúc tắt.

## Test

```
node --test "tests/*.test.js"
```

Test chạy bản sao Runner trong thư mục tạm, ở cổng ngẫu nhiên, nên không ảnh hưởng tới Runner đang chạy ở :4000.

## Các file

| File | Vai trò |
|---|---|
| `server.js` | Server Runner, không có dependency |
| `platform.js` | Các phần khác nhau giữa macOS / Windows / Linux |
| `index.html` | Giao diện. Được đọc lại mỗi lần tải trang, sửa xong chỉ cần F5 |
| `services.json` | Danh sách service |
| `vscode-bridge/` | Extension VS Code để gắn debugger |
| `mac/`, `build-app.sh` | App macOS (Swift) |
