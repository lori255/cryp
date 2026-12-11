import { cpSync, createReadStream, existsSync, statSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// pdf.js loads CJK character maps, the 14 standard fonts, ICC profiles and
// image-decoder wasm at runtime. They are served under /assets so the Go
// server's existing static route covers them without any new route.
const PDFJS_ASSET_DIRS = ['cmaps', 'standard_fonts', 'wasm', 'iccs']
const PDFJS_PUBLIC_PREFIX = '/assets/pdfjs/'
const pdfjsRoot = resolve(fileURLToPath(new URL('.', import.meta.url)), 'node_modules/pdfjs-dist')

const PDFJS_MIME: Record<string, string> = {
  '.wasm': 'application/wasm',
  '.js': 'text/javascript',
}

function pdfjsAssets(): Plugin {
  let outDir = 'dist'
  return {
    name: 'cryp-pdfjs-assets',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = req.url?.split('?')[0] ?? ''
        if (!pathname.startsWith(PDFJS_PUBLIC_PREFIX)) return next()
        const relative = decodeURIComponent(pathname.slice(PDFJS_PUBLIC_PREFIX.length))
        const file = resolve(pdfjsRoot, relative)
        const topDir = relative.split('/')[0]
        if (!file.startsWith(pdfjsRoot + sep) || !PDFJS_ASSET_DIRS.includes(topDir) || !existsSync(file) || !statSync(file).isFile()) {
          res.statusCode = 404
          res.end()
          return
        }
        const ext = file.slice(file.lastIndexOf('.'))
        res.setHeader('Content-Type', PDFJS_MIME[ext] ?? 'application/octet-stream')
        createReadStream(file).pipe(res)
      })
    },
    writeBundle() {
      for (const dir of PDFJS_ASSET_DIRS) {
        cpSync(resolve(pdfjsRoot, dir), resolve(outDir, 'assets/pdfjs', dir), { recursive: true })
      }
    },
  }
}

export default defineConfig({
  plugins: [react(), tailwindcss(), pdfjsAssets()],
  server: {
    proxy: {
      '/api': 'http://localhost:9527',
    },
  },
})
