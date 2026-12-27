import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { QemuSetupLogLine, QemuSetupPhase, QemuSetupState } from '../src/shared/types.js';
import { probeHostCapabilities } from './hostProbe.js';
import { IMAGES_DIR } from './store.js';

const MAX_SETUP_LOGS = 200;

function runExec(cmd: string, args: string[], timeoutMs = 15000): Promise<{ ok: boolean; stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { shell: false, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err && typeof (err as { code?: unknown }).code === 'number'
        ? (err as { code: number }).code
        : err
          ? 1
          : 0;
      resolve({
        ok: !err,
        stdout: String(stdout || '').trim(),
        stderr: String(stderr || (err ? err.message : '')).trim(),
        code,
      });
    });
  });
}

async function detectPackageManager(): Promise<{ pm: string | null; installCmd: string[]; displayCmd: string }> {
  const platform = os.platform();
  if (platform === 'darwin') {
    const res = await runExec('which', ['brew'], 3000);
    return {
      pm: res.ok ? 'brew' : null,
      installCmd: ['brew', 'install', 'qemu', 'android-platform-tools'],
      displayCmd: 'brew install qemu android-platform-tools',
    };
  }
  if (platform === 'win32') {
    return {
      pm: null,
      installCmd: [],
      displayCmd: 'winget install SoftwareFreedomConservancy.QEMU Google.PlatformTools',
    };
  }
  const candidates: Array<{ name: string; args: string[]; display: string }> = [
    { name: 'apt-get', args: ['install', '-y', 'qemu-system-x86', 'adb', 'curl', 'xz-utils'], display: 'sudo apt-get update && sudo apt-get install -y qemu-system-x86 adb curl xz-utils' },
    { name: 'dnf', args: ['install', '-y', 'qemu-system-x86', 'android-tools', 'curl'], display: 'sudo dnf install -y qemu-system-x86 android-tools curl' },
    { name: 'yum', args: ['install', '-y', 'qemu-system-x86', 'android-tools', 'curl'], display: 'sudo yum install -y qemu-system-x86 android-tools curl' },
    { name: 'apk', args: ['add', '--no-cache', 'qemu-system-x86_64', 'android-tools', 'curl'], display: 'sudo apk add --no-cache qemu-system-x86_64 android-tools curl' },
    { name: 'pacman', args: ['-S', '--noconfirm', 'qemu-full', 'android-tools', 'curl'], display: 'sudo pacman -S --noconfirm qemu-full android-tools curl' },
  ];
  for (const c of candidates) {
    const found = await runExec('which', [c.name], 2500);
    if (found.ok) {
      return { pm: c.name, installCmd: [c.name, ...c.args], displayCmd: c.display };
    }
  }
  return {
    pm: null,
    installCmd: [],
    displayCmd: 'apt-get update && apt-get install -y qemu-system-x86 adb curl',
  };
}

async function detectDiskFreeMb(dirPath: string): Promise<number | null> {
  try {
    if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true });
    if (typeof fs.statfsSync === 'function') {
      const stat = fs.statfsSync(dirPath);
      return Math.floor((stat.bavail * stat.bsize) / (1024 * 1024));
    }
  } catch {
    // fallback below
  }
  if (os.platform() !== 'win32') {
    const df = await runExec('df', ['-Pm', dirPath], 3000);
    if (df.ok) {
      const lines = df.stdout.split(/\r?\n/);
      const cols = lines[1]?.trim().split(/\s+/);
      const avail = cols ? Number(cols[3]) : NaN;
      if (Number.isFinite(avail)) return avail;
    }
  }
  return null;
}

async function hasInstallPrivileges(): Promise<boolean> {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return true;
  if (os.platform() === 'darwin') return true; // brew runs unprivileged
  const sudoCheck = await runExec('sudo', ['-n', 'true'], 2500);
  return sudoCheck.ok;
}

class QemuInstaller {
  private state: QemuSetupState = {
    phase: 'Idle',
    running: false,
    os: os.platform(),
    arch: os.arch(),
    packageManager: null,
    qemuInstalled: false,
    adbInstalled: false,
    imageFound: false,
    kvmAvailable: false,
    tcgAvailable: false,
    diskFreeMb: null,
    hasPrivileges: false,
    recommendedCommand: null,
    lastError: null,
    startedAt: null,
    finishedAt: null,
    logs: [],
  };

  private pushLog(level: QemuSetupLogLine['level'], message: string): void {
    this.state.logs.push({
      timestamp: new Date().toISOString(),
      level,
      message,
    });
    if (this.state.logs.length > MAX_SETUP_LOGS) {
      this.state.logs = this.state.logs.slice(this.state.logs.length - MAX_SETUP_LOGS);
    }
  }

  private setPhase(phase: QemuSetupPhase): void {
    this.state.phase = phase;
    this.pushLog('info', `Phase → ${phase}`);
  }

