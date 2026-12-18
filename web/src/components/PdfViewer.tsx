import { type FormEvent, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist'
import { AlertCircle, Download, ExternalLink, Loader2, Lock, RefreshCw, X, ZoomIn, ZoomOut } from 'lucide-react'
import { api } from '../lib/api'
import { loadPdfjs, PDFJS_RESOURCE_OPTIONS } from '../lib/pdfjs'

interface PdfViewerProps {
  url: string
  title: string
  onClose: () => void
  onDownload?: () => void
}

type LoadState =
  | { status: 'loading' }
  | { status: 'password'; incorrect: boolean }
  | { status: 'ready'; doc: PDFDocumentProxy; baseWidth: number; baseHeight: number }
  | { status: 'error'; message: string }

const MIN_SCALE = 0.25
const MAX_SCALE = 5
const ZOOM_STEP = 1.25
// Zoom is relative to each page's fit, including mixed portrait/landscape PDFs.
const PAGE_GUTTER = 32

function fitPage(width: number, height: number, area: { width: number; height: number }) {
  return Math.min(area.width / width, area.height / height)
}

// iOS Safari refuses canvases above ~16.7M pixels; stay below that.
const MAX_CANVAS_PIXELS = 16_000_000
// Decrypting a range starts at a 64 KiB chunk boundary on the server, so fewer
// larger ranges are cheaper than pdf.js' 64 KiB default.
const RANGE_CHUNK_SIZE = 256 * 1024

function clampScale(scale: number) {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale))
}

function describeLoadError(err: unknown): string {
  const name = err instanceof Error ? err.name : ''
  const status = (err as { status?: number } | null)?.status
  if (name === 'InvalidPDFException') return '文件已损坏或不是有效的 PDF'
  if (status === 401 || status === 403) return '会话已失效，请重新登录'
  if (status === 404) return '文件不存在或已被删除'
  if (typeof status === 'number' && status > 0) return `加载失败（HTTP ${status}）`
  if (name === 'ChunkLoadError' || (err instanceof TypeError && /import|module/i.test(err.message))) {
    return 'PDF 组件加载失败，请检查网络后重试'
  }
  return '无法加载此 PDF'
}

function releaseCanvases(holder: HTMLElement | null) {
  if (!holder) return
  // Zeroing the backing store frees GPU/canvas memory immediately on WebKit,
  // which otherwise keeps detached canvases alive until GC.
  holder.querySelectorAll('canvas').forEach((canvas) => {
    canvas.width = 0
    canvas.height = 0
  })
  holder.replaceChildren()
}

