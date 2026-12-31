/// <reference lib="dom" />
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {createDriver,type Driver,type ShaderCompilerChoice} from './driver.mts'
import {compileProgram} from './shaders.mts'
import {installBuffers,type Buffers} from './buffers.mts'
import {installImages,type Images} from './images.mts'
import {installPrograms,type Programs} from './programs.mts'
import {installState,type ClipControl} from './state.mts'
import {createRayQuery,type RayQuery} from './ray-query.mts'
import {createDlss,type Dlss} from './dlss.mts'
import {installFeedback,type Feedback} from './feedback.mts'
import {installQueryObjects,type TimerQuery} from './queries.mts'
import {decodedExtensions} from './decoded-extensions.mts'
import type {Gl,Values} from './gl.mts'

export type * from './dlss.mts'
export type {RayQuery,RayScene} from './ray-query.mts'
export type {ClipControl} from './state.mts'
export type {TimerQuery} from './queries.mts'

export interface D3D12Options {
  /** Directory containing gea-d3d12.dll, gea-shaders.dll and gea-webgl.json. */
  directory?: string
  /** Native window handle. Omit for an offscreen context. */
  hwnd?: bigint
  /** Skip creation of a DXGI swap chain. Defaults to true without an HWND. */
  hidden?: boolean
  /** Throw shader link failures immediately. */
  strict?: boolean
  cacheDirectory?: string | false
  compiler?: ShaderCompilerChoice
  multiDraw?: boolean
  rayQuery?: boolean
  /** Start NVIDIA Streamline so GEA_dlss can run. Costs seconds at creation and close. */
  dlss?: boolean
  /** Present on the vertical blank. Default false: present at once, with tearing where the display allows it. */
  vsync?: boolean
}

export interface D3D12Statistics {
  submissions: number
  triangles: number
  instances: number
  uploads: number
  uploadBytes: number
  largestUpload: number
  frames: number
  links: number
  compiler: string
  shaderCacheHits: number
  rayPrograms: number
  raySceneTriangles: number
  gpuFrames: number
  gpuMs: number
  meanGpuMs: number | null
  lastCommandListGpuMs: number
}

/** Cumulative host pacing counters since the context was created. */
export interface D3D12Counters {
  /** Fence waits: count, total and longest CPU milliseconds. */
  waits: number
  waitMs: number
  maxWaitMs: number
  /** Queue submissions. */
  submits: number
  /** Synchronous flushes. */
  flushes: number
  /** Blocking readbacks. */
  reads: number
}

// Three's declarations require DOM types here. The runtime supplies the
// renderer-facing subset documented in README.md, with no DOM implementation.
export type D3D12Context = {
  getExtension(name: 'GEA_ray_query'): RayQuery | null
  getExtension(name: 'GEA_dlss'): Dlss | null
  present(): void
  resetStatistics(): void
  statistics(): D3D12Statistics
  counters(): D3D12Counters
  resize(width: number, height: number): void
  close(): void
} & WebGL2RenderingContext

export type D3D12Canvas = {
  getContext(type: 'webgl2', options?: WebGLContextAttributes): D3D12Context
} & HTMLCanvasElement