  public async inspect(): Promise<QemuSetupState> {
    if (this.state.running) return { ...this.state, logs: [...this.state.logs] };
    const caps = probeHostCapabilities();
    const pmInfo = await detectPackageManager();
    const diskFreeMb = await detectDiskFreeMb(IMAGES_DIR);
    const privs = await hasInstallPrivileges();

    this.state.os = caps.platform;
    this.state.arch = caps.arch;
    this.state.packageManager = pmInfo.pm;
    this.state.qemuInstalled = caps.qemuX86Available || caps.qemuArmAvailable;
    this.state.adbInstalled = caps.adbAvailable;
    this.state.imageFound = caps.androidImagesFound.length > 0;
    this.state.kvmAvailable = caps.kvmAvailable;
    this.state.tcgAvailable = caps.tcgAvailable;
    this.state.diskFreeMb = diskFreeMb;
    this.state.hasPrivileges = privs;
    this.state.recommendedCommand = pmInfo.displayCmd;

    if (this.state.qemuInstalled && this.state.imageFound) {
      this.state.phase = 'Ready';
    } else if (this.state.phase === 'Ready') {
      this.state.phase = 'Idle';
    }

    return { ...this.state, logs: [...this.state.logs] };
  }

  public getState(): QemuSetupState {
    return { ...this.state, logs: [...this.state.logs] };
  }

  public startSetup(): QemuSetupState {
    if (this.state.running) {
      return this.getState();
    }
    this.state.running = true;
    this.state.lastError = null;
    this.state.startedAt = new Date().toISOString();
    this.state.finishedAt = null;
    this.state.logs = [];
    void this.runSetupPipeline();
    return this.getState();
  }

