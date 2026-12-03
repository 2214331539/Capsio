import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { t } from '../i18n';

export type CapturedPdfRegion = {
  page: number;
  base64: string;
};

/**
 * Crosshair drag-to-capture overlay over a PDF reader viewport.
 * Crops the selected region directly from the rendered HiDPI PDF.js canvas.
 */
export function PdfRegionCapture({
  scrollRef,
  onCapture,
  onCancel,
}: {
  scrollRef: React.RefObject<HTMLDivElement | null>;
  onCapture(region: CapturedPdfRegion): void;
  onCancel(): void;
}) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<{
    startX: number;
    startY: number;
    curX: number;
    curY: number;
  } | null>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);

  function finish(box: { startX: number; startY: number; curX: number; curY: number }) {
    const host = scrollRef.current;
    const overlay = overlayRef.current;
    if (!host || !overlay) {
      onCancel();
      return;
    }
    const oRect = overlay.getBoundingClientRect();
    const left = Math.min(box.startX, box.curX) + oRect.left;
    const top = Math.min(box.startY, box.curY) + oRect.top;
    const right = Math.max(box.startX, box.curX) + oRect.left;
    const bottom = Math.max(box.startY, box.curY) + oRect.top;
    if (right - left < 16 || bottom - top < 16) {
      onCancel();
      return;
    }

    let best: {
      area: number;
      page: number;
      canvas: HTMLCanvasElement;
      ix1: number;
      iy1: number;
      ix2: number;
      iy2: number;
      cRect: DOMRect;
    } | null = null;
    for (const pageNode of host.querySelectorAll<HTMLElement>('[data-pdf-page]')) {
      const canvas = pageNode.querySelector<HTMLCanvasElement>('canvas');
      if (!canvas || !canvas.width || !canvas.height) continue;
      const cRect = canvas.getBoundingClientRect();
      const ix1 = Math.max(left, cRect.left);
      const iy1 = Math.max(top, cRect.top);
      const ix2 = Math.min(right, cRect.right);
      const iy2 = Math.min(bottom, cRect.bottom);
      const area = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
      if (area > (best?.area ?? 0)) {
        best = {
          area,
          page: Number(pageNode.dataset.pdfPage) || 1,
          canvas,
          ix1,
          iy1,
          ix2,
          iy2,
          cRect,
        };
      }
    }
    if (!best || best.area < 256 || !best.cRect.width || !best.cRect.height) {
      onCancel();
      return;
    }
    const scaleX = best.canvas.width / best.cRect.width;
    const scaleY = best.canvas.height / best.cRect.height;
    const sx = Math.max(0, Math.floor((best.ix1 - best.cRect.left) * scaleX));
    const sy = Math.max(0, Math.floor((best.iy1 - best.cRect.top) * scaleY));
    const sw = Math.max(
      1,
      Math.min(best.canvas.width - sx, Math.ceil((best.ix2 - best.ix1) * scaleX)),
    );
    const sh = Math.max(
      1,
      Math.min(best.canvas.height - sy, Math.ceil((best.iy2 - best.iy1) * scaleY)),
    );

    const out = overlay.ownerDocument.createElement('canvas');
    out.width = sw;
    out.height = sh;
    const ctx = out.getContext('2d');
    if (!ctx) {
      onCancel();
      return;
    }
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, sw, sh);
    ctx.drawImage(best.canvas, sx, sy, sw, sh, 0, 0, sw, sh);
    const dataUrl = out.toDataURL('image/png');
    const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
    if (!base64) {
      onCancel();
      return;
    }
    onCapture({ page: best.page, base64 });
  }

  function handleDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    event.currentTarget.setPointerCapture(event.pointerId);
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    setDrag({ startX: x, startY: y, curX: x, curY: y });
  }

  function handleMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (!drag) return;
    const rect = event.currentTarget.getBoundingClientRect();
    setDrag({
      ...drag,
      curX: Math.max(0, Math.min(rect.width, event.clientX - rect.left)),
      curY: Math.max(0, Math.min(rect.height, event.clientY - rect.top)),
    });
  }

  function handleUp(event: ReactPointerEvent<HTMLDivElement>) {
    if (!drag) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
    const finalDrag = drag;
    setDrag(null);
    finish(finalDrag);
  }

  const boxStyle = drag
    ? {
        left: Math.min(drag.startX, drag.curX),
        top: Math.min(drag.startY, drag.curY),
        width: Math.abs(drag.curX - drag.startX),
        height: Math.abs(drag.curY - drag.startY),
      }
    : undefined;

  return (
    <div
      ref={overlayRef}
      className="pdf-capture-overlay"
      role="application"
      aria-label={t('框选论文图表或公式截图提问，按 Esc 取消')}
      onPointerDown={handleDown}
      onPointerMove={handleMove}
      onPointerUp={handleUp}
      onPointerCancel={() => {
        setDrag(null);
        onCancel();
      }}
    >
      <div className="pdf-capture-banner">{t('拖动框选图表或公式发送给 AI · Esc 取消')}</div>
      {boxStyle ? <div className="pdf-capture-rect" style={boxStyle} /> : null}
    </div>
  );
}