export default function PdfViewer({ url, title, onClose, onDownload }: PdfViewerProps) {
  const [state, setState] = useState<LoadState>({ status: 'loading' })
  const [retryNonce, setRetryNonce] = useState(0)
  const [zoom, setZoom] = useState(1)
  const [area, setArea] = useState({ width: 0, height: 0 })
  const [currentPage, setCurrentPage] = useState(1)
  const [pageDraft, setPageDraft] = useState('')
  const [password, setPassword] = useState('')
  const passwordCallbackRef = useRef<((password: string) => void) | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null)
  const pageElementsRef = useRef(new Map<number, HTMLElement>())
  const pageObserverRef = useRef<IntersectionObserver | null>(null)
  const scrollAnchorRef = useRef<number | null>(null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const titleId = useId()

  // Load the document. The loading task owns the worker-side document; its
  // destroy() aborts in-flight range requests and frees every page.
  useEffect(() => {
    let cancelled = false
    let task: PDFDocumentLoadingTask | null = null

    loadPdfjs()
      .then((pdfjs) => {
        if (cancelled) return null
        task = pdfjs.getDocument({
          url,
          httpHeaders: api.getAuthHeaders(),
          rangeChunkSize: RANGE_CHUNK_SIZE,
          // Only fetch the byte ranges needed for visible pages instead of
          // streaming (and decrypting) the whole file up front.
          disableStream: true,
          disableAutoFetch: true,
          enableXfa: false,
          ...PDFJS_RESOURCE_OPTIONS,
        })
        task.onPassword = (update: (password: string) => void, reason: number) => {
          if (cancelled) return
          passwordCallbackRef.current = update
          setState({ status: 'password', incorrect: reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD })
        }
        return task.promise
      })
      .then(async (doc) => {
        if (!doc || cancelled) return
        const firstPage = await doc.getPage(1)
        const viewport = firstPage.getViewport({ scale: 1 })
        if (cancelled) return
        setState({ status: 'ready', doc, baseWidth: viewport.width, baseHeight: viewport.height })
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setState({ status: 'error', message: describeLoadError(err) })
      })

    return () => {
      cancelled = true
      passwordCallbackRef.current = null
      void task?.destroy()
    }
  }, [url, retryNonce])

  // Modal behaviour: lock page scroll, Escape closes, focus is restored.
  useEffect(() => {
    const previousActiveElement = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    closeButtonRef.current?.focus()

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      document.body.style.overflow = previousOverflow
      if (previousActiveElement?.isConnected) previousActiveElement.focus()
    }
  }, [onClose])

  const setScrollContainer = useCallback((node: HTMLDivElement | null) => {
    scrollRef.current = node
    setScrollRoot(node)
  }, [])

  useEffect(() => {
    if (!scrollRoot) return
    const observer = new ResizeObserver(() => {
      const width = Math.max(1, scrollRoot.clientWidth - PAGE_GUTTER)
      const height = Math.max(1, scrollRoot.clientHeight - PAGE_GUTTER)
      setArea(prev => prev.width === width && prev.height === height ? prev : { width, height })
    })
    observer.observe(scrollRoot)
    return () => observer.disconnect()
  }, [scrollRoot])

  // Track the page crossing the vertical middle of the viewport.
  useEffect(() => {
    if (!scrollRoot) return
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          const page = Number((entry.target as HTMLElement).dataset.page)
          if (page > 0) setCurrentPage(page)
        }
      }
    }, { root: scrollRoot, rootMargin: '-50% 0px -50% 0px', threshold: 0 })
    pageObserverRef.current = observer
    pageElementsRef.current.forEach((element) => observer.observe(element))
    return () => {
      observer.disconnect()
      pageObserverRef.current = null
    }
  }, [scrollRoot])

  const registerPage = useCallback((pageNumber: number, element: HTMLElement | null) => {
    const previous = pageElementsRef.current.get(pageNumber)
    if (previous && previous !== element) pageObserverRef.current?.unobserve(previous)
    if (element) {
      pageElementsRef.current.set(pageNumber, element)
      pageObserverRef.current?.observe(element)
    } else {
      pageElementsRef.current.delete(pageNumber)
    }
  }, [])

  const ready = state.status === 'ready' ? state : null
  // Keep the reading position stable while zooming.
  useLayoutEffect(() => {
    const container = scrollRef.current
    const anchor = scrollAnchorRef.current
    if (!container || anchor === null) return
    scrollAnchorRef.current = null
    container.scrollTop = anchor * container.scrollHeight
  }, [zoom])

  function changeZoom(next: number) {
    const container = scrollRef.current
    if (container && container.scrollHeight > 0) {
      scrollAnchorRef.current = container.scrollTop / container.scrollHeight
    }
    setZoom(clampScale(next))
  }

  function goToPage(page: number) {
    if (!ready) return
    const target = Math.min(ready.doc.numPages, Math.max(1, Math.round(page)))
    pageElementsRef.current.get(target)?.scrollIntoView({ block: 'start' })
    setCurrentPage(target)
  }

  function submitPassword(event: FormEvent) {
    event.preventDefault()
    const update = passwordCallbackRef.current
    if (!update) return
    passwordCallbackRef.current = null
    setState({ status: 'loading' })
    update(password)
    setPassword('')
  }

  function retry() {
    setState({ status: 'loading' })
    setRetryNonce((value) => value + 1)
  }

  const iconButton = 'player-icon-button p-2 text-gray-400 transition-colors disabled:opacity-40 disabled:pointer-events-none'

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      className="player-modal fixed inset-0 z-50 flex flex-col bg-gray-950/95"
    >
      <div className="player-modal__header flex flex-wrap items-center gap-2 border-b border-gray-800 flex-shrink-0">
        <h3 id={titleId} className="min-w-0 flex-1 truncate text-white font-medium">{title}</h3>
        <div className="flex max-w-full items-center gap-1 max-sm:w-full max-sm:justify-between max-sm:gap-0 max-sm:[&_.player-icon-button]:px-1">
          {ready && (
            <>
              <form
                className="flex items-center gap-1 text-sm text-gray-400"
                onSubmit={(event) => {
                  event.preventDefault()
                  const page = Number(pageDraft)
                  if (Number.isFinite(page) && pageDraft !== '') goToPage(page)
                  setPageDraft('')
                }}
              >
                <input
                  value={pageDraft === '' ? String(currentPage) : pageDraft}
                  onChange={(event) => setPageDraft(event.target.value.replace(/\D/g, ''))}
                  onFocus={(event) => event.target.select()}
                  onBlur={() => setPageDraft('')}
                  inputMode="numeric"
                  aria-label="跳转到页"
                  className="w-12 rounded border border-gray-800 bg-gray-900 px-1.5 py-1 text-center text-gray-200 outline-none focus:border-gray-600"
                />
                <span className="whitespace-nowrap">/ {ready.doc.numPages}</span>
              </form>
              <div className="mx-1 h-5 w-px bg-gray-800" />
              <button type="button" className={iconButton} onClick={() => changeZoom(zoom / ZOOM_STEP)} disabled={zoom <= MIN_SCALE} aria-label="缩小" title="缩小">
                <ZoomOut className="w-5 h-5" />
              </button>
              <button
                type="button"
                className="player-icon-button min-w-14 px-1 py-2 text-sm text-gray-300 tabular-nums"
                onClick={() => changeZoom(1)}
                title="适应屏幕"
              >
                {Math.round(zoom * 100)}%
              </button>
              <button type="button" className={iconButton} onClick={() => changeZoom(zoom * ZOOM_STEP)} disabled={zoom >= MAX_SCALE} aria-label="放大" title="放大">
                <ZoomIn className="w-5 h-5" />
              </button>
              <div className="mx-1 h-5 w-px bg-gray-800" />
            </>
          )}
          <a href={url} target="_blank" rel="noopener noreferrer" className={iconButton} aria-label="在新标签页打开" title="在新标签页打开">
            <ExternalLink className="w-5 h-5" />
          </a>
          {onDownload && (
            <button type="button" className={iconButton} onClick={onDownload} aria-label="下载" title="下载">
              <Download className="w-5 h-5" />
            </button>
          )}
          <button ref={closeButtonRef} type="button" onClick={onClose} className={iconButton} aria-label="关闭预览" title="关闭预览">
            <X className="w-6 h-6" />
          </button>
        </div>
      </div>

      <div ref={setScrollContainer} className="min-h-0 flex-1 overflow-auto overscroll-contain">
        {state.status === 'loading' && (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-gray-400">
            <Loader2 className="w-6 h-6 animate-spin" />
            <span className="text-sm">正在加载 PDF...</span>
          </div>
        )}

        {state.status === 'error' && (
          <div role="alert" className="flex h-full flex-col items-center justify-center gap-3 px-4 text-center text-sm text-red-300">
            <AlertCircle className="w-6 h-6" />
            <span>{state.message}</span>
            <button
              type="button"
              onClick={retry}
              className="inline-flex items-center gap-1 rounded border border-red-400/40 px-2 py-1 text-red-200 hover:bg-red-400/10"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              重试
            </button>
          </div>
        )}

        {state.status === 'password' && (
          <form onSubmit={submitPassword} className="mx-auto flex h-full max-w-xs flex-col items-center justify-center gap-3 px-4">
            <Lock className="w-6 h-6 text-gray-400" />
            <p className="text-sm text-gray-300">{state.incorrect ? '密码错误，请重新输入' : '此 PDF 受密码保护'}</p>
            <input
              type="password"
              autoFocus
              autoComplete="off"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              className="w-full rounded-lg border border-gray-800 bg-gray-900 px-3 py-2 text-sm text-white outline-none focus:border-gray-600"
              placeholder="输入 PDF 密码"
            />
            <button type="submit" className="w-full rounded-lg bg-blue-600 py-2 text-sm text-white hover:bg-blue-500">打开</button>
          </form>
        )}

        {ready && area.width > 0 && (
          <div className="flex w-max min-w-full flex-col items-center gap-3 p-[16px]">
            {Array.from({ length: ready.doc.numPages }, (_, index) => (
              <PdfPage
                key={index + 1}
                doc={ready.doc}
                pageNumber={index + 1}
                area={area}
                zoom={zoom}
                fallbackWidth={ready.baseWidth}
                fallbackHeight={ready.baseHeight}
                root={scrollRoot}
                register={registerPage}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

function PdfPage({ doc, pageNumber, area, zoom, fallbackWidth, fallbackHeight, root, register }: {
  doc: PDFDocumentProxy
  pageNumber: number
  area: { width: number; height: number }
  zoom: number
  fallbackWidth: number
  fallbackHeight: number
  root: HTMLElement | null
  register: (pageNumber: number, element: HTMLElement | null) => void
}) {
  const wrapperRef = useRef<HTMLDivElement | null>(null)
  const holderRef = useRef<HTMLDivElement>(null)
  const pageRef = useRef<PDFPageProxy | null>(null)
  const [visible, setVisible] = useState(pageNumber === 1)
  const [size, setSize] = useState<{ width: number; height: number } | null>(null)
  const [failed, setFailed] = useState(false)

  const pageWidth = size?.width ?? fallbackWidth
  const pageHeight = size?.height ?? fallbackHeight
  const scale = fitPage(pageWidth, pageHeight, area) * zoom

  const setWrapper = useCallback((node: HTMLDivElement | null) => {
    wrapperRef.current = node
    register(pageNumber, node)
  }, [pageNumber, register])

  // Only pages near the viewport keep a rendered canvas; a long document
  // would otherwise hold one full-resolution bitmap per page.
  useEffect(() => {
    const element = wrapperRef.current
    if (!element || !root) return
    const observer = new IntersectionObserver((entries) => {
      setVisible(Boolean(entries[0]?.isIntersecting))
    }, { root, rootMargin: '150% 0px' })
    observer.observe(element)
    return () => observer.disconnect()
  }, [root])

  useEffect(() => {
    const holder = holderRef.current
    if (!visible) return

    let cancelled = false
    let renderTask: RenderTask | null = null
    const canvas = document.createElement('canvas')
    canvas.className = 'block h-full w-full'

    doc.getPage(pageNumber)
      .then((loadedPage) => {
        if (cancelled) return
        pageRef.current = loadedPage
        const base = loadedPage.getViewport({ scale: 1 })
        setSize((prev) => (prev && prev.width === base.width && prev.height === base.height ? prev : { width: base.width, height: base.height }))

        const viewport = loadedPage.getViewport({ scale: fitPage(base.width, base.height, area) * zoom })
        let outputScale = Math.min(window.devicePixelRatio || 1, 2)
        const cssPixels = viewport.width * viewport.height
        if (cssPixels * outputScale * outputScale > MAX_CANVAS_PIXELS) {
          outputScale = Math.sqrt(MAX_CANVAS_PIXELS / cssPixels)
        }
        canvas.width = Math.max(1, Math.floor(viewport.width * outputScale))
        canvas.height = Math.max(1, Math.floor(viewport.height * outputScale))

        renderTask = loadedPage.render({
          canvas,
          viewport,
          transform: outputScale === 1 ? undefined : [outputScale, 0, 0, outputScale, 0, 0],
        })
        return renderTask.promise.finally(() => { renderTask = null })
      })
      .then(() => {
        if (cancelled || !holder) return
        // Swap in the finished bitmap so zooming never flashes a blank page;
        // the previous canvas is stretched by CSS until this point.
        releaseCanvases(holder)
        holder.appendChild(canvas)
        setFailed(false)
      })
      .catch((err: unknown) => {
        if (cancelled || (err instanceof Error && err.name === 'RenderingCancelledException')) return
        setFailed(true)
      })

    return () => {
      cancelled = true
      renderTask?.cancel()
      if (canvas.parentNode !== holder) {
        canvas.width = 0
        canvas.height = 0
      }
    }
  }, [visible, doc, pageNumber, area, zoom])

  useEffect(() => {
    const holder = holderRef.current
    // Keep decoded images available across resize/zoom renders.
    return () => {
      pageRef.current?.cleanup()
      pageRef.current = null
      releaseCanvases(holder)
    }
  }, [visible, doc, pageNumber])

  const width = pageWidth * scale
  const height = pageHeight * scale

  return (
    <div
      ref={setWrapper}
      data-page={pageNumber}
      className="relative flex-shrink-0 bg-white shadow-lg shadow-black/40"
      style={{ width, height }}
    >
      <div ref={holderRef} className="peer absolute inset-0" />
      {visible && !failed && (
        <Loader2 aria-label="正在渲染" className="absolute inset-0 m-auto hidden h-6 w-6 animate-spin text-gray-400 peer-empty:block" />
      )}
      {failed && (
        <div className="absolute inset-0 flex items-center justify-center bg-gray-100 text-sm text-gray-500">
          第 {pageNumber} 页渲染失败
        </div>
      )}
      <span className="sr-only">第 {pageNumber} 页</span>
    </div>
  )
}
