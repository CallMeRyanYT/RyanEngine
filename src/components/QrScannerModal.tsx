import React, { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';
import { Camera, X } from 'lucide-react';

interface QrScannerModalProps {
  open: boolean;
  onClose: () => void;
  onScan: (wsUrl: string) => void;
}

export const QrScannerModal: React.FC<QrScannerModalProps> = ({ open, onClose, onScan }) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;

    let stopped = false;
    let stream: MediaStream | null = null;
    let rafId = 0;

    async function startCamera() {
      setError(null);
      if (!navigator.mediaDevices?.getUserMedia) {
        setError('Camera access is not available in this WebView. Enter the ws:// LAN IP manually.');
        return;
      }

      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'environment' },
          audio: false,
        });
        if (stopped) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        await video.play();

        const scanLoop = () => {
          if (stopped) return;
          const v = videoRef.current;
          const c = canvasRef.current;
          if (v && c && v.readyState === v.HAVE_ENOUGH_DATA && v.videoWidth > 0) {
            c.width = v.videoWidth;
            c.height = v.videoHeight;
            const ctx = c.getContext('2d', { willReadFrequently: true });
            if (ctx) {
              ctx.drawImage(v, 0, 0, c.width, c.height);
              const imgData = ctx.getImageData(0, 0, c.width, c.height);
              const code = jsQR(imgData.data, imgData.width, imgData.height);
              if (code?.data) {
                const trimmed = code.data.trim();
                if (trimmed.startsWith('ws://') || trimmed.startsWith('wss://')) {
                  stopped = true;
                  onScan(trimmed);
                  onClose();
                  return;
                }
              }
            }
          }
          rafId = requestAnimationFrame(scanLoop);
        };

        rafId = requestAnimationFrame(scanLoop);
      } catch (err) {
        setError(
          err instanceof Error
            ? `Camera unavailable (${err.message}). Type the LAN ws:// IP manually.`
            : 'Camera permission denied. Type the LAN ws:// IP manually.'
        );
      }
    }

    void startCamera();

    return () => {
      stopped = true;
      cancelAnimationFrame(rafId);
      if (stream) {
        stream.getTracks().forEach((t) => t.stop());
      }
    };
  }, [open, onClose, onScan]);

  if (!open) return null;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card qr-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div className="modal-title-group">
            <Camera size={18} className="text-emerald" />
            <h3>Scan Relay QR Code</h3>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close scanner">
            <X size={18} />
          </button>
        </div>

        <p className="modal-hint">
          Point your camera at the terminal QR code printed by <code>relay/server</code> (
          <code>ws://&lt;LAN-IP&gt;:8765</code>).
        </p>

        {error ? (
          <div className="alert-box is-warn">{error}</div>
        ) : (
          <div className="qr-viewport">
            <video ref={videoRef} playsInline muted className="qr-video" />
            <div className="qr-reticle" />
            <canvas ref={canvasRef} style={{ display: 'none' }} />
          </div>
        )}
      </div>
    </div>
  );
};
