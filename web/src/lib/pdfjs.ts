// pdf.js is ~1 MB plus a worker, so it is only fetched the first time a PDF
// is opened. The legacy build keeps older iOS/Android WebViews working.
type PdfjsModule = typeof import('pdfjs-dist/legacy/build/pdf.mjs')

let pdfjsPromise: Promise<PdfjsModule> | null = null

export function loadPdfjs(): Promise<PdfjsModule> {
  pdfjsPromise ??= Promise.all([
    import('pdfjs-dist/legacy/build/pdf.mjs'),
    import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'),
  ])
    .then(([pdfjs, worker]) => {
      pdfjs.GlobalWorkerOptions.workerSrc = worker.default
      return pdfjs
    })
    .catch((err: unknown) => {
      // Allow a later open to retry after a transient chunk-load failure.
      pdfjsPromise = null
      throw err
    })
  return pdfjsPromise
}

// Served by the Vite plugin in vite.config.ts (dev) / copied into dist.
const PDFJS_ASSET_BASE = '/assets/pdfjs/'

export const PDFJS_RESOURCE_OPTIONS = {
  cMapUrl: `${PDFJS_ASSET_BASE}cmaps/`,
  cMapPacked: true,
  standardFontDataUrl: `${PDFJS_ASSET_BASE}standard_fonts/`,
  wasmUrl: `${PDFJS_ASSET_BASE}wasm/`,
  iccUrl: `${PDFJS_ASSET_BASE}iccs/`,
} as const