const extensions = {
  WEBGL_clip_cull_distance: {
    MAX_CLIP_DISTANCES_WEBGL: 0x0d32, MAX_CULL_DISTANCES_WEBGL: 0x82f9,
    MAX_COMBINED_CLIP_AND_CULL_DISTANCES_WEBGL: 0x82fa,
    CLIP_DISTANCE0_WEBGL: 0x3000, CLIP_DISTANCE1_WEBGL: 0x3001, CLIP_DISTANCE2_WEBGL: 0x3002, CLIP_DISTANCE3_WEBGL: 0x3003,
    CLIP_DISTANCE4_WEBGL: 0x3004, CLIP_DISTANCE5_WEBGL: 0x3005, CLIP_DISTANCE6_WEBGL: 0x3006, CLIP_DISTANCE7_WEBGL: 0x3007
  },
  EXT_texture_norm16: {
    R16_EXT: 0x822a, RG16_EXT: 0x822c, RGB16_EXT: 0x8054, RGBA16_EXT: 0x805b,
    R16_SNORM_EXT: 0x8f98, RG16_SNORM_EXT: 0x8f99, RGB16_SNORM_EXT: 0x8f9a, RGBA16_SNORM_EXT: 0x8f9b
  },
  EXT_color_buffer_float: {}, EXT_color_buffer_half_float: {RGBA16F_EXT: 0x881a, RGB16F_EXT: 0x881b},
  OES_texture_float_linear: {},
  EXT_texture_filter_anisotropic: {MAX_TEXTURE_MAX_ANISOTROPY_EXT: 0x84ff, TEXTURE_MAX_ANISOTROPY_EXT: 0x84fe},
  WEBGL_debug_renderer_info: {UNMASKED_VENDOR_WEBGL: 0x9245, UNMASKED_RENDERER_WEBGL: 0x9246},
  WEBGL_compressed_texture_s3tc: {
    COMPRESSED_RGB_S3TC_DXT1_EXT: 0x83f0, COMPRESSED_RGBA_S3TC_DXT1_EXT: 0x83f1,
    COMPRESSED_RGBA_S3TC_DXT3_EXT: 0x83f2, COMPRESSED_RGBA_S3TC_DXT5_EXT: 0x83f3
  },
  WEBGL_compressed_texture_s3tc_srgb: {
    COMPRESSED_SRGB_S3TC_DXT1_EXT: 0x8c4c, COMPRESSED_SRGB_ALPHA_S3TC_DXT1_EXT: 0x8c4d,
    COMPRESSED_SRGB_ALPHA_S3TC_DXT3_EXT: 0x8c4e, COMPRESSED_SRGB_ALPHA_S3TC_DXT5_EXT: 0x8c4f
  },
  EXT_texture_compression_bptc: {
    COMPRESSED_RGBA_BPTC_UNORM_EXT: 0x8e8c, COMPRESSED_SRGB_ALPHA_BPTC_UNORM_EXT: 0x8e8d,
    COMPRESSED_RGB_BPTC_SIGNED_FLOAT_EXT: 0x8e8e, COMPRESSED_RGB_BPTC_UNSIGNED_FLOAT_EXT: 0x8e8f
  },
  EXT_texture_compression_rgtc: {
    COMPRESSED_RED_RGTC1_EXT: 0x8dbb, COMPRESSED_SIGNED_RED_RGTC1_EXT: 0x8dbc,
    COMPRESSED_RED_GREEN_RGTC2_EXT: 0x8dbd, COMPRESSED_SIGNED_RED_GREEN_RGTC2_EXT: 0x8dbe
  },
  ...decodedExtensions
} as const

/** Every extension this context can return, by its exact name. */
export type Extensions = typeof extensions & {
  EXT_clip_control: ClipControl
  WEBGL_debug_shaders: WEBGL_debug_shaders
  WEBGL_multi_draw: WEBGL_multi_draw
  GEA_ray_query: RayQuery
  GEA_dlss: Dlss
  EXT_disjoint_timer_query_webgl2: TimerQuery
}
type ExtensionResult<K extends string> = K extends keyof Extensions ? Extensions[K] | null : null

const compressedFormats = (): number[] => Object.entries(extensions).flatMap(([name, extension]) => {
  if (!name.includes('compress')) return []
  const values: unknown[] = Object.values(extension)
  return values.filter((v): v is number => typeof v === 'number')
})

