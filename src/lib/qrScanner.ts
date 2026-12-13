import type { Html5Qrcode } from 'html5-qrcode';

/**
 * Safely stops and clears an Html5Qrcode instance on unmount/close.
 * Html5Qrcode.stop() throws synchronously when not actively scanning.
 */
export function safeStopQrScanner(instance: Html5Qrcode | null): void {
  if (!instance) return;
  try {
    if (instance.isScanning) {
      Promise.resolve(instance.stop())
        .then(() => {
          try {
            instance.clear();
          } catch {
            // Ignore cleanup errors after unmount
          }
        })
        .catch(() => {
          // Ignore async stop errors when camera failed to initialize
        });
      return;
    }
    instance.clear();
  } catch {
    // Ignore synchronous stop/clear errors when scanner is idle
  }
}
