/// <reference lib="dom" />
// WebGPU on the Direct3D 12 backend: our device, queue and swap chain, so
// D3D12 features (ray queries, Streamline/DLSS) stay reachable. Shares the
// one renderer per process with the WebGL2-shaped context.
//
//   const {gpu, canvas} = createD3D12WebGPU({directory, width, height})
//   const renderer = new WebGPURenderer({canvas})    // or {device, context}
import {statSync} from 'node:fs'
import {resolve} from 'node:path'
import {getRawPointer, toString} from 'node:ffi'
import {createDriver, createDriverAsync, type DriverOptions} from './driver.mts'
import {loadNative, loadWebGPU, loadWgsl, type NativeApi, type WebGPUApi} from './native-abi.mts'
import {createWebGPUDlss} from './webgpu-dlss.mts'
import type {D3D12Context, D3D12Options} from './context.mts'
import type * as W from './webgpu-types.mts'
import {installWebGPUGlobals} from './webgpu-constants.mts'
import {adapterFeatures, createNative, D3D12BindGroup, D3D12BindGroupLayout, D3D12Buffer, D3D12ComputePipeline, D3D12Device,
  D3D12ExternalTexture, D3D12PipelineLayout, D3D12QuerySet, D3D12Queue, D3D12RenderPipeline, D3D12Sampler, D3D12ShaderModule,
  D3D12Texture, D3D12TextureView, limits, type AdapterFacts, type Native} from './webgpu-device.mts'
/** A host exposes an image's decoded pixels to copyExternalImageToTexture under this symbol (see webgpu-device.mts). */
export {hostPixelsSymbol} from './webgpu-device.mts'
import {D3D12CommandBuffer, D3D12CommandEncoder, D3D12ComputePassEncoder, D3D12RenderBundle, D3D12RenderBundleEncoder,
  D3D12RenderPassEncoder} from './webgpu-encoder.mts'
import {D3D12CanvasContext} from './webgpu-canvas.mts'

export type * from './webgpu-types.mts'
export {GPUBufferUsage, GPUTextureUsage, GPUShaderStage, GPUMapMode, GPUColorWrite, GPUValidationError,
  GPUOutOfMemoryError, GPUInternalError, GPUPipelineError, GPUError, installWebGPUGlobals} from './webgpu-constants.mts'

