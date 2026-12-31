// The WGSL front end's results on disk, in the native cache folder where
// shader-cache.inl keeps DXIL and pipeline state (and trims all of them,
// least recently used first). An entry is <sha256>.wgsl holding
// {"key", "json"}: written to a temp file, then renamed over the entry, so
// a reader never sees half of one. An unreadable or mismatched entry is a
// miss, and the translation that follows rewrites it.
import {createHash} from 'node:crypto'
import {readFileSync, renameSync, rmSync, utimes, writeFileSync} from 'node:fs'
import {resolve} from 'node:path'

export interface WgslCache {
  /** The key of one translation: the front end build, shader model, override constants and source. */
  key(code: string, model: number, constants: string | undefined): string
  /** The front end's JSON stored under the key, or null. */
  read(key: string): string | null
  write(key: string, json: string): void
}

/** null when the folder is empty (caching off). `identity` names the front end build. */
export function createWgslCache(directory: string, identity: string): WgslCache | null {
  if (!directory) return null
  let serial = 0
  const path = (key: string): string => resolve(directory, key + '.wgsl')
  return {
    key(code, model, constants) {
      return createHash('sha256').update('gea-wgsl cache 1\0' + identity + '\0' + model + '\0' +
        (constants === undefined ? '-' : '=' + constants) + '\0').update(code).digest('hex')
    },
    read(key) {
      const file = path(key)
      try {
        const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
        if (typeof raw !== 'object' || raw === null || Reflect.get(raw, 'key') !== key) return null
        const json: unknown = Reflect.get(raw, 'json')
        if (typeof json !== 'string') return null
        // The LRU touch runs off the thread (a sync touch per hit cost ~150 ms of a
        // warm start); a read-only folder still serves hits.
        const now = new Date()
        utimes(file, now, now, () => {})
        return json
      } catch {
        return null
      }
    },
    write(key, json) {
      const file = path(key)
      const temp = file + '.' + process.pid + '.' + serial++ + '.' + Date.now() + '.tmp'
      try {
        writeFileSync(temp, JSON.stringify({key, json}), {flag: 'wx'})
        renameSync(temp, file)
      } catch {
        try { rmSync(temp, {force: true}) } catch {}
      }
    }
  }
}
