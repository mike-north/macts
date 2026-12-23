import { cpSync, mkdirSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { defineConfig } from 'tsup'

/**
 * Copy every `manifests/<app>/app.yaml` from the repo into `dist/manifests/`
 * so `macts capabilities search/inspect` and the MCP capability-discovery tool
 * work from an npm install, where the repo's manifests directory is absent.
 * Only `app.yaml` is needed to build the capability registry.
 */
function bundleManifests(): void {
  const source = join(import.meta.dirname, '..', '..', 'manifests')
  const target = join(import.meta.dirname, 'dist', 'manifests')
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const manifest = join(source, entry.name, 'app.yaml')
    if (entry.isDirectory() && existsSync(manifest)) {
      mkdirSync(join(target, entry.name), { recursive: true })
      cpSync(manifest, join(target, entry.name, 'app.yaml'))
    }
  }
}

export default defineConfig({
  entry: ['src/index.ts', 'src/bin.ts'],
  format: ['esm'],
  dts: true,
  clean: true,
  sourcemap: true,
  onSuccess: async () => {
    bundleManifests()
  },
})