export interface D3D12WebGPUOptions extends D3D12Options {
  width?: number
  height?: number
  /** Run on the renderer of an existing WebGL2-shaped context (same device and swap chain). */
  share?: D3D12Context
  /** Define the GPU* globals three reads (GPUBufferUsage, ...). Never replaces existing ones. Default true. */
  globals?: boolean
  /**
   * The on-disk shader and pipeline cache: WGSL translations, DXIL and pipeline state blobs (keyed by adapter and
   * driver), so a second start compiles nothing. Default {directory: '<directory>/shader-cache'}, the folder the
   * WebGL2 path caches in (GEA_D3D12_CACHE overrides the default, as there); false turns it off. maxBytes bounds the
   * folder (default 512 MiB): least recently used entries go first. With `share`, the shared renderer's cache applies.
   */
  cache?: D3D12WebGPUCache | false
  /** Count calls and native time per layer entry point, for stats().entries (also GEA_D3D12_ENTRY_STATS=1). */
  entryStats?: boolean
}
export interface D3D12WebGPUCache {
  directory?: string
  maxBytes?: number
}
export interface D3D12WebGPUCanvas extends EventTarget {
  width: number
  height: number
  readonly style: Record<string, string>
  setAttribute(name: string, value: string): void
  getContext(type: 'webgpu'): W.GPUCanvasContext
  getContext(type: 'webgl2'): D3D12Context | null
  getContext(type: string): W.GPUCanvasContext | D3D12Context | null
}
export interface D3D12WebGPU {
  /** navigator.gpu for this process. */
  readonly gpu: W.GPU
  readonly canvas: D3D12WebGPUCanvas
  /** The same canvas, typed as the DOM element that three's WebGPURenderer({canvas}) declares. */
  readonly element: HTMLCanvasElement
  /** Install `gpu` as globalThis.navigator.gpu when no navigator.gpu exists. */
  installNavigator(): void
  /** Descriptor pools, live objects and the shader and pipeline cache's counters, for this process so far. */
  stats(): D3D12WebGPUStats
  /** The adapter's name (what WebGL reports as RENDERER). */
  readonly name: string
  /** Resizes the canvas and the window's swap chain (a canvas texture of a new size also resizes it, at present). */
  resize(width: number, height: number): void
  /** Waits until the GPU has finished all submitted work. */
  finish(): void
  /** GPU frame times and host pacing since creation or resetFrameStatistics(). */
  frameStatistics(): D3D12WebGPUFrameStatistics
  resetFrameStatistics(): void
  /** The window's image as last presented, RGBA8, top row first: a capture. */
  readPixels(out?: Uint8Array): Uint8Array
  close(): void
}
export interface D3D12WebGPUFrameStatistics {
  /** Frames the GPU timed (one per present), their total and mean GPU milliseconds, the last command list's. */
  gpuFrames: number
  gpuMs: number
  meanGpuMs: number | null
  lastCommandListGpuMs: number
  /** Fence waits (count, total and longest CPU ms), queue submissions, synchronous flushes, blocking readbacks. */
  waits: number
  waitMs: number
  maxWaitMs: number
  submits: number
  flushes: number
  reads: number
}
/** A CPU descriptor pool: descriptors in use now, the most ever, heap chunks made, the most allowed. */
export interface D3D12WebGPUPoolStats { used: number, peak: number, chunks: number, limit: number }
export interface D3D12WebGPUCacheCount { hits: number, misses: number }
export interface D3D12WebGPUCacheStats {
  /** The cache folder, or null when caching is off. */
  directory: string | null
  /** naga translations, DXC compiles and pipeline state objects; misses are compiles. */
  wgsl: D3D12WebGPUCacheCount
  dxil: D3D12WebGPUCacheCount
  /** Both front ends' pipelines; rejected: cached blobs the driver refused (compiled again). */
  pso: D3D12WebGPUCacheCount & {rejected: number}
  /** WebGL2 program bytecode (the shared renderer's other front end). */
  gl: D3D12WebGPUCacheCount & {compileMs: number}
  /** All of the above together. */
  hits: number
  misses: number
  /** Milliseconds: DXC, pipeline creation on a miss, naga on a miss, and reading entries (PSO creation from a blob included). */
  compileMs: number
  psoMs: number
  wgslMs: number
  loadMs: number
  /** Entries written and evicted, entries that failed their checks, async pipelines still compiling. */
  written: number
  evicted: number
  corrupt: number
  pending: number
}
/** Queue pacing since start: command contexts made, lists submitted, CPU waits on the GPU (ms), synchronous flushes. */
export interface D3D12WebGPUQueueStats {
  contexts: number
  submits: number
  waits: number
  waitMs: number
  maxWaitMs: number
  flushes: number
  /** Upload pages made (some ahead, off the thread), taken back from the shared pool, and MiB pooled now. */
  pagesCreated: number
  pagesReused: number
  pooledMiB: number
}
/**
 * One native entry point: calls, milliseconds inside the DLL (the calling thread's time), the part of them waiting on
 * queue fences or for upload row copies, and the milliseconds worker threads spent on row copies it handed them.
 */
export interface D3D12WebGPUEntryStats { calls: number, ms: number, waitMs: number, workerMs: number }
/**
 * Upload row copies (copyExternalImageToTexture, writeTexture). async: copies of immutable sources converted on
 * workers after the call returned; sync: copies finished before the call returned (split across workers from 1 MiB);
 * MiB: their bytes. pending / pendingMiB: async copies not finished now; heldLists: closed command lists waiting for
 * theirs. deferredLists: lists that closed before their copies were done. fenceWaits / fenceWaitMs / maxFenceWaitMs:
 * times the calling thread had to finish copies itself because a list had to execute (a fence wait, present, a full
 * set of command contexts). workerMs: worker time on row copies; workers: worker threads.
 */
export interface D3D12WebGPUUploadStats {
  async: number
  sync: number
  MiB: number
  pending: number
  pendingMiB: number
  heldLists: number
  deferredLists: number
  fenceWaits: number
  fenceWaitMs: number
  maxFenceWaitMs: number
  workerMs: number
  workers: number
}
/**
 * Textures placed in pooled heaps (512 MiB each, render targets and depth apart from the rest) and textures made
 * committed (MSAA, larger than 128 MiB, non-target depth); heaps held now and their MiB, heaps made and released,
 * reused blocks zero-filled, render targets cleared at creation.
 */
