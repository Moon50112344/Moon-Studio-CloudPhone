import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  QemuInstallStrategy,
  QemuSetupLogLine,
  QemuSetupPhase,
  QemuSetupState,
} from '../src/shared/types.js';
import { isSafeProviderUrl } from './adapters/proxyAdapter.js';
import { isLikelyValidDiskImageFile, probeHostCapabilities, resolveRuntimeBinary } from './hostProbe.js';
import { IMAGES_DIR, RUNTIME_DIR } from './store.js';

const MAX_SETUP_LOGS = 200;
const STATE_FILE = path.join(RUNTIME_DIR, 'runtime-state.json');
const RUNTIME_BIN_DIR = path.join(RUNTIME_DIR, 'bin');

export function isSafeDownloadUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    return isSafeProviderUrl(rawUrl);
  } catch {
    return false;
  }
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
    stream.on('error', reject);
  });
}

export async function verifySha256IfProvided(
  filePath: string,
  expectedSha256: string | undefined,
): Promise<{ ok: boolean; actual: string; error?: string }> {
  const actual = await computeFileSha256(filePath);
  const expected = expectedSha256?.trim().toLowerCase();
  if (!expected) return { ok: true, actual };
  if (!/^[a-f0-9]{64}$/.test(expected)) {
    return { ok: false, actual, error: 'Checksum SHA-256 cấu hình không đúng định dạng (64 ký tự hex).' };
  }
  if (actual !== expected) {
    return {
      ok: false,
      actual,
      error: `Kiểm tra checksum SHA-256 thất bại (mong đợi ${expected.slice(0, 12)}..., thực tế ${actual.slice(0, 12)}...).`,
    };
  }
  return { ok: true, actual };
}

function runExec(
  cmd: string,
  args: string[],
  timeoutMs = 15000,
): Promise<{ ok: boolean; stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { shell: false, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code =
          err && typeof (err as { code?: unknown }).code === 'number'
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
      },
    );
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
    {
      name: 'apt-get',
      args: ['install', '-y', '--no-install-recommends', 'qemu-system-x86', 'qemu-utils', 'adb', 'curl', 'xz-utils'],
      display:
        'sudo apt-get update && sudo apt-get install -y --no-install-recommends qemu-system-x86 qemu-utils adb curl xz-utils',
    },
    {
      name: 'dnf',
      args: ['install', '-y', 'qemu-system-x86', 'android-tools', 'curl'],
      display: 'sudo dnf install -y qemu-system-x86 android-tools curl',
    },
    {
      name: 'yum',
      args: ['install', '-y', 'qemu-system-x86', 'android-tools', 'curl'],
      display: 'sudo yum install -y qemu-system-x86 android-tools curl',
    },
    {
      name: 'apk',
      args: ['add', '--no-cache', 'qemu-system-x86_64', 'qemu-img', 'android-tools', 'curl'],
      display: 'sudo apk add --no-cache qemu-system-x86_64 qemu-img android-tools curl',
    },
    {
      name: 'pacman',
      args: ['-S', '--noconfirm', 'qemu-full', 'android-tools', 'curl'],
      display: 'sudo pacman -S --noconfirm qemu-full android-tools curl',
    },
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
    displayCmd: 'apt-get update && apt-get install -y qemu-system-x86 qemu-utils adb curl xz-utils',
  };
}

async function detectDiskFreeMb(dirPath: string): Promise<number | null> {
  try {
    if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true });
    if (typeof fs.statfsSync === 'function') {
      const stat = fs.statfsSync(dirPath);
      return Math.floor((Number(stat.bavail) * Number(stat.bsize)) / (1024 * 1024));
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
  if (os.platform() === 'darwin') return true;
  const sudoCheck = await runExec('sudo', ['-n', 'true'], 2500);
  return sudoCheck.ok;
}

function ensureRuntimeDirs(): void {
  for (const dir of [IMAGES_DIR, RUNTIME_DIR, RUNTIME_BIN_DIR]) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  }
}

interface PersistedRuntimeMeta {
  autoAttempted?: boolean;
  lastPhase?: QemuSetupPhase;
  lastVerifiedAt?: string | null;
  lastError?: string | null;
  qemuSha256?: string | null;
  imageSha256?: string | null;
}

class QemuInstaller {
  private autoAttemptedThisBoot = false;
  private setupPromise: Promise<void> | null = null;

