// WebGPU namespace constants and error classes, as the spec defines them.
export const GPUBufferUsage = {
  MAP_READ: 0x0001, MAP_WRITE: 0x0002, COPY_SRC: 0x0004, COPY_DST: 0x0008, INDEX: 0x0010, VERTEX: 0x0020,
  UNIFORM: 0x0040, STORAGE: 0x0080, INDIRECT: 0x0100, QUERY_RESOLVE: 0x0200
} as const
export const GPUTextureUsage = {
  COPY_SRC: 0x01, COPY_DST: 0x02, TEXTURE_BINDING: 0x04, STORAGE_BINDING: 0x08, RENDER_ATTACHMENT: 0x10
} as const
export const GPUShaderStage = {VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4} as const
export const GPUMapMode = {READ: 0x0001, WRITE: 0x0002} as const
export const GPUColorWrite = {RED: 0x1, GREEN: 0x2, BLUE: 0x4, ALPHA: 0x8, ALL: 0xf} as const

export class GPUError {
  readonly message: string
  constructor(message: string) { this.message = message }
}
export class GPUValidationError extends GPUError {}
export class GPUOutOfMemoryError extends GPUError {}
export class GPUInternalError extends GPUError {}
export class GPUPipelineError extends Error {
  readonly reason: 'validation' | 'internal'
  constructor(message: string, options: {reason: 'validation' | 'internal'}) {
    super(message)
    this.name = 'GPUPipelineError'
    this.reason = options.reason
  }
}
export class GPUUncapturedErrorEvent extends Event {
  readonly error: GPUError
  constructor(type: string, init: {error: GPUError}) {
    super(type)
    this.error = init.error
  }
}

const globals = {
  GPUBufferUsage, GPUTextureUsage, GPUShaderStage, GPUMapMode, GPUColorWrite,
  GPUError, GPUValidationError, GPUOutOfMemoryError, GPUInternalError, GPUPipelineError, GPUUncapturedErrorEvent
}
/** Defines the WebGPU globals that are missing. Real ones are never replaced. */
export function installWebGPUGlobals(): void {
  for (const [name, value] of Object.entries(globals))
    if (!Object.hasOwn(globalThis, name)) Object.defineProperty(globalThis, name, {value, writable: true, configurable: true})
}