export interface D3D12WebGPUTextureHeapStats {
  placed: number
  committed: number
  heaps: number
  heapMiB: number
  heapsMade: number
  heapsReleased: number
  zeroFills: number
  targetClears: number
}
export interface D3D12WebGPUStats {
  views: D3D12WebGPUPoolStats
  samplers: D3D12WebGPUPoolStats
  rtvs: D3D12WebGPUPoolStats
  dsvs: D3D12WebGPUPoolStats
  groups: number
  distinctSamplers: number
  textures: number
  cache: D3D12WebGPUCacheStats
  queue: D3D12WebGPUQueueStats
  uploads: D3D12WebGPUUploadStats
  textureHeaps: D3D12WebGPUTextureHeapStats
  /**
   * With entryStats: every wg* export called so far (Submit, CopyImage, CreateTexture, WriteBuffer, ...), most time
   * first, plus steps inside them named native.* (executeList, resetList, uploadPage, addContext, copyImageRows).
   * null when off.
   */
  entries: Record<string, D3D12WebGPUEntryStats> | null
}
function entriesOf(value: unknown): Record<string, D3D12WebGPUEntryStats> | null {
  if (typeof value !== 'object' || value === null) return null
  const out: Record<string, D3D12WebGPUEntryStats> = {}
  for (const [name, entry] of Object.entries(value)) {
    const field = (key: string): number => Number(typeof entry === 'object' && entry !== null ? Reflect.get(entry, key) ?? 0 : 0)
    out[name] = {calls: field('calls'), ms: field('ms'), waitMs: field('waitMs'), workerMs: field('workerMs')}
  }
  return out
}
function parseStats(json: string): D3D12WebGPUStats {
  const raw: unknown = JSON.parse(json)
  const at = (...path: string[]): unknown => path.reduce<unknown>((v, k) => typeof v === 'object' && v !== null ? Reflect.get(v, k) : undefined, raw)
  const n = (...path: string[]): number => Number(at(...path) ?? 0)
  const pool = (key: string): D3D12WebGPUPoolStats => ({used: n(key, 'used'), peak: n(key, 'peak'), chunks: n(key, 'chunks'), limit: n(key, 'limit')})
  const count = (key: string): D3D12WebGPUCacheCount => ({hits: n('cache', key, 'hits'), misses: n('cache', key, 'misses')})
  const directory = at('cache', 'directory')
  const wgsl = count('wgsl'), dxil = count('dxil'), pso = count('pso'), gl = count('gl')
  return {
    views: pool('views'), samplers: pool('samplers'), rtvs: pool('rtvs'), dsvs: pool('dsvs'),
    groups: n('groups'), distinctSamplers: n('distinctSamplers'), textures: n('textures'),
    cache: {
      directory: typeof directory === 'string' ? directory : null, wgsl, dxil,
      pso: {...pso, rejected: n('cache', 'pso', 'rejected')}, gl: {...gl, compileMs: n('cache', 'gl', 'compileMs')},
      hits: wgsl.hits + dxil.hits + pso.hits + gl.hits, misses: wgsl.misses + dxil.misses + pso.misses + gl.misses,
      compileMs: n('cache', 'compileMs'), psoMs: n('cache', 'psoMs'), wgslMs: n('cache', 'wgslMs'), loadMs: n('cache', 'loadMs'),
      written: n('cache', 'written'), evicted: n('cache', 'evicted'), corrupt: n('cache', 'corrupt'), pending: n('cache', 'pending')
    },
    entries: entriesOf(at('entries')),
    uploads: {
      async: n('uploads', 'async'), sync: n('uploads', 'sync'), MiB: n('uploads', 'MiB'), pending: n('uploads', 'pending'),
      pendingMiB: n('uploads', 'pendingMiB'), heldLists: n('uploads', 'heldLists'), deferredLists: n('uploads', 'deferredLists'),
      fenceWaits: n('uploads', 'fenceWaits'), fenceWaitMs: n('uploads', 'fenceWaitMs'), maxFenceWaitMs: n('uploads', 'maxFenceWaitMs'),
      workerMs: n('uploads', 'workerMs'), workers: n('uploads', 'workers')
    },
    textureHeaps: {
      placed: n('textureHeaps', 'placed'), committed: n('textureHeaps', 'committed'), heaps: n('textureHeaps', 'heaps'),
      heapMiB: n('textureHeaps', 'heapMiB'), heapsMade: n('textureHeaps', 'heapsMade'), heapsReleased: n('textureHeaps', 'heapsReleased'),
      zeroFills: n('textureHeaps', 'zeroFills'), targetClears: n('textureHeaps', 'targetClears')
    },
    queue: {
      contexts: n('queue', 'contexts'), submits: n('queue', 'submits'), waits: n('queue', 'waits'), waitMs: n('queue', 'waitMs'),
      maxWaitMs: n('queue', 'maxWaitMs'), flushes: n('queue', 'flushes'), pagesCreated: n('queue', 'pagesCreated'),
      pagesReused: n('queue', 'pagesReused'), pooledMiB: n('queue', 'pooledMiB')
    }
  }
}

