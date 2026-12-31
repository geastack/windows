// Persistent node builds (the WebGPU port's Renderer.geaSetNodeBuildStorage()) in the native cache folder, beside
// the WGSL translations, DXIL and pipeline state of webgpu-cache.mts and shader-cache.inl. An entry is
// <sha256 of the key>.geanb holding {"key", "value"}: written to a temp file, then renamed over the entry, so a
// reader never sees half of one. An unreadable or mismatched entry is a miss.
import {createHash} from 'node:crypto'
import {readdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {resolve} from 'node:path'

/** The storage interface the port's GeaNodeBuildCache reads (structurally GeaNodeBuildStorage). */
export interface NodeBuildFileStorage {
  read(key: string): string | null
  write(key: string, value: string): void
  /** Removes this storage's own entries (*.geanb), nothing else in the folder. */
  clear(): void
  /** The number of entries on disk. */
  size(): number
}

export function createNodeBuildStorage(directory: string): NodeBuildFileStorage {
  let serial = 0
  const path = (key: string): string => resolve(directory, createHash('sha256').update(key).digest('hex') + '.geanb')
  const entries = (): string[] => {
    try { return readdirSync(directory).filter((name) => name.endsWith('.geanb')) } catch { return [] }
  }
  return {
    read(key) {
      try {
        const raw: unknown = JSON.parse(readFileSync(path(key), 'utf8'))
        if (typeof raw !== 'object' || raw === null || !('key' in raw) || !('value' in raw)) return null
        if (raw.key !== key || typeof raw.value !== 'string') return null
        return raw.value
      } catch {
        return null
      }
    },
    write(key, value) {
      const file = path(key)
      const temp = file + '.' + process.pid + '.' + serial++ + '.' + Date.now() + '.tmp'
      try {
        writeFileSync(temp, JSON.stringify({key, value}), {flag: 'wx'})
        renameSync(temp, file)
      } catch {
        try { rmSync(temp, {force: true}) } catch {}
      }
    },
    clear() {
      for (const name of entries()) rmSync(resolve(directory, name), {force: true})
    },
    size() {
      return entries().length
    }
  }
}
