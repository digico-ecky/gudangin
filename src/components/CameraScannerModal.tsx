import { useEffect, useId, useRef, useState } from 'react';
import { Html5Qrcode } from 'html5-qrcode';
import { Camera, X } from 'lucide-react';

interface CameraScannerModalProps {
  isOpen: boolean;
  title: string;
  subtitle: string;
  onDetected: (decodedText: string) => void;
  onClose: () => void;
}

export function CameraScannerModal({
  isOpen,
  title,
  subtitle,
  onDetected,
  onClose,
}: CameraScannerModalProps) {
  const reactId = useId().replace(/:/g, '');
  const containerId = `qr-reader-${reactId}`;
  const scannerRef = useRef<Html5Qrcode | null>(null);
  const [cameraError, setCameraError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    setCameraError(null);

    const startScanner = async () => {
      try {
        const html5Qr = new Html5Qrcode(containerId);
        scannerRef.current = html5Qr;
        await html5Qr.start(
          { facingMode: 'environment' },
          {
            fps: 10,
            qrbox: { width: 260, height: 150 },
          },
          (decodedText) => {
            if (!active) return;
            onDetected(decodedText.trim());
            onClose();
          },
          () => {
            // Ignore per-frame scan misses
          },
        );
      } catch (err) {
        if (!active) return;
        setCameraError(
          err instanceof Error
            ? `Kamera tidak dapat diakses (${err.message}). Gunakan input manual atau scanner USB.`
            : 'Kamera tidak tersedia. Gunakan input manual atau scanner USB.',
        );
      }
    };

    const timer = window.setTimeout(() => {
      void startScanner();
    }, 100);

    return () => {
      active = false;
      window.clearTimeout(timer);
      const instance = scannerRef.current;
      scannerRef.current = null;
      if (instance) {
        instance
          .stop()
          .then(() => instance.clear())
          .catch(() => {
            // Safe cleanup when camera failed to initialize
          });
      }
    };
  }, [isOpen, containerId, onDetected, onClose]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
    >
      <div className="bg-white border border-slate-200 rounded-xl max-w-md w-full overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
          <div className="flex items-center gap-2.5">
            <Camera className="w-5 h-5 text-orange-600" />
            <div>
              <h3 className="text-base font-semibold text-slate-900">{title}</h3>
              <p className="text-xs text-slate-500">{subtitle}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 text-slate-500 hover:text-slate-900 rounded-lg hover:bg-slate-100 transition-colors cursor-pointer"
            aria-label="Tutup kamera"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5">
          <div
            id={containerId}
            className="w-full min-h-[240px] bg-slate-950 rounded-lg overflow-hidden flex items-center justify-center"
          />
          {cameraError && (
            <div className="mt-3 p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">
              {cameraError}
            </div>
          )}
          <p className="mt-3 text-xs text-slate-500 text-center">
            Arahkan kamera HP/tablet ke barcode 1D produk atau resi paket.
          </p>
        </div>
      </div>
    </div>
  );
}
