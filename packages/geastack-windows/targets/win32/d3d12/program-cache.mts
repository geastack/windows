import { toString } from 'node:ffi'
import { resolve } from 'node:path'
import { loadNative } from './native-abi.mts'
import type { CompiledProgram } from './shaders.mts'

export function openProgramCache(directory: string, cache: string) {
  process.env.GEA_D3D12_DXC = '1'
  process.env.GEA_D3D12_CACHE = resolve(cache)
  const api = loadNative(directory)
  if (!api.dxInit(0n, 64, 64, 1)) throw new Error('Direct3D 12: ' + toString(api.dxError()))
  return {
    compile(id: number, program: CompiledProgram, layout?: string): string | null {
      const ok = program.gs ? api.dxPointProgram(id, program.vs, program.ps, program.gs) : api.dxProgram(id, program.vs, program.ps)
      if (!ok) return 'DXIL compilation failed: ' + toString(api.dxError())
      try {
        if (layout && !api.dxProgramFeedback(id, layout)) return 'Stream output layout refused: ' + toString(api.dxError())
        return null
      } finally {
        api.dxDeleteProgram(id)
      }
    },
    close() { api.dxClose() }
  }
}