function installQueries(gl: Gl, driver: Driver, values: Values, s: Uint32Array, buffers: Buffers, images: Images, programs: Programs,
  multiDraw: WEBGL_multi_draw | null, clipControl: ClipControl, queries: RayQuery | null) {
  const available = new Map<string, object>(Object.entries(extensions))
  available.set('EXT_clip_control', clipControl)
  if (programs.debugShaders) available.set('WEBGL_debug_shaders', programs.debugShaders)
  if (multiDraw) available.set('WEBGL_multi_draw', multiDraw)
  if (queries) available.set('GEA_ray_query', queries)
  available.set('GEA_dlss', createDlss(gl, driver))
  const byName = new Map([...available].map(([k, v]) => [k.toLowerCase(), v]))
  function getExtension<K extends string>(name: K): ExtensionResult<K>
  function getExtension(name: string): object | null {
    return byName.get(name.toLowerCase()) ?? null
  }
  gl.getSupportedExtensions = () => [...available.keys()]
  gl.getExtension = getExtension
  gl.getContextAttributes = () => ({alpha: false, depth: true, stencil: true, antialias: false, preserveDrawingBuffer: true,
    premultipliedAlpha: true, xrCompatible: false})
  gl.getShaderPrecisionFormat = (_, p) => p === gl.HIGH_INT || p === gl.MEDIUM_INT || p === gl.LOW_INT ?
    {rangeMin: 31, rangeMax: 30, precision: 0} : {rangeMin: 127, rangeMax: 127, precision: 23}
  const fixed = {
    VERSION: 'WebGL 2.0 (Gea Direct3D 12)', VENDOR: 'Geastack', RENDERER: driver.name,
    SHADING_LANGUAGE_VERSION: 'WebGL GLSL ES 3.00', MAX_TEXTURE_IMAGE_UNITS: 16,
    MAX_VERTEX_TEXTURE_IMAGE_UNITS: 16, MAX_COMBINED_TEXTURE_IMAGE_UNITS: 32,
    MAX_TEXTURE_SIZE: 16384, MAX_CUBE_MAP_TEXTURE_SIZE: 16384, MAX_3D_TEXTURE_SIZE: 2048,
    MAX_ARRAY_TEXTURE_LAYERS: 2048, MAX_RENDERBUFFER_SIZE: 16384, MAX_VERTEX_ATTRIBS: 32,
    MAX_VERTEX_UNIFORM_VECTORS: 4096, MAX_VARYING_VECTORS: 32, MAX_FRAGMENT_UNIFORM_VECTORS: 4096,
    MAX_VERTEX_UNIFORM_COMPONENTS: 16384, MAX_FRAGMENT_UNIFORM_COMPONENTS: 16384,
    MAX_VERTEX_UNIFORM_BLOCKS: 12, MAX_FRAGMENT_UNIFORM_BLOCKS: 12, MAX_COMBINED_UNIFORM_BLOCKS: 24,
    MAX_UNIFORM_BUFFER_BINDINGS: 24, MAX_UNIFORM_BLOCK_SIZE: 65536, UNIFORM_BUFFER_OFFSET_ALIGNMENT: 256,
    MAX_DRAW_BUFFERS: 8, MAX_COLOR_ATTACHMENTS: 8, SAMPLES: 0, SAMPLE_BUFFERS: 0, MAX_SAMPLES: driver.api.dxSamples(gl.RGBA8),
    IMPLEMENTATION_COLOR_READ_FORMAT: gl.RGBA, IMPLEMENTATION_COLOR_READ_TYPE: gl.UNSIGNED_BYTE,
    RED_BITS: 8, GREEN_BITS: 8, BLUE_BITS: 8, ALPHA_BITS: 8, DEPTH_BITS: 24, STENCIL_BITS: 8, LINE_WIDTH: 1,
    ALIASED_POINT_SIZE_RANGE: new Float32Array([1, 1024]), ALIASED_LINE_WIDTH_RANGE: new Float32Array([1, 1]),
    MAX_VIEWPORT_DIMS: new Int32Array([16384, 16384]),
    COMPRESSED_TEXTURE_FORMATS: new Uint32Array(compressedFormats())
  }
  for (const [k, v] of Object.entries(fixed)) {
    const id: unknown = Reflect.get(gl, k)
    if (typeof id === 'number') values[id] = v
  }
  values[0x84ff] = 16
  values[0x0d32] = values[0x82f9] = values[0x82fa] = 8
  values[0x9245] = fixed.VENDOR
  values[0x9246] = fixed.RENDERER
  const binding = (target: number) => images.units[images.unit].get(target) ?? null
  gl.getParameter = k => {
    if (k >= 0x3000 && k <= 0x3007) return gl.isEnabled(k)
    switch (k) {
      case gl.CURRENT_PROGRAM: return programs.current
      case gl.VIEWPORT: return new Int32Array(s.slice(18, 22))
      case gl.SCISSOR_BOX: return new Int32Array(s.slice(23, 27))
      case gl.ACTIVE_TEXTURE: return gl.TEXTURE0 + images.unit
      case gl.RENDERBUFFER_BINDING: return images.renderbuffer
      case gl.TEXTURE_BINDING_2D: return binding(gl.TEXTURE_2D)
      case gl.TEXTURE_BINDING_CUBE_MAP: return binding(gl.TEXTURE_CUBE_MAP)
      case gl.TEXTURE_BINDING_2D_ARRAY: return binding(gl.TEXTURE_2D_ARRAY)
      case gl.TEXTURE_BINDING_3D: return binding(gl.TEXTURE_3D)
      case gl.ARRAY_BUFFER_BINDING: return buffers.buffer(gl.ARRAY_BUFFER) ?? null
      case gl.ELEMENT_ARRAY_BUFFER_BINDING: return buffers.buffer(gl.ELEMENT_ARRAY_BUFFER) ?? null
      case gl.PIXEL_PACK_BUFFER_BINDING: return buffers.buffer(gl.PIXEL_PACK_BUFFER) ?? null
      case gl.PIXEL_UNPACK_BUFFER_BINDING: return buffers.buffer(gl.PIXEL_UNPACK_BUFFER) ?? null
      case gl.UNIFORM_BUFFER_BINDING: return buffers.buffer(gl.UNIFORM_BUFFER) ?? null
      case gl.DEPTH_WRITEMASK: return !!s[10]
      case gl.COLOR_WRITEMASK: return [1, 2, 4, 8].map(bit => !!(s[11] & bit))
      case gl.BLEND: case gl.DEPTH_TEST: case gl.STENCIL_TEST: case gl.CULL_FACE:
      case gl.SCISSOR_TEST: case gl.DITHER: case gl.POLYGON_OFFSET_FILL: case gl.SAMPLE_ALPHA_TO_COVERAGE: return gl.isEnabled(k)
      default: return values[k] ?? null
    }
  }
  gl.getInternalformatParameter = (target, format, p) => {
    if (target !== gl.RENDERBUFFER || p !== gl.SAMPLES) return null
    const list: number[] = []
    for (let n = driver.api.dxSamples(format); n > 1; n >>= 1) list.push(n)
    return new Int32Array(list)
  }
  return {
    register(name: string, extension: object) {
      available.set(name, extension)
      byName.set(name.toLowerCase(), extension)
    }
  }
}

