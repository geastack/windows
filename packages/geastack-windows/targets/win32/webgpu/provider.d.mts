export const directory: string
export function webGPUProvider(core: string): {
  sources: string[]
  includeDirs: string[]
  libraries: string[]
  runtimeFiles: string[]
}
