#!/usr/bin/env bash
set -euo pipefail

DATA_DIR="${DATA_DIR:-./data}"
IMAGES_DIR="${ANDROID_IMAGES_DIR:-$DATA_DIR/images}"
ASSETS_DIR="./src/assets"

mkdir -p "$DATA_DIR/vms" "$DATA_DIR/backups" "$IMAGES_DIR" "$ASSETS_DIR"

echo "==> Moon Studio CloudPhone: Thiết lập môi trường máy chủ"

# 1. Tải logo Moon Studio về tài nguyên cục bộ (không phụ thuộc URL ngoài khi chạy)
if curl -fsSL --max-time 10 "https://moonstudio.us.ci/logo.jpg" -o "$ASSETS_DIR/moon-logo.jpg"; then
  echo "Đã tải logo về $ASSETS_DIR/moon-logo.jpg"
else
  echo "Lưu ý: Không thể tải logo từ https://moonstudio.us.ci/logo.jpg, hệ thống sẽ dùng biểu tượng dự phòng cục bộ."
fi

# 2. Cài đặt QEMU & ADB nếu chạy trên Debian/Ubuntu
if command -v apt-get >/dev/null 2>&1; then
  echo "==> Kiểm tra QEMU và ADB..."
  if ! command -v qemu-system-x86_64 >/dev/null 2>&1 || ! command -v adb >/dev/null 2>&1; then
    echo "Chạy với quyền sudo để cài qemu-system-x86, qemu-utils và adb:"
    sudo apt-get update && sudo apt-get install -y qemu-system-x86 qemu-system-arm qemu-utils adb curl unzip
  else
    echo "QEMU và ADB đã sẵn sàng."
  fi
fi

# 3. Kiểm tra tăng tốc phần cứng KVM
if [ -r /dev/kvm ] && [ -w /dev/kvm ]; then
  echo "KVM khả dụng (/dev/kvm): sẽ bật tăng tốc phần cứng."
else
  echo "Cảnh báo: /dev/kvm không khả dụng. QEMU sẽ tự động chuyển sang chế độ dự phòng phần mềm (TCG)."
fi

# 4. Hướng dẫn / tải image Android 15 AOSP (phân phối hợp pháp, KHÔNG phải firmware Google Pixel chính thức)
echo ""
echo "==> Image Android 15 AOSP:"
if ls "$IMAGES_DIR"/*.img "$IMAGES_DIR"/*.qcow2 >/dev/null 2>&1; then
  echo "Đã tìm thấy image trong $IMAGES_DIR:"
  ls -lh "$IMAGES_DIR"
else
  echo "Chưa có image Android 15 AOSP trong $IMAGES_DIR."
  echo "Nếu bạn đặt biến AOSP_ANDROID15_IMAGE_URL trong .env, script sẽ tải tự động:"
  if [ -n "${AOSP_ANDROID15_IMAGE_URL:-}" ]; then
    echo "Đang tải từ $AOSP_ANDROID15_IMAGE_URL ..."
    curl -fL "$AOSP_ANDROID15_IMAGE_URL" -o "$IMAGES_DIR/android-15-aosp.img"
    echo "Hoàn tất tải image Android 15 AOSP."
  else
    echo "  Ví dụ nguồn hợp pháp: Android Open Source Project (AOSP) GSI / Android Emulator x86_64 image (Android 15 API 35)."
    echo "  Đặt tệp .img/.qcow2 vào $IMAGES_DIR rồi khởi động lại Moon Studio CloudPhone."
  fi
fi

echo "==> Hoàn tất kiểm tra môi trường."