  private state: QemuSetupState = {
    phase: 'Idle',
    running: false,
    os: os.platform(),
    arch: os.arch(),
    packageManager: null,
    qemuInstalled: false,
    adbInstalled: false,
    imageFound: false,
    imageIntegrityOk: false,
    kvmAvailable: false,
    tcgAvailable: false,
    externalWorkerConfigured: false,
    diskFreeMb: null,
    hasPrivileges: false,
    installStrategy: 'unsupported',
    hostingLimitDetected: false,
    autoAttempted: false,
    runtimeDir: RUNTIME_DIR,
    currentComponent: null,
    bytesDownloaded: null,
    totalBytes: null,
    tcgNotice: null,
    recommendedCommand: null,
    lastError: null,
    startedAt: null,
    finishedAt: null,
    logs: [],
  };

  constructor() {
    ensureRuntimeDirs();
    const saved = this.loadPersistedMeta();
    if (saved?.lastPhase === 'Ready') {
      this.state.phase = 'Ready';
    }
    if (saved?.lastError) {
      this.state.lastError = saved.lastError;
    }
  }

  private loadPersistedMeta(): PersistedRuntimeMeta | null {
    try {
      if (!fs.existsSync(STATE_FILE)) return null;
      return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as PersistedRuntimeMeta;
    } catch {
      return null;
    }
  }

