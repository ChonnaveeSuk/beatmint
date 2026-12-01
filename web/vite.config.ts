import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import react from '@vitejs/plugin-react'
import type { Plugin } from 'vite'
import { defineConfig } from 'vitest/config'

function listFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? listFiles(path) : [path]
  })
}

/** Writes dist/sw.js with the list of every built file, so the app works offline after one visit. */
function offlineServiceWorker(): Plugin {
  let outDir = 'dist'
  return {
    name: 'beatmint-offline-sw',
    apply: 'build',
    configResolved(config) {
      outDir = join(config.root, config.build.outDir)
    },
    closeBundle() {
      const template = readFileSync(join(outDir, 'sw-template.js'), 'utf8')
      rmSync(join(outDir, 'sw-template.js'))
      const files = listFiles(outDir)
        .map((path) => `/${relative(outDir, path).split('\\').join('/')}`)
        // .woff is only a fallback for browsers too old to have service workers.
        .filter((path) => path !== '/sw.js' && !path.endsWith('.woff'))
        .sort()
      const hash = createHash('sha256')
      for (const path of files) hash.update(path).update(readFileSync(join(outDir, path)))
      const version = hash.digest('hex').slice(0, 12)
      writeFileSync(
        join(outDir, 'sw.js'),
        template.replace('__VERSION__', version).replace('__PRECACHE__', JSON.stringify(files)),
      )
    },
  }
}

const apiProxy = {
  '/api': `http://localhost:${process.env.PORT ?? 8787}`,
  // Lets phones on the same Wi-Fi use a chain that only listens on this machine (local anvil).
  '/rpc': { target: process.env.RPC_URL ?? 'http://127.0.0.1:8545', rewrite: () => '/' },
}

export default defineConfig({
  plugins: [react(), offlineServiceWorker()],
  test: { environment: 'node' },
  server: { proxy: apiProxy },
  // `just preview` (the demo-day build) must reach the server too.
  preview: { proxy: apiProxy },
})