interface AttachOptions {directory: string, cacheDirectory: string | false, multiDraw: boolean, rayQuery: boolean}
function attach(gl: Gl, driver: Driver, options: AttachOptions): D3D12Context {
  const {api, check} = driver, values: Values = {}
  const buffers = installBuffers(gl, driver)
  const images = installImages(gl, driver, buffers, values)
  const queries = options.rayQuery && api.dxRaySupport() ? createRayQuery(gl, driver) : null
  options.rayQuery = !!queries
  let links = 0, rayPrograms = 0, feedback: Feedback | null = null
  const programs = installPrograms(gl, driver, (vs, fs, b) => {
    const program = compileProgram(vs, fs, b, options)
    feedback?.compiled(program)
    links++
    if (program.ps.includes('RaytracingAccelerationStructure geaScene')) rayPrograms++
    return program
  })
  const {s, stats, multiDraw, clipControl} = installState(gl, driver, programs, buffers, images, values)
  const registry = installQueries(gl, driver, values, s, buffers, images, programs, options.multiDraw ? multiDraw : null, clipControl, queries)
  const queryObjects = installQueryObjects(gl, driver, registry.register)
  feedback = installFeedback(gl, driver, buffers, programs, values, queryObjects.transformFeedback)
  let closed = false, width = gl.canvas.width, height = gl.canvas.height, frames = 0
  gl.isContextLost = () => closed
  gl.getError = () => closed ? gl.CONTEXT_LOST_WEBGL : gl.NO_ERROR
  const syncs = new WeakMap<WebGLSync, {value: number}>()
  gl.fenceSync = (condition, flags) => {
    if (condition !== gl.SYNC_GPU_COMMANDS_COMPLETE || flags) throw Error('Invalid fence')
    const sync = {value: check(api.dxFence())}
    syncs.set(sync, sync)
    return sync
  }
  gl.clientWaitSync = (handle, _flags, ns) => {
    const sync = syncs.get(handle)
    if (!sync?.value) return gl.WAIT_FAILED
    const status = check(api.dxComplete(sync.value, ns > 0 ? 1 : 0))
    return status === 1 ? gl.CONDITION_SATISFIED : gl.TIMEOUT_EXPIRED
  }
  gl.deleteSync = handle => {
    const sync = handle && syncs.get(handle)
    if (sync) sync.value = 0
  }
  gl.flush = () => { check(api.dxFlush()) }
  gl.finish = () => { check(api.dxWait()) }
  gl.present = () => { check(api.dxPresent()); frames++ }
  gl.resetStatistics = () => {
    check(api.dxResetGpuStats())
    frames = stats.submissions = stats.triangles = stats.instances = 0
    buffers.stats.uploads = buffers.stats.uploadBytes = buffers.stats.largestUpload = 0
  }
  gl.statistics = () => {
    const gpuFrames = api.dxGpuFrames(), gpuMs = api.dxGpuTotalMs()
    return {...stats, ...buffers.stats, frames, links, compiler: driver.compiler, shaderCacheHits: api.dxCacheHits(),
      rayPrograms, raySceneTriangles: queries?.scene?.triangleCount ?? 0, gpuFrames, gpuMs,
      meanGpuMs: gpuFrames ? gpuMs / gpuFrames : null, lastCommandListGpuMs: api.dxGpuMs()}
  }
  // Cumulative host pacing counters: fence waits (count, total and longest
  // CPU ms), queue submissions, synchronous flushes and blocking readbacks.
  const counters = new Float64Array(6)
  gl.counters = () => {
    check(api.dxCounters(driver.ptr(counters)))
    const [waits, waitMs, submits, flushes, reads, maxWaitMs] = counters
    return {waits, waitMs, submits, flushes, reads, maxWaitMs}
  }
  gl.resize = (w, h) => {
    w = Math.max(1, Math.trunc(w))
    h = Math.max(1, Math.trunc(h))
    if (width === w && height === h) return
    check(api.dxResize(w, h))
    width = w
    height = h
    if (gl.canvas.width !== w) gl.canvas.width = w
    if (gl.canvas.height !== h) gl.canvas.height = h
  }
  const viewport = gl.viewport
  gl.viewport = (x, y, w, h) => {
    if (width !== gl.canvas.width || height !== gl.canvas.height) gl.resize(gl.canvas.width, gl.canvas.height)
    viewport(x, y, w, h)
  }
  Object.defineProperties(gl, {
    drawingBufferWidth: {get: () => width}, drawingBufferHeight: {get: () => height}
  })
  gl.close = () => {
    if (closed) return
    closed = true
    check(api.dxClose())
    const lost = () => { throw Error('D3D12 context closed') }
    for (const k of Object.keys(gl)) {
      const member: unknown = Reflect.get(gl, k)
      if (typeof member === 'function' && !['close', 'getError', 'isContextLost'].includes(k)) Reflect.set(gl, k, lost)
    }
  }
  return gl
}

