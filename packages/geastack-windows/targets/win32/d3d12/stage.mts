import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { streamlineLibraries } from './streamline-build.mts'

// The standalone host searches beside its executable before the build tree.
// Stage only redistributable runtime files, leaving the compiler and inputs behind.
export function stageRuntime(destination: string, runtime: string): void {
  mkdirSync(destination, { recursive: true })
  function copy(root: string, name: string): void {
    const source = resolve(root, name), target = resolve(destination, name)
    if (source !== target) copyFileSync(source, target)
  }
  for (const name of ['gea-d3d12.dll', 'gea-shaders.dll', 'dxcompiler.dll', 'dxil.dll']) copy(runtime, name)
  const optional = ['gea-wgsl.dll', ...streamlineLibraries, 'streamline-license.txt',
    'streamline-3rd-party-licenses.md', 'nvngx_dlss.license.txt', 'reflex.license.txt']
  for (const name of optional) if (existsSync(join(runtime, name))) copy(runtime, name)
}
