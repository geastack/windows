/// <reference lib="dom" />
import type {D3D12Context} from './context.mts'
import type {ActiveAttribute, ActiveUniform, UniformBlock} from './shaders.mts'

// The object the installers build: the public context with every member
// writable, since each installer contributes and wraps its own methods.
export type Writable<T> = {-readonly [K in keyof T]: T[K]}
export type Gl = Writable<D3D12Context> & {
  /** Non-standard upload from an element-like source (three's texElementImage2D path). */
  texElementImage2D(target: GLenum, level: GLint, internalformat: GLint, format: GLenum, type: GLenum, source: TexImageSource): void
}
/** WebGL2's numeric constants, as gea-webgl.json supplies them. */
export type GlConstants = {
  readonly [K in keyof WebGL2RenderingContext as WebGL2RenderingContext[K] extends number ? K : never]: WebGL2RenderingContext[K]
}

/** getParameter's state table, keyed by enum. */
export type GlValue = number | boolean | string | null | object
export type Values = Record<number, GlValue>
export function numberValue(values: Values, key: number): number {
  const value = values[key]
  return typeof value === 'number' ? value : 0
}

/** Rejects handles that this context did not create. */
export function own<T>(value: unknown, type: abstract new (...args: never[]) => T, what: string): T {
  if (!(value instanceof type)) throw TypeError('Expected a ' + what + ' created by this context')
  return value
}
export function ownOrNull<T>(value: unknown, type: abstract new (...args: never[]) => T, what: string): T | null {
  return value === null || value === undefined ? null : own(value, type, what)
}

export class GlBuffer {
  readonly id: number
  gpu = false
  size = 0
  usage = 0
  revision = 0
  /** CPU shadow, kept for every target but ARRAY_BUFFER. */
  data: Uint8Array | null = null
  gpuNewer = false
  pendingRead = false
  deleted = false
  constructor(id: number) { this.id = id }
}
export class GlVertexArray {
  element: GlBuffer | null = null
  readonly attrs = new Uint32Array(32 * 8)
  readonly pointer: bigint
  readonly saved = new Uint32Array(32)
  readonly enabled = new Uint8Array(32)
  constructor(ptr: (view: ArrayBufferView) => bigint) { this.pointer = ptr(this.attrs) }
}

export class GlImage {
  readonly id: number
  allocated = false
  deleted = false
  w = 0
  h = 0
  d = 0
  levels = 0
  internal = 0
  constructor(id: number) { this.id = id }
}
export class GlRenderbuffer extends GlImage {}
export type SamplerKey = 'wrapS' | 'wrapT' | 'wrapR' | 'minFilter' | 'magFilter' | 'baseLevel' | 'maxLevel' |
  'compareMode' | 'compareFunc' | 'anisotropy'
export class GlTexture extends GlImage {
  wrapS: number
  wrapT: number
  wrapR: number
  minFilter: number
  magFilter: number
  baseLevel = 0
  maxLevel = 1000
  compareMode: number
  compareFunc: number
  anisotropy = 1
  constructor(id: number, gl: GlConstants) {
    super(id)
    this.wrapS = this.wrapT = this.wrapR = gl.REPEAT
    this.minFilter = gl.NEAREST_MIPMAP_LINEAR
    this.magFilter = gl.LINEAR
    this.compareMode = gl.NONE
    this.compareFunc = gl.LEQUAL
  }
}
export class GlFramebuffer {
  readonly id: number
  deleted = false
  constructor(id: number) { this.id = id }
}

export class GlShader {
  readonly type: number
  source = ''
  compiled = false
  log = ''
  deleted = false
  /** HLSL from the most recent successful link (WEBGL_debug_shaders). */
  translated = ''
  constructor(type: number) { this.type = type }
}
export interface Sampler extends ActiveUniform {
  target: number
  units: Int32Array
}
export class GlLocation {
  readonly p: GlProgram
  readonly u: ActiveUniform
  readonly sampler: Sampler | null
  readonly index: number
  readonly offset: number
  readonly stride: number
  constructor(p: GlProgram, u: ActiveUniform, sampler: Sampler | null, index: number, offset: number, stride: number) {
    this.p = p
    this.u = u
    this.sampler = sampler
    this.index = index
    this.offset = offset
    this.stride = stride
  }
}
export interface FeedbackInfo {name: string, size: number, type: number}
export interface ProgramFeedback {layout: string, info: FeedbackInfo[], strides: number[], mode: number}
export interface LinkedBlock extends UniformBlock {binding: number}
export class GlProgram {
  readonly id: number
  readonly stages = new Set<GlShader>()
  readonly bindings: Record<string, number> = {}
  linked = false
  deleted = false
  log = ''
  attributes: ActiveAttribute[] = []
  uniforms: ActiveUniform[] = []
  blocks: LinkedBlock[] = []
  readonly locations = new Map<string, GlLocation>()
  samplers: Sampler[] = []
  firstVertexOffset: number | undefined = undefined
  drawIDOffset: number | undefined = undefined
  clipOffset = 0
  byteLength = 16
  bytes = new Uint8Array(16)
  pointer = 0n
  f = new Float32Array(this.bytes.buffer)
  i = new Int32Array(this.bytes.buffer)
  ui = new Uint32Array(this.bytes.buffer)
  feedbackRequest: {varyings: string[], mode: number} | null = null
  feedback: ProgramFeedback | null = null
  constructor(id: number) { this.id = id }
}
