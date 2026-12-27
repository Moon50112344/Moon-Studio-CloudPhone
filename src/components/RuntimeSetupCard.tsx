import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Cpu, Loader2, RefreshCw } from 'lucide-react';
import type { PublicUser, QemuSetupPhase, QemuSetupState } from '../shared/types';
import { apiRequest } from '../lib/api';

interface RuntimeSetupCardProps {
  user: PublicUser;
  onStatusChange?: (state: QemuSetupState) => void;
}

const ORDERED_STEPS: QemuSetupPhase[] = [
  'Checking Environment',
  'Downloading QEMU',
  'Installing QEMU',
  'Downloading Android 15 Image',
  'Configuring Runtime',
  'Verifying QEMU',
  'Ready',
];

function formatMb(bytes: number | null): string | null {
  if (bytes === null || !Number.isFinite(bytes)) return null;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function RuntimeSetupCard({ user, onStatusChange }: RuntimeSetupCardProps) {
  const [setup, setSetup] = useState<QemuSetupState | null>(null);
  const [retrying, setRetrying] = useState(false);

  const fetchState = async () => {
    try {
      const data = await apiRequest<{ setup: QemuSetupState }>('/api/system/qemu-setup');
      setSetup(data.setup);
      onStatusChange?.(data.setup);
    } catch {
      // Never break Dashboard if diagnostic endpoint temporarily fails
    }
  };

  useEffect(() => {
    void fetchState();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!setup?.running) return;
    const timer = setInterval(() => {
      void fetchState();
    }, 2000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [setup?.running]);

  const handleRetry = async () => {
    setRetrying(true);
    try {
      const data = await apiRequest<{ setup: QemuSetupState }>('/api/system/qemu-setup/start', {
        method: 'POST',
      });
      setSetup(data.setup);
      onStatusChange?.(data.setup);
    } catch {
      // Handled gracefully by next poll
    } finally {
      setRetrying(false);
    }
  };

  if (!setup) return null;

  const isReady = setup.phase === 'Ready';
  const isFailed = setup.phase === 'Installation Failed';
  const isPreparing = setup.running || (!isReady && !isFailed && setup.phase !== 'Idle');

  const downloadedMb = formatMb(setup.bytesDownloaded);
  const totalMb = formatMb(setup.totalBytes);
  const hasRealRatio =
    setup.bytesDownloaded !== null &&
    setup.totalBytes !== null &&
    setup.totalBytes > 0;
  const realPercent = hasRealRatio
    ? Math.min(100, Math.round(((setup.bytesDownloaded || 0) / (setup.totalBytes || 1)) * 100))
    : null;

  return (
    <div
      data-testid="runtime-setup-card"
      className="moon-card rounded-[20px] px-5 py-4 text-sm dark:ring-1 dark:ring-white/[0.08]"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex items-start gap-3">
          <div
            className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
              isReady
                ? 'bg-[#DCFCE7] text-[#15803D] dark:bg-emerald-950/50 dark:text-emerald-300'
                : isFailed
                  ? 'bg-[#FEF2F2] text-[#B91C1C] dark:bg-red-950/50 dark:text-red-300'
                  : 'bg-[#EFF6FF] text-[#0A66FF] dark:bg-[#0A66FF]/20 dark:text-[#60A5FA]'
            }`}
          >
            {isReady ? (
              <CheckCircle2 className="h-5 w-5" aria-hidden="true" />
            ) : isFailed ? (
              <AlertTriangle className="h-5 w-5" aria-hidden="true" />
            ) : isPreparing ? (
              <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
            ) : (
              <Cpu className="h-5 w-5" aria-hidden="true" />
            )}
          </div>

          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="font-semibold text-[#111827] dark:text-white">
                {isReady
                  ? 'CloudPhone Runtime sẵn sàng'
                  : isFailed
                    ? 'Installation Failed — Chưa hoàn tất chuẩn bị môi trường máy ảo'
                    : 'Preparing CloudPhone Runtime'}
              </p>
              <span
                className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                  isReady
                    ? 'bg-[#DCFCE7] text-[#15803D] dark:bg-emerald-950/50 dark:text-emerald-300'
                    : isFailed
                      ? 'bg-[#FEE2E2] text-[#B91C1C] dark:bg-red-950/50 dark:text-red-300'
                      : 'bg-[#DBEAFE] text-[#1D4ED8] dark:bg-blue-950/50 dark:text-blue-300'
                }`}
              >
                {setup.phase}
              </span>
            </div>

            {setup.currentComponent && !isReady && !isFailed && (
              <p className="text-xs text-[#4B5563] dark:text-slate-300">
                Đang xử lý: <span className="font-medium text-[#111827] dark:text-white">{setup.currentComponent}</span>
                {downloadedMb && (
                  <span className="ml-2 font-mono tabular-nums text-[#0A66FF]">
                    {downloadedMb}
                    {totalMb ? ` / ${totalMb}` : ''}
                    {realPercent !== null ? ` (${realPercent}%)` : ''}
                  </span>
                )}
              </p>
            )}

            {isPreparing && (
              <div className="pt-1">
                <div className="h-2 w-full max-w-md overflow-hidden rounded-full bg-black/[0.06] dark:bg-white/10">
                  {realPercent !== null ? (
                    <div
                      className="h-full rounded-full bg-[#0A66FF] transition-all duration-300"
                      style={{ width: `${realPercent}%` }}
                    />
                  ) : (
                    <div className="h-full w-1/3 animate-pulse rounded-full bg-[#0A66FF]/75" />
                  )}
                </div>
                <p className="mt-1 text-[11px] text-[#6B7280] dark:text-slate-400">
                  {realPercent !== null
                    ? 'Tiến trình tải thực tế từ máy chủ nguồn.'
                    : 'Đang thực hiện trên máy chủ (không tải về thiết bị của bạn).'}
                </p>
              </div>
            )}

            {isReady && (
              <p className="text-xs text-[#4B5563] dark:text-slate-300">
                {setup.externalWorkerConfigured
                  ? 'Đã kết nối VM Worker tách biệt. Bạn có thể nhấn "Start CloudPhone" để khởi chạy.'
                  : setup.kvmAvailable
                    ? 'QEMU và Android 15 Image đã sẵn sàng (tăng tốc KVM tùy chọn khả dụng). Nhấn "Start CloudPhone" để khởi động.'
                    : 'QEMU TCG (NO KVM) và Android 15 Image đã sẵn sàng. Nhấn "Start CloudPhone" để khởi động.'}
              </p>
            )}

            {isFailed && setup.lastError && (
              <p className="text-xs leading-relaxed text-[#7F1D1D] dark:text-red-300">
                {setup.lastError}
              </p>
            )}

            {!isReady && setup.tcgNotice && (
              <p className="text-[11px] text-[#6B7280] dark:text-slate-400">{setup.tcgNotice}</p>
            )}

            {isReady && !setup.kvmAvailable && setup.tcgNotice && (
              <p className="text-[11px] text-[#B45309] dark:text-amber-300">{setup.tcgNotice}</p>
            )}

            {!isReady && (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {ORDERED_STEPS.map((step) => {
                  const active = setup.phase === step;
                  return (
                    <span
                      key={step}
                      className={`rounded-md px-2 py-0.5 text-[10px] font-medium ${
                        active
                          ? 'bg-[#0A66FF] text-white'
                          : 'bg-black/[0.04] text-[#6B7280] dark:bg-white/[0.06] dark:text-slate-400'
                      }`}
                    >
                      {step}
                    </span>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {user.role === 'admin' && !isReady && (
          <button
            type="button"
            disabled={setup.running || retrying}
            onClick={() => void handleRetry()}
            className="inline-flex shrink-0 items-center gap-1.5 self-start rounded-full bg-[#111827] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#1F2937] disabled:opacity-50 dark:bg-[#0A66FF] dark:hover:bg-[#0052D6]"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${setup.running || retrying ? 'animate-spin' : ''}`} />
            <span>{setup.running || retrying ? 'Đang chạy...' : 'Thử lại thiết lập'}</span>
          </button>
        )}
      </div>

      {isFailed && setup.recommendedCommand && user.role === 'admin' && (
        <pre className="mt-3 overflow-x-auto rounded-xl bg-[#0F172A] px-3.5 py-2.5 font-mono text-[11px] text-[#E2E8F0]">
          {setup.recommendedCommand}
        </pre>
      )}
    </div>
  );
}
