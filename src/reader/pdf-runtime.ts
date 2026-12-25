import {
  getDocument,
  GlobalWorkerOptions,
  type PDFDocumentLoadingTask,
} from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';

let workerConfigured = false;

export function ensurePdfWorker() {
  if (!workerConfigured) {
    GlobalWorkerOptions.workerSrc = workerUrl;
    workerConfigured = true;
  }
}

/** Shared PDF.js document loader so desktop and mobile stay aligned on cMaps, fonts, and WASM. */
export function openPdfDocument(
  data: Uint8Array,
  { useSystemFonts = false }: { useSystemFonts?: boolean } = {},
): PDFDocumentLoadingTask {
  ensurePdfWorker();
  const base = `${import.meta.env.BASE_URL}pdfjs/`;
  return getDocument({
    data,
    useSystemFonts,
    cMapUrl: `${base}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${base}standard_fonts/`,
    wasmUrl: `${base}wasm/`,
    iccUrl: `${base}iccs/`,
  });
}