// Pass the returned object directly to Three's WebGLRenderer as its context.
// This entry point has no dependency on a scene, the DOM, or a browser.
export function createD3D12Context(canvas: {width: number, height: number}, options: D3D12Options = {}): D3D12Context {
  const directory = resolve(options.directory ?? process.cwd())
  const cacheDirectory = options.cacheDirectory ?? process.env.GEA_D3D12_CACHE ?? resolve(directory, 'shader-cache')
  const constants: Record<string, number> = JSON.parse(readFileSync(resolve(directory, 'gea-webgl.json'), 'utf8'))
  // The context exposes the host's canvas-like object where WebGL has its canvas.
  const gl = Object.assign({} as Gl, constants, {canvas: canvas as HTMLCanvasElement})
  const driver = createDriver(canvas, {...options, directory, cacheDirectory})
  try { return attach(gl, driver, {directory, cacheDirectory, multiDraw: options.multiDraw !== false, rayQuery: options.rayQuery !== false}) }
  catch (e) { driver.api.dxClose(); throw e }
}

export function createD3D12Canvas({width = 1280, height = 720, ...options}: D3D12Options & {width?: number, height?: number} = {}): D3D12Canvas {
  const canvas = Object.assign(new EventTarget(), {width, height, style: {}, setAttribute(_name: string, _value: string) {}})
  const gl = createD3D12Context(canvas, options)
  const result = Object.assign(canvas, {getContext: (type: string) => type === 'webgl2' ? gl : null})
  // Three reads only width, height, style, setAttribute and the event target.
  return result as D3D12Canvas
}
