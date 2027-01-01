import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const directory = fileURLToPath(new URL('.', import.meta.url))

export function webGPUProvider(core) {
  const vendor = resolve(process.env.GEA_WEBGPU_DIR || join(directory, 'vendor/wgpu-native'))
  const bridge = join(core, 'runtime/webgpu')
  return {
    name: 'WebGPU',
    sources: [join(bridge, 'webgpu_host.cpp')],
    includeDirs: [directory, bridge, join(vendor, 'include')],
    libraries: [join(vendor, 'lib/wgpu_native.dll.lib')],
    runtimeFiles: [join(vendor, 'lib/wgpu_native.dll')],
    systemLibraries: ['user32.lib'],
    defines: {},
    requires: {},
  }
}