  private async runSetupPipeline(): Promise<void> {
    try {
      // Phase 1: Checking Environment
      this.setPhase('Checking Environment');
      const caps = probeHostCapabilities();
      const pmInfo = await detectPackageManager();
      const diskFreeMb = await detectDiskFreeMb(IMAGES_DIR);
      const privs = await hasInstallPrivileges();

      this.state.os = caps.platform;
      this.state.arch = caps.arch;
      this.state.packageManager = pmInfo.pm;
      this.state.qemuInstalled = caps.qemuX86Available || caps.qemuArmAvailable;
      this.state.adbInstalled = caps.adbAvailable;
      this.state.imageFound = caps.androidImagesFound.length > 0;
      this.state.kvmAvailable = caps.kvmAvailable;
      this.state.tcgAvailable = caps.tcgAvailable;
      this.state.diskFreeMb = diskFreeMb;
      this.state.hasPrivileges = privs;
      this.state.recommendedCommand = pmInfo.displayCmd;

      const qemuSummary = [
        caps.qemuX86Available ? 'x86_64' : null,
        caps.qemuArmAvailable ? 'aarch64' : null,
      ]
        .filter(Boolean)
        .join('/');
      this.pushLog('info', `Hệ điều hành: ${caps.platform} (${caps.arch})`);
      this.pushLog('info', `Package manager: ${pmInfo.pm || 'không tìm thấy'}`);
      this.pushLog('info', `Dung lượng trống tại ${IMAGES_DIR}: ${diskFreeMb !== null ? `${diskFreeMb} MB` : 'không xác định'}`);
      this.pushLog('info', `QEMU: ${qemuSummary || 'chưa cài đặt'} | ADB: ${caps.adbAvailable ? 'OK' : 'chưa cài đặt'} | KVM: ${caps.kvmAvailable ? 'có' : 'không (ưu tiên TCG/NO KVM)'}`);
      this.pushLog('info', `Android Image trong kho: ${caps.androidImagesFound.length} tệp`);

      if (diskFreeMb !== null && diskFreeMb < 2048) {
        this.state.lastError = `Không đủ dung lượng trống (${diskFreeMb} MB). Cần tối thiểu 2048 MB để tải và vận hành Android Image.`;
        this.pushLog('error', this.state.lastError);
        this.setPhase('Installation Failed');
        return;
      }

      // Phase 2: Installing Dependencies (real execFile, shell: false)
      this.setPhase('Installing Dependencies');
      if (!this.state.qemuInstalled || !this.state.adbInstalled) {
        if (!pmInfo.pm || pmInfo.installCmd.length === 0) {
          this.state.lastError = `Không tìm thấy trình quản lý gói tương thích trên ${caps.platform}. Hãy chạy thủ công: ${pmInfo.displayCmd}`;
          this.pushLog('error', this.state.lastError);
          this.setPhase('Installation Failed');
          return;
        }
        if (!privs) {
          this.state.lastError = `Tiến trình máy chủ không có quyền quản trị (root/sudo không cần mật khẩu) để tự động cài đặt QEMU/ADB. Hãy chạy lệnh trên host: ${pmInfo.displayCmd}`;
          this.pushLog('error', this.state.lastError);
          this.setPhase('Installation Failed');
          return;
        }

        const useSudo = typeof process.getuid === 'function' && process.getuid() !== 0 && os.platform() !== 'darwin';
        if (pmInfo.pm === 'apt-get') {
          const updateCmd = useSudo ? 'sudo' : 'apt-get';
          const updateArgs = useSudo ? ['-n', 'apt-get', 'update'] : ['update'];
          this.pushLog('info', `Chạy: ${updateCmd} ${updateArgs.join(' ')}`);
          const upd = await runExec(updateCmd, updateArgs, 90000);
          if (!upd.ok) {
            this.state.lastError = `Cập nhật danh sách gói thất bại: ${upd.stderr || upd.stdout || `exit=${upd.code}`}`;
            this.pushLog('error', this.state.lastError);
            this.setPhase('Installation Failed');
            return;
          }
        }
        const bin = useSudo ? 'sudo' : pmInfo.installCmd[0];
        const args = useSudo ? ['-n', ...pmInfo.installCmd] : pmInfo.installCmd.slice(1);
        this.pushLog('info', `Chạy: ${bin} ${args.join(' ')}`);
        const inst = await runExec(bin, args, 180000);
        if (!inst.ok) {
          this.state.lastError = `Cài đặt phụ thuộc thất bại: ${inst.stderr || inst.stdout || `exit=${inst.code}`}`;
          this.pushLog('error', this.state.lastError);
          this.setPhase('Installation Failed');
          return;
        }
        this.pushLog('info', 'Đã cài đặt các gói phụ thuộc thành công.');
      } else {
        this.pushLog('info', 'QEMU và ADB đã sẵn sàng, bỏ qua bước cài gói.');
      }

      // Phase 3: Downloading Android Image
      this.setPhase('Downloading Android Image');
      const customImageUrl = process.env.ANDROID_IMAGE_URL?.trim();
      const postCaps = probeHostCapabilities();
      if (postCaps.androidImagesFound.length > 0) {
        this.state.imageFound = true;
        this.pushLog('info', `Đã tìm thấy Android Image: ${path.basename(postCaps.androidImagesFound[0])}`);
      } else if (customImageUrl && /^https:\/\//i.test(customImageUrl)) {
        const targetFile = path.join(IMAGES_DIR, 'android-15-aosp.img');
        this.pushLog('info', `Tải Android Image từ URL cấu hình về ${targetFile}...`);
        const dl = await runExec('curl', ['-fSL', '--max-time', '300', '-o', targetFile, customImageUrl], 310000);
        if (!dl.ok) {
          this.state.lastError = `Tải Android Image thất bại: ${dl.stderr || `exit=${dl.code}`}`;
          this.pushLog('error', this.state.lastError);
          this.setPhase('Installation Failed');
          return;
        }
        this.state.imageFound = fs.existsSync(targetFile);
        this.pushLog('info', 'Đã tải Android Image hoàn tất.');
      } else {
        this.state.lastError = `QEMU đã sẵn sàng kiểm tra, nhưng chưa có tệp Android 15 AOSP Image (.img/.qcow2/.iso) trong "${IMAGES_DIR}". Đặt tệp image hợp lệ vào thư mục này hoặc cấu hình ANDROID_IMAGE_URL (HTTPS) trên máy chủ.`;
        this.pushLog('warn', this.state.lastError);
        this.setPhase('Installation Failed');
        return;
      }

      // Phase 4: Configuring QEMU
      this.setPhase('Configuring QEMU');
      const cfgPath = path.join(IMAGES_DIR, 'qemu-runtime.json');
      const runtimeCfg = {
        updatedAt: new Date().toISOString(),
        accelPriority: ['tcg', 'kvm'],
        defaultMachine: 'q35',
        deviceProfile: 'Google Pixel-style (1080x2400 @ 420dpi)',
        imagesDir: IMAGES_DIR,
      };
      fs.writeFileSync(cfgPath, JSON.stringify(runtimeCfg, null, 2), 'utf8');
      this.pushLog('info', `Đã ghi cấu hình runtime tại ${cfgPath} (ưu tiên NO KVM / TCG).`);

      // Phase 5: Verifying Installation
      this.setPhase('Verifying Installation');
      const verified = probeHostCapabilities();
      this.state.qemuInstalled = verified.qemuX86Available || verified.qemuArmAvailable;
      this.state.adbInstalled = verified.adbAvailable;
      this.state.imageFound = verified.androidImagesFound.length > 0;
      this.state.kvmAvailable = verified.kvmAvailable;
      this.state.tcgAvailable = verified.tcgAvailable;

      if (this.state.qemuInstalled && this.state.imageFound) {
        this.pushLog('info', 'Xác minh thành công: QEMU và Android Image sẵn sàng khởi động CloudPhone.');
        this.setPhase('Ready');
      } else {
        this.state.lastError = 'Xác minh sau cài đặt chưa đạt: thiếu QEMU binary hoặc Android Image.';
        this.pushLog('error', this.state.lastError);
        this.setPhase('Installation Failed');
      }
    } catch (err) {
      this.state.lastError = err instanceof Error ? err.message : 'Lỗi không xác định khi thiết lập QEMU.';
      this.pushLog('error', this.state.lastError);
      this.setPhase('Installation Failed');
    } finally {
      this.state.running = false;
      this.state.finishedAt = new Date().toISOString();
    }
  }
}

export const qemuInstaller = new QemuInstaller();