  private savePersistedMeta(extra: Partial<PersistedRuntimeMeta> = {}): void {
    try {
      ensureRuntimeDirs();
      const prev = this.loadPersistedMeta() || {};
      const next: PersistedRuntimeMeta = {
        ...prev,
        autoAttempted: this.state.autoAttempted,
        lastPhase: this.state.phase,
        lastError: this.state.lastError,
        ...extra,
      };
      const tmp = `${STATE_FILE}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
      fs.renameSync(tmp, STATE_FILE);
    } catch {
      // Non-fatal if filesystem temporarily read-only
    }
  }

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

  private setPhase(phase: QemuSetupPhase, component: string | null = null): void {
    this.state.phase = phase;
    this.state.currentComponent = component;
    if (phase !== 'Downloading QEMU' && phase !== 'Downloading Android 15 Image') {
      this.state.bytesDownloaded = null;
      this.state.totalBytes = null;
    }
    this.pushLog('info', `Phase → ${phase}${component ? ` (${component})` : ''}`);
  }

  private resolveStrategy(opts: {
    externalWorker: boolean;
    qemuInstalled: boolean;
    imageFound: boolean;
    hasPrivileges: boolean;
    pm: string | null;
    qemuBinaryUrl: string | undefined;
  }): QemuInstallStrategy {
    if (opts.externalWorker) return 'external-worker';
    if (opts.qemuInstalled && opts.imageFound) return 'already-installed';
    if (opts.pm && opts.hasPrivileges) return 'system-package-manager';
    if (opts.qemuBinaryUrl && isSafeDownloadUrl(opts.qemuBinaryUrl)) return 'user-space-binary';
    if (opts.qemuInstalled) return 'already-installed';
    return 'unsupported';
  }

  public async inspect(): Promise<QemuSetupState> {
    if (this.state.running) {
      return { ...this.state, logs: [...this.state.logs] };
    }
    const caps = probeHostCapabilities();
    const pmInfo = await detectPackageManager();
    const diskFreeMb = await detectDiskFreeMb(IMAGES_DIR);
    const privs = await hasInstallPrivileges();
    const qemuInstalled = caps.qemuX86Available || caps.qemuArmAvailable;
    const imageFound = caps.androidImagesFound.length > 0;
    const imageIntegrityOk = imageFound ? isLikelyValidDiskImageFile(caps.androidImagesFound[0]) : false;

    this.state.os = caps.platform;
    this.state.arch = caps.arch;
    this.state.packageManager = pmInfo.pm;
    this.state.qemuInstalled = qemuInstalled;
    this.state.adbInstalled = caps.adbAvailable;
    this.state.imageFound = imageFound;
    this.state.imageIntegrityOk = imageIntegrityOk;
    this.state.kvmAvailable = caps.kvmAvailable;
    this.state.tcgAvailable = caps.tcgAvailable;
    this.state.externalWorkerConfigured = caps.externalWorkerConfigured;
    this.state.diskFreeMb = diskFreeMb;
    this.state.hasPrivileges = privs;
    this.state.runtimeDir = RUNTIME_DIR;
    this.state.recommendedCommand = pmInfo.displayCmd;
    this.state.installStrategy = this.resolveStrategy({
      externalWorker: caps.externalWorkerConfigured,
      qemuInstalled,
      imageFound: imageIntegrityOk,
      hasPrivileges: privs,
      pm: pmInfo.pm,
      qemuBinaryUrl: process.env.QEMU_BINARY_URL?.trim(),
    });
    this.state.tcgNotice =
      caps.tcgAvailable && !caps.kvmAvailable
        ? 'Không có /dev/kvm — CloudPhone sẽ chạy bằng mô phỏng phần mềm QEMU TCG (NO KVM). Hiệu năng có thể chậm hơn tăng tốc phần cứng nhưng vẫn hoạt động độc lập không cần KVM.'
        : !caps.kvmAvailable
          ? 'Môi trường không yêu cầu /dev/kvm. Khi QEMU sẵn sàng, hệ thống sẽ ưu tiên chế độ TCG (NO KVM).'
          : null;

    if (caps.externalWorkerConfigured || (qemuInstalled && imageIntegrityOk && caps.dataDirWritable)) {
      this.state.phase = 'Ready';
      this.state.hostingLimitDetected = false;
      this.state.lastError = null;
    } else if (this.state.phase === 'Ready') {
      this.state.phase = 'Idle';
    }

    return { ...this.state, logs: [...this.state.logs] };
  }

  public getState(): QemuSetupState {
    return { ...this.state, logs: [...this.state.logs] };
  }

  /**
   * Automatically kicks off ONE server-side runtime preparation if missing.
   * Safe against F5 reloads, logins, and concurrent multi-user requests via in-process lock.
   */
  public async ensureRuntimeStarted(trigger: 'boot' | 'user_visit'): Promise<QemuSetupState> {
    const inspected = await this.inspect();
    if (inspected.phase === 'Ready' || inspected.running) {
      return inspected;
    }
    if (this.autoAttemptedThisBoot) {
      return inspected;
    }
    this.autoAttemptedThisBoot = true;
    this.state.autoAttempted = true;
    this.pushLog('info', `Tự động khởi tạo kiểm tra runtime (nguồn: ${trigger}).`);
    return this.startSetup();
  }

  /**
   * Starts the setup pipeline with strict single-flight locking.
   * Admins can explicitly retry after resolving host permissions or configuring URLs.
   */
  public startSetup(): QemuSetupState {
    if (this.state.running || this.setupPromise) {
      return this.getState();
    }
    this.state.running = true;
    this.state.autoAttempted = true;
    this.state.lastError = null;
    this.state.hostingLimitDetected = false;
    this.state.bytesDownloaded = null;
    this.state.totalBytes = null;
    this.state.startedAt = new Date().toISOString();
    this.state.finishedAt = null;
    this.state.logs = [];
    this.setupPromise = this.runSetupPipeline().finally(() => {
      this.state.running = false;
      this.state.finishedAt = new Date().toISOString();
      this.setupPromise = null;
      this.savePersistedMeta();
    });
    return this.getState();
  }

  /**
   * Real streaming HTTPS download with HTTP Range resume support and real byte counts.
   * Never produces fake percentages when Content-Length is omitted.
   */
  private async downloadFileWithProgress(
    url: string,
    destPath: string,
    componentLabel: string,
    expectedSha256?: string,
  ): Promise<{ ok: boolean; error?: string; sha256?: string }> {
    if (!isSafeDownloadUrl(url)) {
      return {
        ok: false,
        error: `URL tải ${componentLabel} phải dùng HTTPS và trỏ tới máy chủ công khai hợp lệ.`,
      };
    }

    const partPath = `${destPath}.part`;
    ensureRuntimeDirs();
    let existingBytes = 0;
    try {
      if (fs.existsSync(partPath)) {
        existingBytes = fs.statSync(partPath).size;
      }
    } catch {
      existingBytes = 0;
    }

    const headers: Record<string, string> = {
      'User-Agent': 'MoonStudio-CloudPhone/2.0',
    };
    if (existingBytes > 0) {
      headers.Range = `bytes=${existingBytes}-`;
      this.pushLog('info', `Tiếp tục tải ${componentLabel} từ ${existingBytes} bytes.`);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10 * 60 * 1000);
    try {
      const resp = await fetch(url, { method: 'GET', headers, redirect: 'follow', signal: controller.signal });
      if (resp.status === 416) {
        // Already downloaded completely in .part
        this.pushLog('info', `${componentLabel} đã tải đủ trong tệp tạm.`);
      } else if (!resp.ok) {
        return {
          ok: false,
          error: `Tải ${componentLabel} thất bại (HTTP ${resp.status}).`,
        };
      } else {
        const isResumed = resp.status === 206 && existingBytes > 0;
        const startOffset = isResumed ? existingBytes : 0;
        const contentLenHeader = resp.headers.get('content-length');
        const contentRangeHeader = resp.headers.get('content-range');
        let totalBytes: number | null = null;
        if (contentRangeHeader) {
          const m = /\/(\d+)$/.exec(contentRangeHeader);
          if (m) totalBytes = Number(m[1]);
        } else if (contentLenHeader && Number.isFinite(Number(contentLenHeader))) {
          totalBytes = startOffset + Number(contentLenHeader);
        }

        this.state.currentComponent = componentLabel;
        this.state.bytesDownloaded = startOffset;
        this.state.totalBytes = totalBytes;

        const outStream = fs.createWriteStream(partPath, { flags: isResumed ? 'a' : 'w' });
        const reader = resp.body?.getReader();
        if (!reader) {
          outStream.close();
          return { ok: false, error: `Máy chủ nguồn không trả dữ liệu stream cho ${componentLabel}.` };
        }

        let downloaded = startOffset;
        let lastLogBytes = downloaded;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              outStream.write(value);
              downloaded += value.byteLength;
              this.state.bytesDownloaded = downloaded;
              if (downloaded - lastLogBytes >= 10 * 1024 * 1024) {
                lastLogBytes = downloaded;
                const dlMb = (downloaded / (1024 * 1024)).toFixed(1);
                const totalMb = totalBytes ? ` / ${(totalBytes / (1024 * 1024)).toFixed(1)} MB` : '';
                this.pushLog('info', `Đang tải ${componentLabel}: ${dlMb} MB${totalMb}`);
              }
            }
          }
        } finally {
          await new Promise<void>((res, rej) => outStream.end((e?: Error | null) => (e ? rej(e) : res())));
        }
      }

      const verify = await verifySha256IfProvided(partPath, expectedSha256);
      if (!verify.ok) {
        fs.rmSync(partPath, { force: true });
        return { ok: false, error: verify.error };
      }

      fs.renameSync(partPath, destPath);
      this.pushLog('info', `Hoàn tất tải & xác minh ${componentLabel} (SHA-256: ${verify.actual.slice(0, 12)}...).`);
      return { ok: true, sha256: verify.actual };
    } catch (err) {
      return {
        ok: false,
        error: `Lỗi mạng khi tải ${componentLabel}: ${err instanceof Error ? err.message : 'không rõ'}`,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async runSetupPipeline(): Promise<void> {
    try {
      ensureRuntimeDirs();

      // 1. Checking Environment
      this.setPhase('Checking Environment', 'Kiểm tra hệ điều hành & runtime');
      const caps = probeHostCapabilities();
      const pmInfo = await detectPackageManager();
      const diskFreeMb = await detectDiskFreeMb(IMAGES_DIR);
      const privs = await hasInstallPrivileges();
      const qemuBinaryUrl = process.env.QEMU_BINARY_URL?.trim();
      const imageUrl = (process.env.ANDROID_IMAGE_URL || process.env.AOSP_ANDROID15_IMAGE_URL || '').trim();

      this.state.os = caps.platform;
      this.state.arch = caps.arch;
      this.state.packageManager = pmInfo.pm;
      this.state.qemuInstalled = caps.qemuX86Available || caps.qemuArmAvailable;
      this.state.adbInstalled = caps.adbAvailable;
      this.state.imageFound = caps.androidImagesFound.length > 0;
      this.state.imageIntegrityOk = this.state.imageFound
        ? isLikelyValidDiskImageFile(caps.androidImagesFound[0])
        : false;
      this.state.kvmAvailable = caps.kvmAvailable;
      this.state.tcgAvailable = caps.tcgAvailable;
      this.state.externalWorkerConfigured = caps.externalWorkerConfigured;
      this.state.diskFreeMb = diskFreeMb;
      this.state.hasPrivileges = privs;
      this.state.runtimeDir = RUNTIME_DIR;
      this.state.recommendedCommand = pmInfo.displayCmd;
      this.state.installStrategy = this.resolveStrategy({
        externalWorker: caps.externalWorkerConfigured,
        qemuInstalled: this.state.qemuInstalled,
        imageFound: this.state.imageIntegrityOk,
        hasPrivileges: privs,
        pm: pmInfo.pm,
        qemuBinaryUrl,
      });

      this.pushLog('info', `Hệ điều hành: ${caps.platform} (${caps.arch}) · Data writable: ${caps.dataDirWritable}`);
      this.pushLog('info', `Package manager: ${pmInfo.pm || 'không tìm thấy'} · Quyền cài hệ thống: ${privs ? 'Có' : 'Không'}`);
      this.pushLog('info', `Dung lượng trống: ${diskFreeMb !== null ? `${diskFreeMb} MB` : 'không xác định'} · Runtime dir: ${RUNTIME_DIR}`);
      this.pushLog('info', `QEMU: ${this.state.qemuInstalled ? 'OK' : 'MISSING'} · ADB: ${caps.adbAvailable ? 'OK' : 'MISSING'} · KVM: ${caps.kvmAvailable ? 'có' : 'không (ưu tiên TCG/NO KVM)'}`);
      this.pushLog('info', `Android 15 Image hợp lệ: ${caps.androidImagesFound.length} tệp`);

      if (caps.externalWorkerConfigured) {
        this.pushLog('info', 'Phát hiện VM_WORKER_URL — dùng kiến trúc VM Worker tách biệt.');
        this.setPhase('Ready', 'External VM Worker');
        this.savePersistedMeta({ lastVerifiedAt: new Date().toISOString() });
        return;
      }

      if (!caps.dataDirWritable) {
        this.state.hostingLimitDetected = true;
        this.state.lastError = `Thư mục lưu trữ "${IMAGES_DIR}" không có quyền ghi trên máy chủ hiện tại.`;
        this.pushLog('error', this.state.lastError);
        this.setPhase('Installation Failed');
        return;
      }

      if (diskFreeMb !== null && diskFreeMb < 2048 && (!this.state.qemuInstalled || !this.state.imageIntegrityOk)) {
        this.state.hostingLimitDetected = true;
        this.state.lastError = `Không đủ dung lượng trống (${diskFreeMb} MB). Cần tối thiểu 2048 MB để tải và chạy Android 15 Image.`;
        this.pushLog('error', this.state.lastError);
        this.setPhase('Installation Failed');
        return;
      }

      // 2 & 3. Downloading QEMU / Installing QEMU
      if (!this.state.qemuInstalled || !this.state.adbInstalled) {
        if (pmInfo.pm && privs) {
          this.setPhase('Installing QEMU', pmInfo.pm);
          const useSudo = typeof process.getuid === 'function' && process.getuid() !== 0 && os.platform() !== 'darwin';
          if (pmInfo.pm === 'apt-get') {
            const updateCmd = useSudo ? 'sudo' : 'apt-get';
            const updateArgs = useSudo ? ['-n', 'apt-get', 'update'] : ['update'];
            this.pushLog('info', `Chạy: ${updateCmd} ${updateArgs.join(' ')}`);
            const upd = await runExec(updateCmd, updateArgs, 120000);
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
          const inst = await runExec(bin, args, 240000);
          if (!inst.ok) {
            this.state.lastError = `Cài đặt QEMU/ADB thất bại: ${inst.stderr || inst.stdout || `exit=${inst.code}`}`;
            this.pushLog('error', this.state.lastError);
            this.setPhase('Installation Failed');
            return;
          }
          this.pushLog('info', 'Đã cài đặt QEMU/ADB qua trình quản lý gói hệ thống.');
        } else if (!this.state.qemuInstalled && qemuBinaryUrl) {
          this.setPhase('Downloading QEMU', 'QEMU user-space binary');
          const archiveExt = qemuBinaryUrl.endsWith('.zip')
            ? '.zip'
            : qemuBinaryUrl.endsWith('.tar.xz')
              ? '.tar.xz'
              : qemuBinaryUrl.endsWith('.tar.gz') || qemuBinaryUrl.endsWith('.tgz')
                ? '.tar.gz'
                : '.bin';
          const destArchive = path.join(RUNTIME_DIR, `qemu-package${archiveExt}`);
          const dl = await this.downloadFileWithProgress(
            qemuBinaryUrl,
            destArchive,
            'QEMU Runtime',
            process.env.QEMU_BINARY_SHA256,
          );
          if (!dl.ok) {
            this.state.lastError = dl.error || 'Tải gói QEMU user-space thất bại.';
            this.pushLog('error', this.state.lastError);
            this.setPhase('Installation Failed');
            return;
          }

          this.setPhase('Installing QEMU', 'Giải nén & cấu hình quyền thực thi');
          if (archiveExt === '.zip') {
            const ex = await runExec('unzip', ['-o', destArchive, '-d', RUNTIME_BIN_DIR], 120000);
            if (!ex.ok) {
              this.state.lastError = `Giải nén gói QEMU thất bại: ${ex.stderr}`;
              this.pushLog('error', this.state.lastError);
              this.setPhase('Installation Failed');
              return;
            }
          } else if (archiveExt === '.tar.gz' || archiveExt === '.tar.xz') {
            const flag = archiveExt === '.tar.xz' ? '-xJf' : '-xzf';
            const ex = await runExec('tar', [flag, destArchive, '-C', RUNTIME_BIN_DIR], 120000);
            if (!ex.ok) {
              this.state.lastError = `Giải nén tarball QEMU thất bại: ${ex.stderr}`;
              this.pushLog('error', this.state.lastError);
              this.setPhase('Installation Failed');
              return;
            }
          } else {
            const targetBin = path.join(RUNTIME_BIN_DIR, 'qemu-system-x86_64');
            fs.renameSync(destArchive, targetBin);
            fs.chmodSync(targetBin, 0o755);
          }
          // Ensure extracted binaries are executable
          for (const entry of fs.readdirSync(RUNTIME_BIN_DIR)) {
            if (/qemu|adb/i.test(entry)) {
              try {
                fs.chmodSync(path.join(RUNTIME_BIN_DIR, entry), 0o755);
              } catch {
                // ignore
              }
            }
          }
          this.savePersistedMeta({ qemuSha256: dl.sha256 || null });
          this.pushLog('info', `Đã cài đặt QEMU user-space vào ${RUNTIME_BIN_DIR}.`);
        } else if (!this.state.qemuInstalled) {
          this.state.hostingLimitDetected = true;
          this.state.lastError = `Môi trường hosting hiện tại không có quyền root/sudo để tự cài gói hệ thống và chưa cấu hình QEMU_BINARY_URL (hoặc VM_WORKER_URL). Để chạy máy ảo Android 15 thật, hãy triển khai bằng Dockerfile (đã tích hợp sẵn QEMU TCG), cài QEMU trên VPS theo lệnh gợi ý, hoặc cấu hình VM_WORKER_URL trỏ tới máy chủ worker.`;
          this.pushLog('error', this.state.lastError);
          this.setPhase('Installation Failed');
          return;
        }
      } else {
        this.pushLog('info', 'QEMU và ADB đã tồn tại, bỏ qua bước tải/cài.');
      }

      // 4. Downloading Android 15 Image
      const postQemuCaps = probeHostCapabilities();
      const validImages = postQemuCaps.androidImagesFound.filter(isLikelyValidDiskImageFile);
      if (validImages.length > 0) {
        this.state.imageFound = true;
        this.state.imageIntegrityOk = true;
        this.pushLog('info', `Đã phát hiện Android 15 Image hợp lệ (không tải lại): ${path.basename(validImages[0])}`);
      } else if (imageUrl) {
        this.setPhase('Downloading Android 15 Image', 'android-15-aosp.img');
        const targetFile = path.join(IMAGES_DIR, 'android-15-aosp.img');
        const dl = await this.downloadFileWithProgress(
          imageUrl,
          targetFile,
          'Android 15 AOSP Image',
          process.env.ANDROID_IMAGE_SHA256,
        );
        if (!dl.ok) {
          this.state.lastError = dl.error || 'Tải Android 15 Image thất bại.';
          this.pushLog('error', this.state.lastError);
          this.setPhase('Installation Failed');
          return;
        }
        if (!isLikelyValidDiskImageFile(targetFile)) {
          fs.rmSync(targetFile, { force: true });
          this.state.lastError = 'Tệp Android 15 Image vừa tải không hợp lệ hoặc bị hỏng.';
          this.pushLog('error', this.state.lastError);
          this.setPhase('Installation Failed');
          return;
        }
        this.state.imageFound = true;
        this.state.imageIntegrityOk = true;
        this.savePersistedMeta({ imageSha256: dl.sha256 || null });
      } else {
        this.state.lastError = `Chưa có tệp Android 15 AOSP Image hợp lệ (.img/.qcow2) trong "${IMAGES_DIR}". Cấu hình ANDROID_IMAGE_URL (HTTPS) hoặc chép image vào thư mục lưu trữ lâu dài này.`;
        this.pushLog('warn', this.state.lastError);
        this.setPhase('Installation Failed');
        return;
      }

      // 5. Configuring Runtime
      this.setPhase('Configuring Runtime', 'qemu-runtime.json');
      const cfgPath = path.join(RUNTIME_DIR, 'qemu-runtime.json');
      const runtimeCfg = {
        updatedAt: new Date().toISOString(),
        accelPriority: ['tcg', 'kvm'],
        defaultMachine: 'q35',
        deviceProfile: 'Google Pixel-style (1080x2400 @ 420dpi)',
        imagesDir: IMAGES_DIR,
        runtimeBinDir: RUNTIME_BIN_DIR,
      };
      fs.writeFileSync(cfgPath, JSON.stringify(runtimeCfg, null, 2), 'utf8');
      this.pushLog('info', `Đã lưu cấu hình runtime tại ${cfgPath} (ưu tiên TCG / NO KVM).`);

      // 6. Verifying QEMU
      this.setPhase('Verifying QEMU', 'Kiểm tra binary & image thực tế');
      const verified = probeHostCapabilities();
      this.state.qemuInstalled = verified.qemuX86Available || verified.qemuArmAvailable;
      this.state.adbInstalled = verified.adbAvailable;
      this.state.imageFound = verified.androidImagesFound.length > 0;
      this.state.imageIntegrityOk = this.state.imageFound
        ? isLikelyValidDiskImageFile(verified.androidImagesFound[0])
        : false;
      this.state.kvmAvailable = verified.kvmAvailable;
      this.state.tcgAvailable = verified.tcgAvailable;

      if (this.state.qemuInstalled) {
        const binToCheck = resolveRuntimeBinary(
          verified.qemuX86Available
            ? process.env.QEMU_BIN_X86_64 || 'qemu-system-x86_64'
            : process.env.QEMU_BIN_ARM64 || 'qemu-system-aarch64',
        );
        const ver = await runExec(binToCheck, ['--version'], 4000);
        if (!ver.ok) {
          this.state.lastError = `Binary QEMU không thực thi được (${binToCheck}): ${ver.stderr || `exit=${ver.code}`}`;
          this.pushLog('error', this.state.lastError);
          this.setPhase('Installation Failed');
          return;
        }
        this.pushLog('info', `Xác minh thực thi QEMU thành công: ${ver.stdout.split('\n')[0]}`);
      }

      if (this.state.qemuInstalled && this.state.imageIntegrityOk) {
        this.state.tcgNotice = !verified.kvmAvailable
          ? 'Không có /dev/kvm — CloudPhone sẽ chạy bằng mô phỏng phần mềm QEMU TCG (NO KVM). Hiệu năng có thể chậm hơn tăng tốc phần cứng.'
          : null;
        this.pushLog('info', 'Tất cả thành phần đã sẵn sàng. Người dùng có thể nhấn "Start CloudPhone".');
        this.setPhase('Ready', 'Runtime sẵn sàng');
        this.savePersistedMeta({ lastVerifiedAt: new Date().toISOString(), lastError: null });
      } else {
        this.state.lastError = 'Xác minh thất bại: thiếu QEMU binary thực thi hoặc Android 15 Image hợp lệ.';
        this.pushLog('error', this.state.lastError);
        this.setPhase('Installation Failed');
      }
    } catch (err) {
      this.state.lastError = err instanceof Error ? err.message : 'Lỗi không xác định khi thiết lập QEMU.';
      this.pushLog('error', this.state.lastError);
      this.setPhase('Installation Failed');
    }
  }
}

export const qemuInstaller = new QemuInstaller();