class Adapter implements W.GPUAdapter {
  readonly features: W.GPUSupportedFeatures
  readonly limits = limits
  readonly info: W.GPUAdapterInfo
  readonly isFallbackAdapter = false
  readonly #native: Native
  readonly #context: NativeApi
  readonly #api: WebGPUApi
  #used = false
  constructor(native: Native, facts: AdapterFacts, context: NativeApi, api: WebGPUApi) {
    this.#native = native
    this.#context = context
    this.#api = api
    this.features = new Set<string>(adapterFeatures(facts))
    const nvidia = /nvidia/i.test(facts.name)
    this.info = {vendor: nvidia ? 'nvidia' : /amd|radeon/i.test(facts.name) ? 'amd' : /intel/i.test(facts.name) ? 'intel' : '',
      architecture: '', device: '', description: facts.name, subgroupMinSize: facts.waveMin || 32, subgroupMaxSize: facts.waveMax || 32, isFallbackAdapter: false}
  }
  requestDevice(d: W.GPUDeviceDescriptor = {}): Promise<W.GPUDevice> {
    const required = [...(d.requiredFeatures ?? [])]
    for (const f of required) if (!this.features.has(f)) return Promise.reject(new TypeError('Unsupported feature ' + f))
    for (const [name, value] of Object.entries(d.requiredLimits ?? {})) {
      if (value === undefined) continue
      if (!Object.hasOwn(limits, name)) return Promise.reject(new DOMException('Unknown limit ' + name, 'OperationError'))
      const have = limits[name as W.GPULimitName]
      const better = name.startsWith('min') ? value >= have : value <= have
      if (!better) return Promise.reject(new DOMException('Limit ' + name + ' exceeds the adapter', 'OperationError'))
    }
    if (this.#used) return Promise.reject(new DOMException('This adapter already returned a device', 'OperationError'))
    this.#used = true
    const device = new D3D12Device(this.#native, required, this.info, d.label)
    if (required.includes('gea-dlss')) device.dlss = createWebGPUDlss(this.#context, this.#api, device)
    return Promise.resolve(device)
  }
}

// The interface objects a browser exposes, for code that tests
// `x instanceof GPURenderBundleEncoder` and the like (three does). Only
// names that are not defined yet are installed.
function installInterfaces(): void {
  const interfaces: Record<string, object> = {
    GPUAdapter: Adapter, GPUDevice: D3D12Device, GPUQueue: D3D12Queue, GPUBuffer: D3D12Buffer, GPUTexture: D3D12Texture,
    GPUTextureView: D3D12TextureView, GPUSampler: D3D12Sampler, GPUShaderModule: D3D12ShaderModule,
    GPUBindGroupLayout: D3D12BindGroupLayout, GPUPipelineLayout: D3D12PipelineLayout, GPUBindGroup: D3D12BindGroup,
    GPURenderPipeline: D3D12RenderPipeline, GPUComputePipeline: D3D12ComputePipeline, GPUCommandEncoder: D3D12CommandEncoder,
    GPUCommandBuffer: D3D12CommandBuffer, GPURenderPassEncoder: D3D12RenderPassEncoder, GPUComputePassEncoder: D3D12ComputePassEncoder,
    GPURenderBundleEncoder: D3D12RenderBundleEncoder, GPURenderBundle: D3D12RenderBundle, GPUQuerySet: D3D12QuerySet,
    GPUCanvasContext: D3D12CanvasContext, GPUExternalTexture: D3D12ExternalTexture
  }
  for (const [name, value] of Object.entries(interfaces))
    if (!Reflect.has(globalThis, name)) Object.defineProperty(globalThis, name, {value, configurable: true, writable: true})
}

function sizeOf(options: D3D12WebGPUOptions): {directory: string, width: number, height: number} {
  return {directory: resolve(options.directory ?? process.cwd()), width: options.width ?? options.share?.drawingBufferWidth ?? 1280,
    height: options.height ?? options.share?.drawingBufferHeight ?? 720}
}
// Standalone: the renderer, swap chain, DLSS and caches, with no WebGL2 front end.
function driverOptions(options: D3D12WebGPUOptions, directory: string): DriverOptions {
  const cache = options.cache
  const cacheDirectory = cache === false ? false :
    cache?.directory ?? options.cacheDirectory ?? process.env.GEA_D3D12_CACHE ?? resolve(directory, 'shader-cache')
  return {directory, hwnd: options.hwnd, hidden: options.hidden, strict: options.strict, compiler: options.compiler ?? 'dxc',
    cacheDirectory, cacheMaxBytes: cache ? cache.maxBytes : undefined, dlss: options.dlss, vsync: options.vsync}
}
export function createD3D12WebGPU(options: D3D12WebGPUOptions = {}): D3D12WebGPU {
  const {directory, width, height} = sizeOf(options)
  let closeRenderer = (): void => {}
  if (!options.share) {
    const driver = createDriver({width, height}, driverOptions(options, directory))
    closeRenderer = () => { driver.check(driver.api.dxClose()) }
  }
  return attach(options, directory, width, height, closeRenderer)
}
/**
 * createD3D12WebGPU without blocking the thread for device creation: the D3D12 device, queue, command contexts, DXC,
 * the caches and the WebGPU layer's pools and upload pages are made on a native thread while this one runs on (the
 * window's swap chain is made on this thread at the end). With `share` the renderer exists already and this resolves
 * at once.
 */
export async function createD3D12WebGPUAsync(options: D3D12WebGPUOptions = {}): Promise<D3D12WebGPU> {
  const {directory, width, height} = sizeOf(options)
  if (options.share) return createD3D12WebGPU(options)
  const driver = await createDriverAsync({width, height}, {...driverOptions(options, directory), webgpu: true})
  return attach(options, directory, width, height, () => { driver.check(driver.api.dxClose()) })
}
function attach(options: D3D12WebGPUOptions, directory: string, width: number, height: number, closeRenderer: () => void): D3D12WebGPU {
  const api = loadWebGPU(directory)
  if (!api.wgAttach()) throw Error('Direct3D 12 WebGPU: ' + toString(api.wgError()))
  if (options.entryStats) api.wgEntryStats(1)
  if (options.globals !== false) {
    installWebGPUGlobals()
    installInterfaces()
  }
  const raw: unknown = JSON.parse(toString(api.wgInfo()))
  const wgsl = loadWgsl(directory)
  // gea-dlss is offered when the shared renderer loaded Streamline and DLSS super resolution runs.
  const context = loadNative(directory)
  const dlssInfo: unknown = JSON.parse(toString(context.dxDlssInfo()))
  const dlss = typeof dlssInfo === 'object' && dlssInfo !== null && Reflect.get(dlssInfo, 'superResolution') === true
  const facts = parseFacts(raw, dlss, wgsl !== null)
  if (!facts.dxc) throw Error('WebGPU on Direct3D 12 needs DXC (dxcompiler.dll and dxil.dll beside gea-d3d12.dll)')
  // The WGSL cache keys name this gea-wgsl.dll build, not just its version string.
  let wgslIdentity = ''
  try {
    const file = statSync(resolve(directory, 'gea-wgsl.dll'))
    wgslIdentity = file.size + ':' + file.mtimeMs
  } catch {}
  const native = createNative(api, wgsl, facts.shaderModel, wgslIdentity)
  const gpu: W.GPU = {
    requestAdapter(_options?: W.GPURequestAdapterOptions): Promise<W.GPUAdapter | null> {
      return Promise.resolve(new Adapter(native, facts, context, api))
    },
    getPreferredCanvasFormat: () => 'rgba8unorm',
    wgslLanguageFeatures: new Set(['readonly_and_readwrite_storage_textures', 'packed_4x8_integer_dot_product',
      'unrestricted_pointer_parameters', 'pointer_composite_access'])
  }
  const contexts = new Map<string, D3D12CanvasContext>()
  const canvas = Object.assign(new EventTarget(), {
    width, height, style: {} as Record<string, string>,
    setAttribute(_name: string, _value: string): void {},
    getContext(type: string): W.GPUCanvasContext | D3D12Context | null {
      if (type === 'webgl2') return options.share ?? null
      if (type !== 'webgpu') return null
      let context = contexts.get(type)
      if (!context) contexts.set(type, context = new D3D12CanvasContext(canvas))
      return context
    }
  })
  let closed = false
  // Code that takes an HTMLCanvasElement reads only what this object has.
  const sized: {width: number, height: number} = canvas
  return {
    gpu,
    canvas: canvas as D3D12WebGPUCanvas,
    element: sized as HTMLCanvasElement,
    installNavigator() {
      const navigator: unknown = Reflect.get(globalThis, 'navigator')
      if (typeof navigator !== 'object' || navigator === null)
        Object.defineProperty(globalThis, 'navigator', {value: {gpu}, configurable: true, writable: true})
      else if (!Reflect.get(navigator, 'gpu')) Object.defineProperty(navigator, 'gpu', {value: gpu, configurable: true})
    },
    stats() {
      return parseStats(toString(api.wgStats()))
    },
    name: toString(context.dxName()),
    resize(w, h) {
      w = Math.max(1, Math.trunc(w))
      h = Math.max(1, Math.trunc(h))
      canvas.width = w
      canvas.height = h
      if (options.share) options.share.resize(w, h)
      else if (!context.dxResize(w, h)) throw Error('Direct3D 12: ' + toString(context.dxError()))
    },
    finish() {
      if (!context.dxWait()) throw Error('Direct3D 12: ' + toString(context.dxError()))
    },
    frameStatistics() {
      const values = new Float64Array(6)
      context.dxCounters(getRawPointer(values))
      const [waits = 0, waitMs = 0, submits = 0, flushes = 0, reads = 0, maxWaitMs = 0] = values
      const gpuFrames = context.dxGpuFrames(), gpuMs = context.dxGpuTotalMs()
      return {gpuFrames, gpuMs, meanGpuMs: gpuFrames ? gpuMs / gpuFrames : null, lastCommandListGpuMs: context.dxGpuMs(),
        waits, waitMs, maxWaitMs, submits, flushes, reads}
    },
    resetFrameStatistics() {
      if (!context.dxResetGpuStats()) throw Error('Direct3D 12: ' + toString(context.dxError()))
    },
    readPixels(out) {
      const w = canvas.width, h = canvas.height, row = w * 4
      const pixels = new Uint8Array(w * h * 4)
      // The default framebuffer, which the WebGL2 front end (when shared) may have unbound.
      if (options.share) options.share.bindFramebuffer(options.share.READ_FRAMEBUFFER, null)
      if (!context.dxReadPixels(0, 0, w, h, 0x1908, 0x1401, 4, getRawPointer(pixels)))
        throw Error('Direct3D 12: ' + toString(context.dxError()))
      // GL rows run bottom up.
      const target = out ?? new Uint8Array(w * h * 4)
      if (target.byteLength < w * h * 4) throw new RangeError('readPixels: ' + w + 'x' + h + ' needs ' + w * h * 4 + ' bytes')
      for (let y = 0; y < h; y++) target.set(pixels.subarray((h - 1 - y) * row, (h - y) * row), y * row)
      return target
    },
    close() {
      if (closed) return
      closed = true
      // The renderer finishes the row copies still reading held sources before it goes.
      closeRenderer()
      if (!options.share) native.releaseSources()
    }
  }
}

function parseFacts(raw: unknown, dlss: boolean, wgsl: boolean): AdapterFacts {
  if (typeof raw !== 'object' || raw === null) throw Error('Malformed wgInfo')
  const get = (key: string): unknown => Reflect.get(raw, key)
  // HighestShaderModel is 0xMm; pipelines compile for 6.5, 6.2 or 6.0, as wgModel in webgpu.inl.
  const highest = Number(get('shaderModel') ?? 0)
  return {
    name: String(get('name') ?? ''), dxc: get('dxc') === true, rayQuery: get('rayQuery') === true, dlss,
    wgsl, timestampFrequency: Number(get('timestampFrequency') ?? 0),
    shaderModel: highest >= 0x65 ? 65 : highest >= 0x62 ? 62 : 60,
    waveOps: get('waveOps') === true, waveMin: Number(get('waveMin') ?? 0), waveMax: Number(get('waveMax') ?? 0),
    native16Bit: get('native16Bit') === true, formatsTier1: get('formatsTier1') === true, bgraStorage: get('bgraStorage') === true
  }
}
