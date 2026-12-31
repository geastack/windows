import {copyFileSync,existsSync} from 'node:fs'
import {resolve} from 'node:path'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'

// gea-wgsl.dll: the WGSL front end (naga, desktop/d3d12/wgsl). Builds from
// the crates already in the local cargo registry; never downloads. Skipped
// with a note when no Rust toolchain is installed.
export function buildWgsl(out: string, work: string): boolean {
  const source = fileURLToPath(new URL('./wgsl/', import.meta.url))
  const target = resolve(work, 'wgsl')
  const cargo = spawnSync('cargo', ['build', '--offline', '--locked', '--release', '--target-dir', target],
    {cwd: source, stdio: 'inherit'})
  if (cargo.error || cargo.status !== 0) {
    if (cargo.error && !existsSync(resolve(out, 'gea-wgsl.dll'))) console.warn('gea-wgsl.dll not built: ' + cargo.error.message)
    else throw Error('cargo build of desktop/d3d12/wgsl failed')
    return false
  }
  copyFileSync(resolve(target, 'release', 'gea_wgsl.dll'), resolve(out, 'gea-wgsl.dll'))
  return true
}
