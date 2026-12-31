// GPUDevice and the objects it creates. Each object owns a native id;
// creation is one FFI call with a packed descriptor (layouts documented in
// webgpu.inl). Validation failures become GPUValidationError in the
// current error scope and return an invalid object, never a crash.
import {toArrayBuffer, toString} from 'node:ffi'
import type {WebGPUApi, WgslApi} from './native-abi.mts'
import {formatInfo, renderable, storable, vertexFormats, type FormatInfo} from './webgpu-formats.mts'
import {GPUBufferUsage, GPUError, GPUInternalError, GPUMapMode, GPUOutOfMemoryError, GPUPipelineError, GPUShaderStage,
  GPUTextureUsage, GPUUncapturedErrorEvent, GPUValidationError} from './webgpu-constants.mts'
import type * as W from './webgpu-types.mts'
import type {Dlss} from './dlss-types.mts'
import {D3D12CommandEncoder, D3D12CommandBuffer, D3D12RenderBundleEncoder} from './webgpu-encoder.mts'
import {createWgslCache, type WgslCache} from './webgpu-cache.mts'

export const Kind = {
  buffer: 1, texture: 2, view: 3, sampler: 4, module: 5, groupLayout: 6, pipelineLayout: 7, group: 8,
  render: 9, compute: 10, query: 11, acceleration: 12
} as const
type KindCode = (typeof Kind)[keyof typeof Kind]

/** Thrown inside the layer for a WebGPU validation failure. */
export class ValidationFailure extends Error {}

export interface Native {
  readonly api: WebGPUApi
  /** gea-wgsl.dll, or null when it was not built (only the HLSL hint works then). */
  readonly wgsl: WgslApi | null
  /** Shader model the WGSL front end writes for: 65, 62 or 60, as the device runs. */
  readonly shaderModel: number
  /** WGSL translations on disk, beside the native DXIL and pipeline cache; null when caching is off. */
  readonly cache: WgslCache | null
  /** Throws the native error message when a call returned 0. */
  check(result: number): void
  /** Resolves once the pipeline an async create started exists; rejects with its compile error. */
  settle(id: number): Promise<void>
  /** Resolves once the queue has completed fence `value` (wgSignal's), polled without blocking; rejects on device loss. */
  whenDone(value: number): Promise<void>
  /** Settles the async pipelines that have finished compiling and the fences that have completed (queue.submit calls it too). */
  pump(): void
  /**
   * Keeps `source` alive until the queue reaches fence `value` (an immutable source a row copy still reads), then
   * calls `release` (the source's retain), if given.
   */
  holdSource(value: number, source: object, release?: () => void): void
  /** Drops every held source: the renderer is closed, its copies are finished. */
  releaseSources(): void
}
/** `wgslIdentity` names the gea-wgsl.dll build in the WGSL cache keys. */
export function createNative(api: WebGPUApi, wgsl: WgslApi | null = null, shaderModel = 60, wgslIdentity = ''): Native {
  // Async pipelines compile on native worker threads; one timer polls them
  // all while any is pending (a referenced timer: it keeps the process alive
  // until every promise has settled), and the frame path polls as well, so a
  // caller that yields only through promises between submits still sees them.
  // Fence waits (mapAsync, onSubmittedWorkDone) are polled the same way, so
  // the thread never blocks on the GPU. The native layer holds a 1 ms system
  // timer period while it lives, so setTimeout(poll, 1) is 1 ms, not 15.6.
  const waiting = new Map<number, {resolve: () => void, reject: (error: Error) => void}>()
  const fences: Array<{value: number, resolve: () => void, reject: (error: Error) => void}> = []
  let timer: ReturnType<typeof setTimeout> | null = null
  // Immutable image sources that row copies read after copyExternalImageToTexture
  // returned, oldest first, with the fence value of the list that holds the copy.
  // An unreferenced 4 ms timer lets them go while nothing else polls.
  const held: Array<{value: number, source: object, release?: () => void}> = []
  let heldTimer: ReturnType<typeof setTimeout> | null = null
  const releaseHeld = (): void => {
    if (!held.length) return
    const done = api.wgCompleted()
    let count = 0
    while (count < held.length && (done < 0 || held[count].value <= done)) count++
    for (const entry of held.splice(0, count)) entry.release?.()
  }
  const pollHeld = (): void => {
    heldTimer = null
    releaseHeld()
    if (held.length) {
      heldTimer = setTimeout(pollHeld, 4)
      heldTimer.unref()
    }
  }
  const drain = (): void => {
    for (const [id, waiter] of waiting) {
      const state = api.wgPollPipeline(id)
      if (state === 0) continue
      waiting.delete(id)
      if (state === 1) waiter.resolve()
      else waiter.reject(new Error(toString(api.wgError()) || 'Pipeline creation failed'))
    }
    if (!fences.length) return
    const done = api.wgCompleted()
    for (let i = 0; i < fences.length;) {
      const fence = fences[i]
      if (done >= 0 && done < fence.value) {
        i++
        continue
      }
      fences.splice(i, 1)
      if (done >= 0) fence.resolve()
      else fence.reject(new Error(api.wgWait(fence.value) ? 'The D3D12 device was lost' : toString(api.wgError())))
    }
  }
  const poll = (): void => {
    timer = null
    try {
      drain()
    } finally {
      if (waiting.size || fences.length) timer = setTimeout(poll, 1)
    }
  }
  const cache = wgsl ? createWgslCache(toString(api.wgCacheDirectory()), toString(wgsl.gea_wgsl_version()) + ' ' + wgslIdentity) : null
  return {
    api, wgsl, shaderModel, cache,
    check(result) {
      if (!result) throw new ValidationFailure(toString(api.wgError()))
    },
    settle(id) {
      return new Promise((resolve, reject) => {
        waiting.set(id, {resolve, reject})
        timer ??= setTimeout(poll, 0)
      })
    },
    whenDone(value) {
      return new Promise((resolve, reject) => {
        fences.push({value, resolve, reject})
        timer ??= setTimeout(poll, 0)
      })
    },
    pump() {
      if (waiting.size || fences.length) drain()
      releaseHeld()
    },
    holdSource(value, source, release) {
      releaseHeld()
      held.push({value, source, release})
      if (!heldTimer) {
        heldTimer = setTimeout(pollHeld, 4)
        heldTimer.unref()
      }
    },
    releaseSources() {
      for (const entry of held.splice(0)) entry.release?.()
      if (heldTimer) clearTimeout(heldTimer)
      heldTimer = null
    }
  }
}

const released = new FinalizationRegistry<{native: Native, kind: KindCode, id: number}>(({native, kind, id}) => {
  native.api.wgRelease(kind, id)
})
let nextId = 1
export function allocateId(): number { return nextId++ }

function extent(size: W.GPUExtent3D): [number, number, number] {
  if (Array.isArray(size)) {
    const list: readonly number[] = size
    return [list[0] ?? 1, list[1] ?? 1, list[2] ?? 1]
  }
  const dict = size as W.GPUExtent3DDict
  return [dict.width, dict.height ?? 1, dict.depthOrArrayLayers ?? 1]
}
export function origin3(o: W.GPUOrigin3D | undefined): [number, number, number] {
  if (!o) return [0, 0, 0]
  if (Array.isArray(o)) {
    const list: readonly number[] = o
    return [list[0] ?? 0, list[1] ?? 0, list[2] ?? 0]
  }
  const dict = o as W.GPUOrigin3DDict
  return [dict.x ?? 0, dict.y ?? 0, dict.z ?? 0]
}
export { extent }
export function colorOf(c: W.GPUColor | undefined): [number, number, number, number] {
  if (!c) return [0, 0, 0, 0]
  if (Array.isArray(c)) {
    const list: readonly number[] = c
    if (list.length !== 4) throw new TypeError('GPUColor sequences have four components')
    return [list[0], list[1], list[2], list[3]]
  }
  const dict = c as W.GPUColorDict
  return [dict.r, dict.g, dict.b, dict.a]
}

class Features extends Set<string> implements W.GPUSupportedFeatures {}

export const limits: W.GPUSupportedLimits = Object.freeze({
  maxTextureDimension1D: 16384, maxTextureDimension2D: 16384, maxTextureDimension3D: 2048, maxTextureArrayLayers: 2048,
  maxBindGroups: 4, maxBindGroupsPlusVertexBuffers: 24, maxBindingsPerBindGroup: 1000,
  maxDynamicUniformBuffersPerPipelineLayout: 8, maxDynamicStorageBuffersPerPipelineLayout: 4,
  maxSampledTexturesPerShaderStage: 64, maxSamplersPerShaderStage: 16, maxStorageBuffersPerShaderStage: 10,
  maxStorageTexturesPerShaderStage: 8, maxUniformBuffersPerShaderStage: 14,
  maxUniformBufferBindingSize: 65536, maxStorageBufferBindingSize: 2147483644,
  minUniformBufferOffsetAlignment: 256, minStorageBufferOffsetAlignment: 256,
  maxVertexBuffers: 8, maxBufferSize: 4294967296, maxVertexAttributes: 30, maxVertexBufferArrayStride: 2048,
  maxInterStageShaderVariables: 28, maxColorAttachments: 8, maxColorAttachmentBytesPerSample: 64,
  maxComputeWorkgroupStorageSize: 32768, maxComputeInvocationsPerWorkgroup: 1024,
  maxComputeWorkgroupSizeX: 1024, maxComputeWorkgroupSizeY: 1024, maxComputeWorkgroupSizeZ: 64,
  maxComputeWorkgroupsPerDimension: 65535,
  maxStorageBuffersInVertexStage: 10, maxStorageBuffersInFragmentStage: 10,
  maxStorageTexturesInVertexStage: 8, maxStorageTexturesInFragmentStage: 8
})

export interface AdapterFacts {
  readonly name: string
  readonly dxc: boolean
  readonly rayQuery: boolean
  readonly dlss: boolean
  readonly wgsl: boolean
  readonly timestampFrequency: number
  /** 65, 62 or 60: the shader model pipelines compile for. */
  readonly shaderModel: number
  readonly waveOps: boolean
  readonly waveMin: number
  readonly waveMax: number
  readonly native16Bit: boolean
  readonly formatsTier1: boolean
  readonly bgraStorage: boolean
}
export function adapterFeatures(facts: AdapterFacts): W.GPUFeatureName[] {
  const list: W.GPUFeatureName[] = ['core-features-and-limits', 'depth-clip-control', 'depth32float-stencil8', 'texture-compression-bc',
    'texture-compression-bc-sliced-3d', 'timestamp-query', 'indirect-first-instance', 'rg11b10ufloat-renderable',
    'float32-filterable', 'float32-blendable', 'dual-source-blending', 'gea-multi-draw-indirect']
  // WGSL extensions need the WGSL front end; naga writes them as HLSL.
  if (facts.wgsl) {
    list.push('clip-distances', 'primitive-index')
    if (facts.waveOps) list.push('subgroups')
    if (facts.shaderModel >= 62 && facts.native16Bit) list.push('shader-f16')
  }
  if (facts.formatsTier1) list.push('texture-formats-tier1')
  if (facts.bgraStorage) list.push('bgra8unorm-storage')
  if (facts.rayQuery) list.push('gea-ray-query')
  if (facts.dlss) list.push('gea-dlss')
  return list
}

// ---------------------------------------------------------------- objects

abstract class Base implements W.GPUObjectBase {
  label: string
  readonly device: D3D12Device
  readonly id: number
  valid = true
  constructor(device: D3D12Device, kind: KindCode | 0, label: string | undefined) {
    this.device = device
    this.label = label ?? ''
    this.id = allocateId()
    if (kind) released.register(this, {native: device.native, kind, id: this.id}, this)
  }
  forget(): void { released.unregister(this) }
}

export class D3D12Buffer extends Base implements W.GPUBuffer {
  readonly size: number
  readonly usage: number
  #state: W.GPUBufferMapState = 'unmapped'
  #staging: ArrayBuffer | null = null
  #mappedOffset = 0
  #ranges: ArrayBuffer[] = []
  destroyed = false
  constructor(device: D3D12Device, d: W.GPUBufferDescriptor) {
    super(device, Kind.buffer, d.label)
    this.size = d.size
    this.usage = d.usage
  }
  get mapState(): W.GPUBufferMapState { return this.#state }
  create(d: W.GPUBufferDescriptor): void {
    const mapping = this.usage & (GPUBufferUsage.MAP_READ | GPUBufferUsage.MAP_WRITE)
    if (!Number.isFinite(d.size) || d.size < 0) throw new ValidationFailure('Invalid buffer size')
    if (mapping === (GPUBufferUsage.MAP_READ | GPUBufferUsage.MAP_WRITE))
      throw new ValidationFailure('A buffer cannot be both MAP_READ and MAP_WRITE')
    if ((this.usage & GPUBufferUsage.MAP_READ) && (this.usage & ~(GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST)))
      throw new ValidationFailure('MAP_READ buffers may only add COPY_DST')
    if ((this.usage & GPUBufferUsage.MAP_WRITE) && (this.usage & ~(GPUBufferUsage.MAP_WRITE | GPUBufferUsage.COPY_SRC)))
      throw new ValidationFailure('MAP_WRITE buffers may only add COPY_SRC')
    if (d.mappedAtCreation && d.size % 4) throw new ValidationFailure('mappedAtCreation size must be a multiple of 4')
    this.device.native.check(this.device.native.api.wgCreateBuffer(this.id, d.size, this.usage, d.mappedAtCreation ? 1 : 0))
    if (d.mappedAtCreation) {
      this.#state = 'mapped'
      this.#mappedOffset = 0
      this.#staging = mapping ? null : new ArrayBuffer(d.size)
    }
  }
  invalidate(): void {
    this.valid = false
    this.#state = 'unmapped'
  }
  get native(): bigint { return this.device.native.api.wgBufferAddress(this.id) }
  mapAsync(mode: number, offset = 0, size?: number): Promise<undefined> {
    const span = size ?? Math.max(0, this.size - offset)
    if (this.#state !== 'unmapped' || !this.valid || this.destroyed) {
      this.device.reportValidation('mapAsync on a buffer that is not unmapped and valid')
      return Promise.reject(new DOMExceptionLike('mapAsync on a buffer that is not unmapped', 'OperationError'))
    }
    const need = mode === GPUMapMode.READ ? GPUBufferUsage.MAP_READ : mode === GPUMapMode.WRITE ? GPUBufferUsage.MAP_WRITE : 0
    if (!need || !(this.usage & need) || offset % 8 || span % 4 || offset + span > this.size) {
      this.device.reportValidation('Invalid mapAsync mode or range')
      return Promise.reject(new DOMExceptionLike('Invalid mapAsync mode or range', 'OperationError'))
    }
    // Buffers stay mapped natively: the map waits, without blocking the thread,
    // for the work submitted so far (the open list is submitted first).
    const fence = this.device.native.api.wgSignal()
    if (fence < 0) {
      this.device.reportValidation(toString(this.device.native.api.wgError()))
      return Promise.reject(new DOMExceptionLike('mapAsync could not submit the queue', 'OperationError'))
    }
    this.#state = 'pending'
    return this.device.native.whenDone(fence).then(() => {
      if (this.#state !== 'pending') throw new DOMExceptionLike('Mapping was cancelled by unmap or destroy', 'AbortError')
      this.#state = 'mapped'
      this.#mappedOffset = offset
      return undefined
    }, (error: unknown) => {
      if (this.#state === 'pending') this.#state = 'unmapped'
      throw error
    })
  }
  getMappedRange(offset = 0, size?: number): ArrayBuffer {
    const span = size ?? Math.max(0, this.size - offset)
    if (this.#state !== 'mapped') throw new DOMExceptionLike('getMappedRange on a buffer that is not mapped', 'OperationError')
    if (offset % 8 || span % 4 || offset + span > this.size)
      throw new DOMExceptionLike('getMappedRange range is invalid', 'OperationError')
    let range: ArrayBuffer
    if (this.#staging) range = this.#staging.slice(offset, offset + span)
    else {
      const base = this.native
      range = span ? toArrayBuffer(base + BigInt(offset), span, false) : new ArrayBuffer(0)
    }
    this.#ranges.push(range)
    if (this.#staging) this.#stagingRanges.push({offset, range})
    void this.#mappedOffset
    return range
  }
  #stagingRanges: {offset: number, range: ArrayBuffer}[] = []
  unmap(): undefined {
    if (this.#state === 'pending') {
      this.#state = 'unmapped'
      return
    }
    if (this.#state !== 'mapped') return
    if (this.#staging) {
      // mappedAtCreation on a GPU-only buffer: upload what the caller wrote.
      for (const {offset, range} of this.#stagingRanges)
        if (range.byteLength) this.device.native.check(this.device.native.api.wgWriteBuffer(this.id, offset, new Uint8Array(range), range.byteLength))
    }
    this.#staging = null
    this.#stagingRanges = []
    this.#ranges = []
    this.#state = 'unmapped'
    return
  }
  destroy(): undefined {
    if (this.destroyed) return
    this.unmap()
    this.destroyed = true
    this.forget()
    this.device.native.api.wgRelease(Kind.buffer, this.id)
    return
  }
}

/** Node has DOMException; keep the dependency explicit for type checking. */
class DOMExceptionLike extends Error {
  constructor(message: string, name: string) {
    super(message)
    this.name = name
  }
}

const viewDimensionCode: Readonly<Record<W.GPUTextureViewDimension, number>> =
  {'1d': 1, '2d': 2, '2d-array': 3, 'cube': 4, 'cube-array': 5, '3d': 6}

export class D3D12Texture extends Base implements W.GPUTexture {
  readonly width: number
  readonly height: number
  readonly depthOrArrayLayers: number
  readonly mipLevelCount: number
  readonly sampleCount: number
  readonly dimension: W.GPUTextureDimension
  readonly format: W.GPUTextureFormat
  readonly usage: number
  readonly info: FormatInfo
  readonly viewFormats: W.GPUTextureFormat[]
  readonly textureBindingViewDimension: W.GPUTextureViewDimension | undefined
  destroyed = false
  constructor(device: D3D12Device, d: W.GPUTextureDescriptor) {
    super(device, Kind.texture, d.label)
    const [w, h, depth] = extent(d.size)
    this.width = w
    this.height = h
    this.depthOrArrayLayers = depth
    this.mipLevelCount = d.mipLevelCount ?? 1
    this.sampleCount = d.sampleCount ?? 1
    this.dimension = d.dimension ?? '2d'
    this.format = d.format
    this.usage = d.usage
    const info = formatInfo(d.format)
    if (!info) throw new TypeError('Unknown texture format ' + String(d.format))
    this.info = info
    this.viewFormats = [...(d.viewFormats ?? [])]
    this.textureBindingViewDimension = d.textureBindingViewDimension
  }
  create(): void {
    const info = this.info
    if (!this.width || !this.height || !this.depthOrArrayLayers) throw new ValidationFailure('Texture size must be non-zero')
    if (this.usage === 0 || this.usage & ~0x1f) throw new ValidationFailure('Invalid texture usage')
    if (this.sampleCount !== 1 && this.sampleCount !== 4) throw new ValidationFailure('sampleCount must be 1 or 4')
    if ((this.usage & GPUTextureUsage.STORAGE_BINDING) && !storable(this.format, this.device.features))
      throw new ValidationFailure(this.format + ' is not a storage format')
    if ((this.usage & GPUTextureUsage.RENDER_ATTACHMENT) && !renderable(this.format, this.device.features))
      throw new ValidationFailure(this.format + ' is not renderable')
    const maxMips = Math.floor(Math.log2(Math.max(this.width, this.height, this.dimension === '3d' ? this.depthOrArrayLayers : 1))) + 1
    if (this.mipLevelCount < 1 || this.mipLevelCount > maxMips) throw new ValidationFailure('Invalid mipLevelCount')
    for (const f of this.viewFormats)
      if (f !== this.format && f !== info.srgbPair) throw new ValidationFailure('viewFormats may only add the sRGB pair')
    const depthLike = info.depth || info.stencil
    const typeless = depthLike ? (this.usage & GPUTextureUsage.TEXTURE_BINDING ? info.typeless : 0) :
      this.viewFormats.some(f => f !== this.format) ? info.typeless : 0
    const planes = info.stencil ? 3 : info.depth ? 1 : 0
    const dimension = this.dimension === '1d' ? 1 : this.dimension === '3d' ? 3 : 2
    const desc = new Uint32Array([dimension, info.dxgi, typeless, this.width, this.height, this.depthOrArrayLayers,
      this.mipLevelCount, this.sampleCount, this.usage, planes])
    this.device.native.check(this.device.native.api.wgCreateTexture(this.id, desc))
  }
  createView(d: W.GPUTextureViewDescriptor = {}): W.GPUTextureView {
    const view = new D3D12TextureView(this.device, this, d)
    this.device.guard(() => view.create(), () => { view.valid = false })
    return view
  }
  destroy(): undefined {
    if (this.destroyed) return
    this.destroyed = true
    this.forget()
    this.device.native.api.wgRelease(Kind.texture, this.id)
    return
  }
}

export class D3D12TextureView extends Base implements W.GPUTextureView {
  readonly texture: D3D12Texture
  readonly format: W.GPUTextureFormat
  readonly dimension: W.GPUTextureViewDimension
  readonly aspect: W.GPUTextureAspect
  readonly baseMipLevel: number
  readonly mipLevelCount: number
  readonly baseArrayLayer: number
  readonly arrayLayerCount: number
  constructor(device: D3D12Device, texture: D3D12Texture, d: W.GPUTextureViewDescriptor) {
    super(device, Kind.view, d.label)
    this.texture = texture
    this.format = d.format ?? texture.format
    this.aspect = d.aspect ?? 'all'
    const layers = texture.dimension === '3d' ? 1 : texture.depthOrArrayLayers
    this.dimension = d.dimension ?? (texture.dimension === '1d' ? '1d' : texture.dimension === '3d' ? '3d' :
      texture.textureBindingViewDimension ?? (layers > 1 ? '2d-array' : '2d'))
    this.baseMipLevel = d.baseMipLevel ?? 0
    this.mipLevelCount = d.mipLevelCount ?? texture.mipLevelCount - this.baseMipLevel
    this.baseArrayLayer = d.baseArrayLayer ?? 0
    const single = this.dimension === '1d' || this.dimension === '2d' || this.dimension === '3d'
    this.arrayLayerCount = d.arrayLayerCount ?? (single ? 1 : this.dimension === 'cube' ? 6 : layers - this.baseArrayLayer)
  }
  create(): void {
    const t = this.texture
    if (!t.valid || t.destroyed) throw new ValidationFailure('createView on an invalid or destroyed texture')
    const info = formatInfo(this.format)
    if (!info) throw new TypeError('Unknown view format ' + this.format)
    if (this.format !== t.format && !t.viewFormats.includes(this.format))
      throw new ValidationFailure('View format ' + this.format + ' is not in the texture viewFormats')
    if (this.baseMipLevel + this.mipLevelCount > t.mipLevelCount || this.mipLevelCount < 1)
      throw new ValidationFailure('Texture view mip range is outside the texture')
    const layers = t.dimension === '3d' ? 1 : t.depthOrArrayLayers
    if (this.baseArrayLayer + this.arrayLayerCount > layers || this.arrayLayerCount < 1)
      throw new ValidationFailure('Texture view layer range is outside the texture')
    const aspect = this.aspect === 'stencil-only' ? 1 : this.aspect === 'depth-only' ? 2 : 0
    const srv = info.depth || info.stencil ? (aspect === 1 || !info.depth ? info.stencilSrv : info.srv) : info.dxgi
    const single = this.mipLevelCount === 1
    const rtv = !info.depth && !info.stencil && single ? info.dxgi : 0
    const dsv = (info.depth || info.stencil) && single ? info.dsv : 0
    const uav = storable(this.format, t.device.features) && single ? info.dxgi : 0
    const desc = new Uint32Array([srv, viewDimensionCode[this.dimension], this.baseMipLevel, this.mipLevelCount,
      this.baseArrayLayer, this.arrayLayerCount, aspect, rtv, dsv, uav])
    this.device.native.check(this.device.native.api.wgCreateView(this.id, t.id, desc))
  }
}

const addressCode = {'clamp-to-edge': 0, 'repeat': 1, 'mirror-repeat': 2} as const
export const compareCode: Readonly<Record<W.GPUCompareFunction, number>> =
  {'never': 1, 'less': 2, 'equal': 3, 'less-equal': 4, 'greater': 5, 'not-equal': 6, 'greater-equal': 7, 'always': 8}

export class D3D12Sampler extends Base implements W.GPUSampler {
  readonly comparison: boolean
  readonly filtering: boolean
  constructor(device: D3D12Device, d: W.GPUSamplerDescriptor) {
    super(device, Kind.sampler, d.label)
    this.comparison = d.compare !== undefined
    this.filtering = d.magFilter === 'linear' || d.minFilter === 'linear' || d.mipmapFilter === 'linear'
  }
  create(d: W.GPUSamplerDescriptor): void {
    const lod = new Float32Array([d.lodMinClamp ?? 0, d.lodMaxClamp ?? 32])
    const bits = new Uint32Array(lod.buffer)
    const aniso = d.maxAnisotropy ?? 1
    if (aniso < 1) throw new ValidationFailure('maxAnisotropy must be at least 1')
    if (aniso > 1 && (d.magFilter !== 'linear' || d.minFilter !== 'linear' || d.mipmapFilter !== 'linear'))
      throw new ValidationFailure('Anisotropic sampling needs linear filters')
    const desc = new Uint32Array([addressCode[d.addressModeU ?? 'clamp-to-edge'], addressCode[d.addressModeV ?? 'clamp-to-edge'],
      addressCode[d.addressModeW ?? 'clamp-to-edge'], d.magFilter === 'linear' ? 1 : 0, d.minFilter === 'linear' ? 1 : 0,
      d.mipmapFilter === 'linear' ? 1 : 0, d.compare ? compareCode[d.compare] : 0, Math.min(16, Math.floor(aniso)), bits[0], bits[1]])
    this.device.native.check(this.device.native.api.wgCreateSampler(this.id, desc))
  }
}

export type ShaderStageName = 'vertex' | 'fragment' | 'compute'
/** One resource an entry point uses, as gea-wgsl.dll reflects it. */
export interface ReflectedBinding {
  readonly group: number
  readonly entry: W.GPUBindGroupLayoutEntry
}
export interface ReflectedEntry {
  readonly name: string
  readonly hlsl: string
  readonly stage: ShaderStageName
  readonly bindings: readonly ReflectedBinding[]
}
interface Reflection {
  readonly ok: boolean
  readonly messages: W.GPUCompilationMessage[]
  readonly hlsl: string
  /** The module has pipeline-overridable constants: HLSL comes per pipeline. */
  readonly deferred: boolean
  readonly entries: ReflectedEntry[]
}

// The JSON of gea_wgsl_translate, checked field by field.
function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined
}
function text(value: unknown, key: string): string {
  const v = field(value, key)
  return typeof v === 'string' ? v : ''
}
function count(value: unknown, key: string): number {
  const v = field(value, key)
  return typeof v === 'number' ? v : 0
}
function list(value: unknown, key: string): unknown[] {
  const v = field(value, key)
  return Array.isArray(v) ? v : []
}
const viewDimensions: readonly W.GPUTextureViewDimension[] = ['1d', '2d', '2d-array', 'cube', 'cube-array', '3d']
const sampleTypes: readonly W.GPUTextureSampleType[] = ['float', 'unfilterable-float', 'depth', 'sint', 'uint']
function reflectedEntry(raw: unknown): W.GPUBindGroupLayoutEntry | null {
  const binding = count(raw, 'binding')
  const kind = text(raw, 'kind')
  const dimension = viewDimensions.find(d => d === text(raw, 'dimension')) ?? '2d'
  switch (kind) {
    case 'uniform': return {binding, visibility: 0, buffer: {type: 'uniform'}}
    case 'storage': return {binding, visibility: 0, buffer: {type: 'storage'}}
    case 'read-only-storage': return {binding, visibility: 0, buffer: {type: 'read-only-storage'}}
    case 'sampler': return {binding, visibility: 0, sampler: {type: 'filtering'}}
    case 'comparison-sampler': return {binding, visibility: 0, sampler: {type: 'comparison'}}
    case 'texture': return {binding, visibility: 0, texture: {viewDimension: dimension,
      sampleType: sampleTypes.find(t => t === text(raw, 'sampleType')) ?? 'float', multisampled: field(raw, 'multisampled') === true}}
    case 'external-texture': return {binding, visibility: 0, externalTexture: {}}
    case 'storage-texture': {
      const format = text(raw, 'format')
      const access = text(raw, 'access')
      if (!formatInfo(format)) return null
      return {binding, visibility: 0, storageTexture: {format: format as W.GPUTextureFormat, viewDimension: dimension,
        access: access === 'read-write' ? 'read-write' : access === 'read-only' ? 'read-only' : 'write-only'}}
    }
    case 'acceleration-structure': return {binding, visibility: 0, accelerationStructure: {}}
    default: return null
  }
}
function parseReflection(json: string): Reflection {
  const raw: unknown = JSON.parse(json)
  const messages: W.GPUCompilationMessage[] = list(raw, 'messages').map(m => ({
    message: text(m, 'message'), type: text(m, 'type') === 'warning' ? 'warning' : text(m, 'type') === 'info' ? 'info' : 'error',
    lineNum: count(m, 'lineNum'), linePos: count(m, 'linePos'), offset: count(m, 'offset'), length: count(m, 'length')
  }))
  const entries: ReflectedEntry[] = []
  for (const e of list(raw, 'entries')) {
    const stage = text(e, 'stage')
    if (stage !== 'vertex' && stage !== 'fragment' && stage !== 'compute') continue
    const bindings: ReflectedBinding[] = []
    for (const b of list(e, 'bindings')) {
      const entry = reflectedEntry(b)
      if (entry) bindings.push({group: count(b, 'group'), entry})
    }
    entries.push({name: text(e, 'name'), hlsl: text(e, 'hlsl'), stage, bindings})
  }
  return {ok: field(raw, 'ok') === true, messages, hlsl: text(raw, 'hlsl'), deferred: field(raw, 'deferred') === true, entries}
}
/** WGSL to HLSL plus reflection through gea-wgsl.dll. */
export function translateWgsl(native: Native, code: string, constants?: string): Reflection {
  const wgsl = native.wgsl
  if (!wgsl) throw new ValidationFailure('WGSL needs gea-wgsl.dll beside gea-d3d12.dll (built by build.mts with Rust)')
  const started = performance.now()
  const cache = native.cache
  const key = cache ? cache.key(code, native.shaderModel, constants) : ''
  const stored = cache ? cache.read(key) : null
  if (stored !== null) {
    try {
      const reflection = parseReflection(stored)
      native.api.wgCacheRecord(1, performance.now() - started)
      return reflection
    } catch {} // Not JSON after all: translate and rewrite it.
  }
  const encoder = new TextEncoder()
  const bytes = encoder.encode(code)
  const pairs = constants === undefined ? null : encoder.encode(constants)
  const pointer = pairs ? wgsl.gea_wgsl_specialize(bytes, BigInt(bytes.length), native.shaderModel, pairs, BigInt(pairs.length)) :
    wgsl.gea_wgsl_translate(bytes, BigInt(bytes.length), native.shaderModel)
  if (!pointer) throw new ValidationFailure('The WGSL front end returned nothing')
  try {
    const json = toString(pointer)
    const reflection = parseReflection(json)
    native.api.wgCacheRecord(0, performance.now() - started)
    if (cache && reflection.ok) cache.write(key, json)
    return reflection
  } finally {
    wgsl.gea_wgsl_free(pointer)
  }
}

export class D3D12ShaderModule extends Base implements W.GPUShaderModule {
  readonly code: string
  entries: ReflectedEntry[] = []
  /** The HLSL hint: entry points are named by the caller, there is no reflection. */
  hinted = false
  readonly messages: W.GPUCompilationMessage[] = []
  constructor(device: D3D12Device, d: W.GPUShaderModuleDescriptor) {
    super(device, Kind.module, d.label)
    this.code = d.code
  }
  create(d: W.GPUShaderModuleDescriptor): void {
    const hlsl = d.gea?.hlsl
    try {
      if (hlsl !== undefined) {
        this.hinted = true
        this.device.native.check(this.device.native.api.wgCreateShaderModule(this.id, hlsl, 1))
        return
      }
      const reflection = translateWgsl(this.device.native, d.code)
      this.messages.push(...reflection.messages)
      if (!reflection.ok) throw new ValidationFailure(reflection.messages[0]?.message ?? 'WGSL compilation failed')
      this.entries = reflection.entries
      this.deferred = reflection.deferred
      if (this.deferred) return
      this.device.native.check(this.device.native.api.wgCreateShaderModule(this.id, reflection.hlsl, 2))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!this.messages.some(m => m.type === 'error')) this.messages.push({message, type: 'error', lineNum: 0, linePos: 0, offset: 0, length: 0})
      throw error
    }
  }
  /** Overrides: the native module is written per set of pipeline constants. */
  deferred = false
  readonly #specialized = new Map<string, D3D12ShaderModule>()
  /** The module a pipeline compiles: this one, or this one with its overrides applied. */
  specialize(constants: Record<string, W.GPUPipelineConstantValue> | undefined): D3D12ShaderModule {
    const pairs = Object.entries(constants ?? {}).map(([key, value]) => key + '=' + Number(value)).sort().join('\n')
    if (!this.deferred) {
      if (pairs) throw new ValidationFailure('Pipeline constants given for a module without overrides')
      return this
    }
    let module = this.#specialized.get(pairs)
    if (!module) {
      const reflection = translateWgsl(this.device.native, this.code, pairs)
      if (!reflection.ok) throw new ValidationFailure(reflection.messages[0]?.message ?? 'Pipeline constants failed')
      module = new D3D12ShaderModule(this.device, {code: this.code, label: this.label})
      module.entries = reflection.entries
      this.device.native.check(this.device.native.api.wgCreateShaderModule(module.id, reflection.hlsl, 2))
      this.#specialized.set(pairs, module)
    }
    return module
  }
  /** The reflected entry point for a stage, by WGSL name or the stage's only one. */
  reflected(stage: ShaderStageName, name: string | undefined): ReflectedEntry | null {
    if (this.hinted) return null
    const candidates = this.entries.filter(e => e.stage === stage && (name === undefined || e.name === name))
    if (candidates.length === 1) return candidates[0]
    if (!candidates.length) throw new ValidationFailure('Shader module has no ' + stage + ' entry point' + (name ? ' named ' + name : ''))
    throw new ValidationFailure('Shader module needs an explicit ' + stage + ' entryPoint')
  }
  /** The HLSL function name of an entry point. */
  entry(stage: ShaderStageName, name: string | undefined): string {
    if (this.hinted) {
      if (name === undefined) throw new ValidationFailure('HLSL hint modules need an explicit entryPoint')
      return name
    }
    const e = this.reflected(stage, name)
    return e ? e.hlsl : name ?? 'main'
  }
  getCompilationInfo(): Promise<W.GPUCompilationInfo> {
    return Promise.resolve({messages: [...this.messages]})
  }
}

// Bind group layout entry kinds, as WgEntryKind in webgpu.inl.
const EntryKind = {uniform: 1, storage: 2, readOnlyStorage: 3, sampler: 4, comparisonSampler: 5, texture: 6,
  storageTexture: 7, readOnlyStorageTexture: 8, accelerationStructure: 9} as const
export interface LayoutEntry {
  readonly binding: number
  readonly kind: number
  readonly dynamic: boolean
  readonly entry: W.GPUBindGroupLayoutEntry
}
export class D3D12BindGroupLayout extends Base implements W.GPUBindGroupLayout {
  readonly entries: LayoutEntry[] = []
  constructor(device: D3D12Device, d: W.GPUBindGroupLayoutDescriptor) {
    super(device, Kind.groupLayout, d.label)
    for (const e of d.entries) {
      const kinds = [e.buffer, e.sampler, e.texture, e.storageTexture, e.externalTexture, e.accelerationStructure].filter(v => v !== undefined)
      if (kinds.length !== 1) throw new TypeError('A bind group layout entry has exactly one binding type')
      let kind: number
      if (e.buffer) kind = e.buffer.type === 'storage' ? EntryKind.storage : e.buffer.type === 'read-only-storage' ? EntryKind.readOnlyStorage : EntryKind.uniform
      else if (e.sampler) kind = e.sampler.type === 'comparison' ? EntryKind.comparisonSampler : EntryKind.sampler
      else if (e.texture || e.externalTexture) kind = EntryKind.texture
      else if (e.storageTexture) kind = e.storageTexture.access === 'read-only' ? EntryKind.readOnlyStorageTexture : EntryKind.storageTexture
      else kind = EntryKind.accelerationStructure
      this.entries.push({binding: e.binding, kind, dynamic: e.buffer?.hasDynamicOffset === true, entry: e})
    }
    this.entries.sort((a, b) => a.binding - b.binding)
  }
  create(): void {
    if (this.entries.some(e => e.kind === EntryKind.accelerationStructure) && !this.device.features.has('gea-ray-query'))
      throw new ValidationFailure('accelerationStructure bindings need the gea-ray-query feature')
    const words = new Uint32Array(this.entries.length * 6)
    this.entries.forEach((e, i) => {
      const dim = e.entry.texture?.viewDimension ?? e.entry.storageTexture?.viewDimension ?? '2d'
      words.set([e.binding, e.entry.visibility, e.kind, e.dynamic ? 1 : 0, viewDimensionCode[dim], e.entry.texture?.multisampled ? 1 : 0], i * 6)
    })
    this.device.native.check(this.device.native.api.wgCreateBindGroupLayout(this.id, words, this.entries.length))
  }
}
export class D3D12PipelineLayout extends Base implements W.GPUPipelineLayout {
  readonly groups: (D3D12BindGroupLayout | null)[]
  constructor(device: D3D12Device, d: W.GPUPipelineLayoutDescriptor) {
    super(device, Kind.pipelineLayout, d.label)
    this.groups = [...d.bindGroupLayouts].map(l => l ? device.own(l, D3D12BindGroupLayout, 'bind group layout') : null)
  }
  create(): void {
    if (this.groups.length > limits.maxBindGroups) throw new ValidationFailure('Too many bind group layouts')
    for (const g of this.groups) if (g && !g.valid) throw new ValidationFailure('Invalid bind group layout in pipeline layout')
    const ids = new Uint32Array(this.groups.map(g => g ? g.id : 0))
    this.device.native.check(this.device.native.api.wgCreatePipelineLayout(this.id, ids, ids.length))
  }
}
export class D3D12BindGroup extends Base implements W.GPUBindGroup {
  readonly layout: D3D12BindGroupLayout
  readonly resources: object[] = []
  constructor(device: D3D12Device, d: W.GPUBindGroupDescriptor) {
    super(device, Kind.group, d.label)
    this.layout = device.own(d.layout, D3D12BindGroupLayout, 'bind group layout')
  }
  create(d: W.GPUBindGroupDescriptor): void {
    if (!this.layout.valid) throw new ValidationFailure('Invalid bind group layout')
    const entries = [...d.entries]
    if (entries.length !== this.layout.entries.length) throw new ValidationFailure('Bind group entries do not match the layout')
    const words = new Uint32Array(entries.length * 6)
    entries.forEach((e, i) => {
      const slot = this.layout.entries.find(l => l.binding === e.binding)
      if (!slot) throw new ValidationFailure('Binding ' + e.binding + ' is not in the bind group layout')
      let id: number, offset = 0, size = -1
      const r = e.resource
      if (slot.kind <= EntryKind.readOnlyStorage) {
        const binding = r instanceof D3D12Buffer ? {buffer: r} : r as W.GPUBufferBinding
        const buffer = this.device.own(binding.buffer, D3D12Buffer, 'buffer')
        if (!buffer.valid || buffer.destroyed) throw new ValidationFailure('Invalid buffer in bind group')
        const need = slot.kind === EntryKind.uniform ? GPUBufferUsage.UNIFORM : GPUBufferUsage.STORAGE
        if (!(buffer.usage & need)) throw new ValidationFailure('Bound buffer lacks ' + (need === GPUBufferUsage.UNIFORM ? 'UNIFORM' : 'STORAGE') + ' usage')
        offset = binding.offset ?? 0
        size = binding.size ?? buffer.size - offset
        if (offset % 256) throw new ValidationFailure('Buffer binding offsets must be multiples of 256')
        if (offset + size > buffer.size) throw new ValidationFailure('Buffer binding range is outside the buffer')
        id = buffer.id
        this.resources.push(buffer)
      } else if (slot.kind === EntryKind.sampler || slot.kind === EntryKind.comparisonSampler) {
        const sampler = this.device.own(r, D3D12Sampler, 'sampler')
        id = sampler.id
        this.resources.push(sampler)
      } else if (slot.kind === EntryKind.accelerationStructure) {
        const accel = this.device.own(r, D3D12AccelerationStructure, 'acceleration structure')
        if (!accel.valid || accel.destroyed) throw new ValidationFailure('Invalid acceleration structure in bind group')
        id = accel.id
        this.resources.push(accel)
      } else {
        const view = r instanceof D3D12ExternalTexture ? r.view : this.device.own(r, D3D12TextureView, 'texture view')
        if (!view.valid || view.texture.destroyed) throw new ValidationFailure('Invalid texture view in bind group')
        const need = slot.kind === EntryKind.texture ? GPUTextureUsage.TEXTURE_BINDING : GPUTextureUsage.STORAGE_BINDING
        if (!(view.texture.usage & need)) throw new ValidationFailure('Bound texture lacks ' + (need === GPUTextureUsage.TEXTURE_BINDING ? 'TEXTURE_BINDING' : 'STORAGE_BINDING') + ' usage')
        id = view.id
        this.resources.push(view)
      }
      const s = size < 0 ? 0xffffffff : size
      words.set([e.binding, id, offset >>> 0, Math.floor(offset / 0x100000000), s >>> 0, size < 0 ? 0xffffffff : Math.floor(s / 0x100000000)], i * 6)
    })
    this.device.native.check(this.device.native.api.wgCreateBindGroup(this.id, this.layout.id, words, entries.length))
  }
}
export class D3D12ExternalTexture extends Base implements W.GPUExternalTexture {
  readonly view: D3D12TextureView
  constructor(device: D3D12Device, view: D3D12TextureView) {
    super(device, 0, undefined)
    this.view = view
  }
}

const topologyCode = {'point-list': 0, 'line-list': 1, 'line-strip': 2, 'triangle-list': 3, 'triangle-strip': 4} as const
const blendFactors: readonly W.GPUBlendFactor[] = ['zero', 'one', 'src', 'one-minus-src', 'src-alpha', 'one-minus-src-alpha',
  'dst', 'one-minus-dst', 'dst-alpha', 'one-minus-dst-alpha', 'src-alpha-saturated', 'constant', 'one-minus-constant',
  'src1', 'one-minus-src1', 'src1-alpha', 'one-minus-src1-alpha']
const blendOps: readonly W.GPUBlendOperation[] = ['add', 'subtract', 'reverse-subtract', 'min', 'max']
const stencilOps: readonly W.GPUStencilOperation[] = ['keep', 'zero', 'replace', 'invert', 'increment-clamp',
  'decrement-clamp', 'increment-wrap', 'decrement-wrap']

interface Stage {
  readonly module: D3D12ShaderModule
  readonly stage: ShaderStageName
  readonly entryPoint: string | undefined
  readonly visibility: number
}
abstract class Pipeline extends Base {
  layout: D3D12PipelineLayout | null = null
  /** The root signature the native pipeline replays with; held so GC cannot release it first. */
  rootLayout: D3D12PipelineLayout | null = null
  readonly autoGroups: D3D12BindGroupLayout[] = []
  getBindGroupLayout(index: number): W.GPUBindGroupLayout {
    const group = this.layout ? this.layout.groups[index] : this.autoGroups[index]
    if (!group) {
      this.device.reportValidation('getBindGroupLayout index ' + index + ' is out of range')
      const invalid = new D3D12BindGroupLayout(this.device, {entries: []})
      invalid.valid = false
      return invalid
    }
    return group
  }
  // layout: 'auto' from the resources each stage's entry point uses, as
  // the WGSL front end reflects them.
  resolveLayout(layout: W.GPUPipelineLayout | W.GPUAutoLayoutMode, stages: Stage[]): D3D12PipelineLayout {
    if (layout !== 'auto') return this.device.own(layout, D3D12PipelineLayout, 'pipeline layout')
    const groups: W.GPUBindGroupLayoutEntry[][] = []
    for (const {module, stage, entryPoint, visibility} of stages) {
      const reflected = module.reflected(stage, entryPoint)
      if (!reflected) throw new ValidationFailure("layout: 'auto' needs a WGSL module; HLSL hint modules have no reflection")
      for (const {group, entry} of reflected.bindings) {
        const list = groups[group] ?? (groups[group] = [])
        const existing = list.find(e => e.binding === entry.binding)
        if (existing) existing.visibility |= visibility
        else list.push({...entry, visibility})
      }
    }
    // Samplers paired with unfilterable textures stay filtering: D3D12 does not care.
    const layouts: D3D12BindGroupLayout[] = []
    for (let g = 0; g < groups.length; g++) {
      const l = this.device.createBindGroupLayout({entries: groups[g] ?? []})
      if (!(l instanceof D3D12BindGroupLayout) || !l.valid) throw new ValidationFailure('Cannot derive layout: auto')
      layouts.push(l)
    }
    this.autoGroups.push(...layouts)
    const result = this.device.createPipelineLayout({bindGroupLayouts: layouts})
    return this.device.own(result, D3D12PipelineLayout, 'pipeline layout')
  }
}
export class D3D12RenderPipeline extends Pipeline implements W.GPURenderPipeline {
  colorFormats: (W.GPUTextureFormat | null)[] = []
  depthFormat: W.GPUTextureFormat | null = null
  sampleCount = 1
  constructor(device: D3D12Device, d: W.GPURenderPipelineDescriptor) { super(device, Kind.render, d.label) }
  /** async: validate now, compile on a native worker (Native.settle waits for it). */
  create(d: W.GPURenderPipelineDescriptor, async = false): void {
    const vertex = this.device.own(d.vertex.module, D3D12ShaderModule, 'shader module').specialize(d.vertex.constants)
    const fragment = d.fragment ? this.device.own(d.fragment.module, D3D12ShaderModule, 'shader module').specialize(d.fragment.constants) : null
    const stages: Stage[] = [{module: vertex, stage: 'vertex', entryPoint: d.vertex.entryPoint, visibility: GPUShaderStage.VERTEX}]
    if (fragment && d.fragment) stages.push({module: fragment, stage: 'fragment', entryPoint: d.fragment.entryPoint, visibility: GPUShaderStage.FRAGMENT})
    const layout = this.resolveLayout(d.layout, stages)
    if (d.layout !== 'auto') this.layout = layout
    this.rootLayout = layout
    const p = d.primitive ?? {}
    const topology = p.topology ?? 'triangle-list'
    if (p.stripIndexFormat && topology !== 'line-strip' && topology !== 'triangle-strip')
      throw new ValidationFailure('stripIndexFormat needs a strip topology')
    const words: number[] = [layout.id, vertex.id, fragment ? fragment.id : 0, topologyCode[topology],
      p.stripIndexFormat === 'uint32' ? 32 : p.stripIndexFormat === 'uint16' ? 16 : 0,
      p.frontFace === 'cw' ? 1 : 0, p.cullMode === 'front' ? 1 : p.cullMode === 'back' ? 2 : 0, p.unclippedDepth ? 1 : 0]
    const ds = d.depthStencil
    const f32 = (v: number): number => new Uint32Array(new Float32Array([v]).buffer)[0]
    const face = (s: W.GPUStencilFaceState | undefined): number[] => [compareCode[s?.compare ?? 'always'],
      stencilOps.indexOf(s?.failOp ?? 'keep'), stencilOps.indexOf(s?.depthFailOp ?? 'keep'), stencilOps.indexOf(s?.passOp ?? 'keep')]
    if (ds) {
      const info = formatInfo(ds.format)
      if (!info || !(info.depth || info.stencil)) throw new ValidationFailure('depthStencil.format must be a depth/stencil format')
      this.depthFormat = ds.format
      words.push(info.dsv, ds.depthWriteEnabled ? 1 : 0, compareCode[ds.depthCompare ?? 'always'], ...face(ds.stencilFront),
        ...face(ds.stencilBack), (ds.depthBias ?? 0) | 0, f32(ds.depthBiasSlopeScale ?? 0), f32(ds.depthBiasClamp ?? 0),
        (ds.stencilReadMask ?? 0xffffffff) & 0xff, (ds.stencilWriteMask ?? 0xffffffff) & 0xff)
    } else words.push(0, 0, 8, 8, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0, 0xff, 0xff)
    const ms = d.multisample ?? {}
    this.sampleCount = ms.count ?? 1
    words.push(this.sampleCount, (ms.mask ?? 0xffffffff) >>> 0, ms.alphaToCoverageEnabled ? 1 : 0)
    const targets = fragment && d.fragment ? [...d.fragment.targets] : []
    words.push(targets.length)
    for (const t of targets) {
      if (!t) {
        this.colorFormats.push(null)
        words.push(0, 0, 0, 1, 0, 0, 1, 0, 0)
        continue
      }
      const info = formatInfo(t.format)
      if (!info || !renderable(t.format, this.device.features) || info.depth || info.stencil) throw new ValidationFailure(t.format + ' is not a colour target format')
      this.colorFormats.push(t.format)
      const b = t.blend
      words.push(info.dxgi, b ? 1 : 0, blendOps.indexOf(b?.color.operation ?? 'add'), blendFactors.indexOf(b?.color.srcFactor ?? 'one'),
        blendFactors.indexOf(b?.color.dstFactor ?? 'zero'), blendOps.indexOf(b?.alpha.operation ?? 'add'),
        blendFactors.indexOf(b?.alpha.srcFactor ?? 'one'), blendFactors.indexOf(b?.alpha.dstFactor ?? 'zero'), t.writeMask ?? 0xf)
    }
    const buffers = [...(d.vertex.buffers ?? [])]
    words.push(buffers.length)
    for (const b of buffers) {
      if (!b) {
        words.push(0, 0, 0)
        continue
      }
      const attributes = [...b.attributes]
      words.push(b.arrayStride, b.stepMode === 'instance' ? 1 : 0, attributes.length)
      for (const a of attributes) words.push(vertexFormats[a.format][0], a.offset, a.shaderLocation)
    }
    const entries = vertex.entry('vertex', d.vertex.entryPoint) + '\n' + (fragment && d.fragment ? fragment.entry('fragment', d.fragment.entryPoint) : '')
    const packed = new Uint32Array(words.map(v => v >>> 0))
    const api = this.device.native.api
    this.device.native.check(async ? api.wgCreateRenderPipelineAsync(this.id, packed, packed.length, entries) :
      api.wgCreateRenderPipeline(this.id, packed, packed.length, entries))
  }
}
export class D3D12ComputePipeline extends Pipeline implements W.GPUComputePipeline {
  constructor(device: D3D12Device, d: W.GPUComputePipelineDescriptor) { super(device, Kind.compute, d.label) }
  create(d: W.GPUComputePipelineDescriptor, async = false): void {
    const module = this.device.own(d.compute.module, D3D12ShaderModule, 'shader module').specialize(d.compute.constants)
    const layout = this.resolveLayout(d.layout, [{module, stage: 'compute', entryPoint: d.compute.entryPoint, visibility: GPUShaderStage.COMPUTE}])
    if (d.layout !== 'auto') this.layout = layout
    this.rootLayout = layout
    const api = this.device.native.api
    const create = async ? api.wgCreateComputePipelineAsync : api.wgCreateComputePipeline
    this.device.native.check(create(this.id, layout.id, module.id, 0, module.entry('compute', d.compute.entryPoint)))
  }
}
export class D3D12QuerySet extends Base implements W.GPUQuerySet {
  readonly type: W.GPUQueryType
  readonly count: number
  constructor(device: D3D12Device, d: W.GPUQuerySetDescriptor) {
    super(device, Kind.query, d.label)
    this.type = d.type
    this.count = d.count
  }
  create(): void {
    if (this.type === 'timestamp' && !this.device.features.has('timestamp-query'))
      throw new ValidationFailure('Timestamp queries need the timestamp-query feature')
    this.device.native.check(this.device.native.api.wgCreateQuerySet(this.id, this.type === 'timestamp' ? 1 : 0, this.count))
  }
  destroy(): undefined {
    return
  }
}

/**
 * gea-ray-query: one bottom level holding every geometry, one identity
 * instance on top. Built on the queue timeline when created or rebuilt,
 * reading the buffers' contents at that point of the queue.
 */
export class D3D12AccelerationStructure extends Base implements W.GPUAccelerationStructure {
  readonly triangleCount: number
  readonly words: Uint32Array
  readonly buffers: D3D12Buffer[] = []
  destroyed = false
  constructor(device: D3D12Device, d: W.GPUAccelerationStructureDescriptor) {
    super(device, Kind.acceleration, d.label)
    const geometries = [...d.geometries]
    this.words = new Uint32Array(1 + geometries.length * 11)
    this.words[0] = geometries.length
    let triangles = 0
    geometries.forEach((g, i) => {
      const vertices = device.own(g.vertexBuffer, D3D12Buffer, 'vertex buffer')
      const indices = g.indexBuffer ? device.own(g.indexBuffer, D3D12Buffer, 'index buffer') : null
      const vertexOffset = g.vertexOffset ?? 0, indexOffset = g.indexOffset ?? 0
      const bits = indices ? (g.indexFormat ?? 'uint32') === 'uint16' ? 16 : 32 : 0
      const corners = indices ? g.indexCount ?? 0 : g.vertexCount
      triangles += Math.floor(corners / 3)
      this.buffers.push(vertices)
      if (indices) this.buffers.push(indices)
      this.words.set([vertices.id, vertexOffset >>> 0, Math.floor(vertexOffset / 0x100000000), g.vertexStride ?? 12, g.vertexCount,
        indices ? indices.id : 0, indexOffset >>> 0, Math.floor(indexOffset / 0x100000000), bits, indices ? corners : 0,
        g.opaque === false ? 0 : 1], 1 + i * 11)
    })
    this.triangleCount = triangles
  }
  create(): void {
    if (!this.device.features.has('gea-ray-query')) throw new ValidationFailure('createAccelerationStructure needs the gea-ray-query feature')
    if (this.words[0] === 0) throw new ValidationFailure('An acceleration structure needs at least one geometry')
    const readable = GPUBufferUsage.VERTEX | GPUBufferUsage.INDEX | GPUBufferUsage.STORAGE
    for (const b of this.buffers) {
      if (!b.valid || b.destroyed) throw new ValidationFailure('Invalid or destroyed geometry buffer')
      if (!(b.usage & readable)) throw new ValidationFailure('Geometry buffers need VERTEX, INDEX or STORAGE usage')
      if (b.mapState !== 'unmapped') throw new ValidationFailure('Geometry buffers must be unmapped')
    }
    this.device.native.check(this.device.native.api.wgCreateAccelerationStructure(this.id, this.words, this.words.length))
  }
  rebuild(): undefined {
    this.device.guard(() => {
      if (!this.valid || this.destroyed) throw new ValidationFailure('rebuild of an invalid or destroyed acceleration structure')
      this.create()
    }, () => undefined)
    return
  }
  destroy(): undefined {
    if (this.destroyed) return
    this.destroyed = true
    this.forget()
    this.device.native.api.wgRelease(Kind.acceleration, this.id)
    return
  }
}

// ---------------------------------------------------------------- queue

export class D3D12Queue implements W.GPUQueue {
  label = ''
  readonly device: D3D12Device
  constructor(device: D3D12Device) { this.device = device }
  submit(commandBuffers: Iterable<W.GPUCommandBuffer>): undefined {
    const buffers = [...commandBuffers].map(b => this.device.own(b, D3D12CommandBuffer, 'command buffer'))
    this.device.guard(() => {
      let total = 0
      for (const b of buffers) {
        if (b.submitted) throw new ValidationFailure('A command buffer can be submitted once')
        if (!b.valid) throw new ValidationFailure('Invalid command buffer: ' + b.error)
        b.validateResources()
        total += b.words.length
      }
      for (const b of buffers) b.submitted = true
      if (!total) return
      const words = new Uint32Array(total)
      let at = 0
      for (const b of buffers) {
        words.set(b.words, at)
        at += b.words.length
      }
      this.device.native.check(this.device.native.api.wgSubmit(words, words.length))
    }, () => undefined)
    this.device.native.pump()
    return
  }
  onSubmittedWorkDone(): Promise<undefined> {
    // Includes queue writes since the last submit; polled, never a blocking wait.
    const fence = this.device.native.api.wgSignal()
    this.device.native.pump()
    if (fence < 0) return Promise.reject(new DOMExceptionLike(toString(this.device.native.api.wgError()), 'OperationError'))
    return this.device.native.whenDone(fence).then(() => undefined)
  }
  writeBuffer(buffer: W.GPUBuffer, bufferOffset: number, data: ArrayBufferView | ArrayBuffer, dataOffset = 0, size?: number): undefined {
    this.device.guard(() => {
      const b = this.device.own(buffer, D3D12Buffer, 'buffer')
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      const element = data instanceof ArrayBuffer ? 1 : elementSize(data)
      const start = dataOffset * element
      const count = size === undefined ? bytes.byteLength - start : size * element
      if (!b.valid || b.destroyed) throw new ValidationFailure('writeBuffer to an invalid or destroyed buffer')
      if (!(b.usage & GPUBufferUsage.COPY_DST)) throw new ValidationFailure('writeBuffer target lacks COPY_DST usage')
      if (start < 0 || count < 0 || start + count > bytes.byteLength) throw new DOMExceptionLike('writeBuffer data range', 'OperationError')
      if (count % 4 || bufferOffset % 4) throw new ValidationFailure('writeBuffer size and offset must be multiples of 4')
      if (bufferOffset + count > b.size) throw new ValidationFailure('writeBuffer range is outside the buffer')
      if (count) this.device.native.check(this.device.native.api.wgWriteBuffer(b.id, bufferOffset, bytes.subarray(start, start + count), count))
    }, () => undefined)
    return
  }
  writeTexture(destination: W.GPUTexelCopyTextureInfo, data: ArrayBufferView | ArrayBuffer, layout: W.GPUTexelCopyBufferLayout, size: W.GPUExtent3D): undefined {
    this.device.guard(() => {
      const t = this.device.own(destination.texture, D3D12Texture, 'texture')
      if (!t.valid || t.destroyed) throw new ValidationFailure('writeTexture to an invalid or destroyed texture')
      if (!(t.usage & GPUTextureUsage.COPY_DST)) throw new ValidationFailure('writeTexture target lacks COPY_DST usage')
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      const [x, y, z] = origin3(destination.origin)
      const [w, h, d] = extent(size)
      const offset = layout.offset ?? 0
      const aspect = destination.aspect === 'stencil-only' ? 1 : destination.aspect === 'depth-only' ? 2 : 0
      const desc = new Uint32Array([t.id, destination.mipLevel ?? 0, x, y, z, aspect, w, h, d, layout.bytesPerRow ?? 0, layout.rowsPerImage ?? 0])
      const view = bytes.subarray(offset)
      this.device.native.check(this.device.native.api.wgWriteTexture(0, desc, view, view.byteLength))
    }, () => undefined)
    return
  }
  copyExternalImageToTexture(source: W.GPUCopyExternalImageSourceInfo, destination: W.GPUCopyExternalImageDestInfo, size: W.GPUExtent3D): undefined {
    const image = hostPixels(source.source, 'copyExternalImageToTexture')
    const [w, h] = extent(size)
    const [ox, oy] = (() => {
      const o = source.origin
      if (!o) return [0, 0]
      if (Array.isArray(o)) {
        const list: readonly number[] = o
        return [list[0] ?? 0, list[1] ?? 0]
      }
      const dict = o as W.GPUOrigin2DDict
      return [dict.x ?? 0, dict.y ?? 0]
    })()
    if (ox < 0 || oy < 0 || ox + w > image.width || oy + h > image.height)
      throw new DOMException('copyExternalImageToTexture: the copy (' + ox + ',' + oy + ' ' + w + 'x' + h +
        ') exceeds the ' + image.width + 'x' + image.height + ' source', 'OperationError')
    // flipY: the bottom row of the source region lands in the first row.
    const sourceRow = (row: number): number => source.flipY ? oy + h - 1 - row : oy + row
    const texture = this.device.own(destination.texture, D3D12Texture, 'texture')
    const format = texture.format
    const premultiply = destination.premultipliedAlpha === true
    const bgra = format.startsWith('bgra8')
    const src = image.data
    // A host raster as it is: its row pitch, channel order and alpha form.
    const stride = image.rowBytes ?? image.width * 4
    const sourceBgra = image.format === 'bgra8unorm'
    const sourcePremultiplied = image.premultiplied === true
    if (stride < image.width * 4 || (oy + h - 1) * stride + (ox + w) * 4 > src.byteLength)
      throw new DOMException('copyExternalImageToTexture: the ' + image.width + 'x' + image.height + ' source with ' + stride +
        '-byte rows is larger than its data', 'OperationError')
    // The region's rows in order (flipped when asked), RGBA8: the source rows
    // themselves when they are contiguous, else one row copy each.
    const region = (): Uint8Array => {
      if (!source.flipY && ox === 0 && w === image.width)
        return new Uint8Array(src.buffer, src.byteOffset + oy * stride, h * stride)
      const rows = new Uint8Array(w * h * 4)
      for (let row = 0; row < h; row++) {
        const at = sourceRow(row) * stride + ox * 4
        rows.set(src.subarray(at, at + w * 4), row * w * 4)
      }
      return rows
    }
    if (format.startsWith('rgba8') || bgra) {
      // Rows go from the source straight into the upload heap; flipY,
      // premultiplication and the BGRA swap happen there, natively.
      this.device.guard(() => {
        if (!texture.valid || texture.destroyed) throw new ValidationFailure('copyExternalImageToTexture to an invalid or destroyed texture')
        if (!(texture.usage & GPUTextureUsage.COPY_DST))
          throw new ValidationFailure('copyExternalImageToTexture target lacks COPY_DST usage')
        const [x, y, z] = origin3(destination.origin)
        // An immutable source of 64 KiB or more (its store is off the JavaScript heap, never moved) is converted on
        // worker threads after this returns, and held until the list with its copy has executed; any other is in the
        // upload page before this returns.
        const owned = image.immutable === true && src.byteLength >= 65536
        const flags = (source.flipY ? 1 : 0) | (premultiply && !sourcePremultiplied ? 2 : 0) | (bgra !== sourceBgra ? 4 : 0) |
          (!premultiply && sourcePremultiplied ? 8 : 0) | (owned ? 16 : 0)
        const desc = new Uint32Array([texture.id, destination.mipLevel ?? 0, x, y, w, h, stride, ox, oy, flags, z])
        const bytes = new Uint8Array(src.buffer, src.byteOffset, src.byteLength)
        const native = this.device.native
        // Retained before the call: a close() of the source right after this returns must not free the memory.
        const release = owned && typeof image.retain === 'function' ? image.retain() : undefined
        const fence = native.api.wgCopyImage(desc, bytes, bytes.byteLength)
        if (fence > 0) native.holdSource(fence, src, release)
        else {
          release?.()
          if (fence < 0) native.check(0)
        }
      }, () => undefined)
      return
    }
    let out: ArrayBufferView
    let rowBytes: number
    if (format === 'rgba16float' || format === 'rgba32float') {
      const half = format === 'rgba16float'
      const pixels = region()
      const values = half ? new Uint16Array(w * h * 4) : new Float32Array(w * h * 4)
      const halves = half ? Array.from({length: 256}, (_, i) => toHalf(i / 255)) : []
      // Source channel order and alpha form, as the RGBA8 path handles them natively.
      const order = sourceBgra ? [2, 1, 0, 3] : [0, 1, 2, 3]
      const scale = premultiply === sourcePremultiplied ? 0 : premultiply ? 1 : -1
      for (let i = 0; i < w * h * 4; i += 4) {
        const a = pixels[i + 3] / 255
        for (let c = 0; c < 4; c++) {
          const byte = pixels[i + order[c]]
          let v = byte / 255
          if (c < 3 && scale > 0) v *= a
          else if (c < 3 && scale < 0) v = a ? Math.min(1, v / a) : 0
          values[i + c] = half ? (c < 3 && scale ? toHalf(v) : halves[byte]) : v
        }
      }
      out = values
      rowBytes = w * (half ? 8 : 16)
    } else {
      this.device.reportValidation('copyExternalImageToTexture does not support ' + format)
      return
    }
    this.writeTexture(destination, out, {bytesPerRow: rowBytes, rowsPerImage: h}, [w, h, 1])
    return
  }
}
/** A GPUHostImage: what the layer's copyExternalImageToTexture reads (an ImageData, or an object shaped like one). */
function isHostImage(value: object): value is W.GPUHostImage {
  return 'width' in value && typeof value.width === 'number' && 'height' in value && typeof value.height === 'number' &&
    'data' in value && (value.data instanceof Uint8Array || value.data instanceof Uint8ClampedArray)
}
/** A 2D context's readback: CanvasRenderingContext2D and OffscreenCanvasRenderingContext2D. */
interface Context2DLike {
  getImageData(x: number, y: number, width: number, height: number): object
  drawImage(image: object, x: number, y: number): void
}
function isContext2D(value: unknown): value is Context2DLike {
  return typeof value === 'object' && value !== null && typeof Reflect.get(value, 'getImageData') === 'function' &&
    typeof Reflect.get(value, 'drawImage') === 'function'
}
function number(value: object, key: string): number | null {
  const v: unknown = Reflect.get(value, key)
  return typeof v === 'number' ? v : null
}
function call(value: object, key: string, ...args: unknown[]): unknown {
  const f: unknown = Reflect.get(value, key)
  if (typeof f !== 'function') throw new TypeError(key + ' is not a function')
  return Reflect.apply(f, value, args)
}
function sourceName(value: unknown): string {
  if (typeof value !== 'object' || value === null) return typeof value
  const ctor: unknown = Reflect.get(value, 'constructor')
  const name: unknown = typeof ctor === 'function' ? Reflect.get(ctor, 'name') : undefined
  return typeof name === 'string' && name ? name : 'Object'
}
/** A 2D canvas to draw a decoded image into: OffscreenCanvas, else document.createElement('canvas'). */
function scratchCanvas(width: number, height: number): object | null {
  const Offscreen: unknown = Reflect.get(globalThis, 'OffscreenCanvas')
  if (typeof Offscreen === 'function') {
    const canvas: unknown = Reflect.construct(Offscreen, [width, height])
    if (typeof canvas === 'object' && canvas !== null) return canvas
  }
  const document: unknown = Reflect.get(globalThis, 'document')
  if (typeof document !== 'object' || document === null) return null
  const canvas = call(document, 'createElement', 'canvas')
  if (typeof canvas !== 'object' || canvas === null) return null
  Reflect.set(canvas, 'width', width)
  Reflect.set(canvas, 'height', height)
  return canvas
}
/**
 * A host's own way to hand over a source's decoded pixels without a draw
 * and readback: a method under this symbol returning `{width, height, data}`
 * (straight-alpha RGBA8 rows; or its own raster as is, described by
 * `rowBytes`, `format: 'bgra8unorm'` and `premultiplied: true`), or null when
 * it has none (an <img> not decoded yet). The layer calls it on every source
 * before anything else.
 */
export const hostPixelsSymbol: unique symbol = Symbol.for('gea.hostPixels')
/** Pixels an <img> was drawn and read back into, by the image, while its src and size stay the same. */
const drawnImages = new WeakMap<object, {key: string, pixels: W.GPUHostImage}>()
/**
 * The straight-alpha RGBA8 pixels of a WebGPU image source, read through
 * structural interfaces (no DOM types here; a Node host such as
 * @geastack/core/node-dom provides the objects):
 * - any source with a `Symbol.for('gea.hostPixels')` method (hostPixelsSymbol);
 * - ImageData, and an ImageBitmap carrying `data` (node-dom's does);
 * - HTMLCanvasElement and OffscreenCanvas with a 2D context (getImageData);
 * - HTMLImageElement, decoded (`complete`, `naturalWidth`): drawn into a 2D
 *   canvas from the host (OffscreenCanvas or document.createElement('canvas'))
 *   and read back, once per image and src. This call is synchronous, so the
 *   global createImageBitmap (a promise) cannot serve it.
 * Anything else is a TypeError naming the source.
 */
function hostPixels(source: unknown, what: string): W.GPUHostImage {
  if (typeof source !== 'object' || source === null) throw new TypeError(what + ': the source is ' + sourceName(source) + ', not an image')
  const own: unknown = Reflect.get(source, hostPixelsSymbol)
  if (typeof own === 'function') {
    const pixels: unknown = Reflect.apply(own, source, [])
    if (typeof pixels === 'object' && pixels !== null && isHostImage(pixels)) return pixels
  }
  if (isHostImage(source)) return source
  const kind = sourceName(source)
  const readContext = (context: unknown, width: number, height: number): W.GPUHostImage | null => {
    if (!isContext2D(context)) return null
    const pixels = context.getImageData(0, 0, width, height)
    return isHostImage(pixels) ? pixels : null
  }
  const naturalWidth = number(source, 'naturalWidth'), naturalHeight = number(source, 'naturalHeight')
  if (naturalWidth !== null && naturalHeight !== null) {
    if (Reflect.get(source, 'complete') === false || !naturalWidth || !naturalHeight)
      throw new DOMException(what + ': the ' + kind + ' is not decoded', 'InvalidStateError')
    const key = String(Reflect.get(source, 'currentSrc') ?? Reflect.get(source, 'src') ?? '') + ' ' + naturalWidth + 'x' + naturalHeight
    const drawn = drawnImages.get(source)
    if (drawn && drawn.key === key) return drawn.pixels
    const canvas = scratchCanvas(naturalWidth, naturalHeight)
    const context = canvas ? call(canvas, 'getContext', '2d') : null
    if (isContext2D(context)) context.drawImage(source, 0, 0)
    const pixels = readContext(context, naturalWidth, naturalHeight)
    if (pixels) {
      // This readback is the layer's own and nothing writes it again.
      const own: W.GPUHostImage = {width: pixels.width, height: pixels.height, data: pixels.data, rowBytes: pixels.rowBytes,
        format: pixels.format, premultiplied: pixels.premultiplied, immutable: true}
      drawnImages.set(source, {key, pixels: own})
      return own
    }
    throw new TypeError(what + ': reading a ' + kind + ' needs a host 2D canvas (OffscreenCanvas or document.createElement)')
  }
  const width = number(source, 'width'), height = number(source, 'height')
  if (width !== null && height !== null && typeof Reflect.get(source, 'getContext') === 'function') {
    const pixels = readContext(call(source, 'getContext', '2d'), width, height)
    if (pixels) return pixels
    throw new TypeError(what + ': the ' + kind + ' has no 2D context to read (a WebGL or WebGPU canvas cannot be copied)')
  }
  throw new TypeError(what + ': ' + kind + ' is not a source the Direct3D 12 layer copies (ImageData, ImageBitmap with data, ' +
    'a decoded HTMLImageElement, a 2D HTMLCanvasElement or OffscreenCanvas)')
}
function elementSize(view: ArrayBufferView): number {
  return 'BYTES_PER_ELEMENT' in view && typeof view.BYTES_PER_ELEMENT === 'number' ? view.BYTES_PER_ELEMENT : 1
}
export function toHalf(value: number): number {
  const f = new Float32Array([value])
  const x = new Uint32Array(f.buffer)[0]
  const sign = (x >>> 16) & 0x8000
  const exp = ((x >>> 23) & 0xff) - 127 + 15
  const mant = x & 0x7fffff
  if (exp <= 0) return sign
  if (exp >= 31) return sign | 0x7c00
  return sign | (exp << 10) | (mant >>> 13)
}

// ---------------------------------------------------------------- device

interface Scope { readonly filter: W.GPUErrorFilter, error: GPUError | null }

export class D3D12Device extends EventTarget implements W.GPUDevice {
  label: string
  readonly native: Native
  readonly features: W.GPUSupportedFeatures
  readonly limits: W.GPUSupportedLimits
  readonly adapterInfo: W.GPUAdapterInfo
  readonly queue: D3D12Queue
  readonly lost: Promise<W.GPUDeviceLostInfo>
  onuncapturederror: W.GPUDevice['onuncapturederror'] = null
  #scopes: Scope[] = []
  #lose: (info: W.GPUDeviceLostInfo) => void = () => {}
  destroyed = false
  /** Set by the adapter when gea-dlss was requested (webgpu-dlss.mts). */
  dlss: Dlss<W.GPUTexture> | null = null
  constructor(native: Native, features: Iterable<string>, adapterInfo: W.GPUAdapterInfo, label?: string) {
    super()
    this.native = native
    this.label = label ?? ''
    this.features = new Features(features)
    this.limits = limits
    this.adapterInfo = adapterInfo
    this.queue = new D3D12Queue(this)
    this.lost = new Promise(resolve => { this.#lose = resolve })
  }
  /** Narrow a caller-supplied object to this layer's class, or fail validation. */
  own<T extends object>(value: unknown, type: abstract new (...args: never[]) => T, what: string): T {
    if (value instanceof type) return value
    throw new ValidationFailure('Expected a ' + what + ' created by this device')
  }
  reportValidation(message: string): void { this.#report(new GPUValidationError(message)) }
  #report(error: GPUError): void {
    const filter: W.GPUErrorFilter = error instanceof GPUOutOfMemoryError ? 'out-of-memory' :
      error instanceof GPUInternalError ? 'internal' : 'validation'
    for (let i = this.#scopes.length - 1; i >= 0; i--) {
      const scope = this.#scopes[i]
      if (scope.filter !== filter) continue
      scope.error ??= error
      return
    }
    const event = new GPUUncapturedErrorEvent('uncapturederror', {error})
    this.dispatchEvent(event)
    if (this.onuncapturederror) this.onuncapturederror(event)
    else if (!this.listenerCount) process.emitWarning('WebGPU: ' + error.message, 'GPUValidationError')
  }
  listenerCount = 0
  override addEventListener(...args: Parameters<EventTarget['addEventListener']>): void {
    if (args[0] === 'uncapturederror') this.listenerCount++
    super.addEventListener(...args)
  }
  /** Runs a creation or command step; turns failures into scoped errors. */
  guard<T>(step: () => T, fallback: () => T): T {
    try {
      return step()
    } catch (error) {
      if (error instanceof TypeError) throw error
      const message = error instanceof Error ? error.message : String(error)
      if (/out of memory|E_OUTOFMEMORY|0x8007000E/i.test(message)) this.#report(new GPUOutOfMemoryError(message))
      else this.#report(new GPUValidationError(message))
      return fallback()
    }
  }
  pushErrorScope(filter: W.GPUErrorFilter): undefined {
    this.#scopes.push({filter, error: null})
    return
  }
  popErrorScope(): Promise<GPUError | null> {
    const scope = this.#scopes.pop()
    if (!scope) return Promise.reject(new DOMExceptionLike('popErrorScope with an empty stack', 'OperationError'))
    return Promise.resolve(scope.error)
  }
  destroy(): undefined {
    if (this.destroyed) return
    this.destroyed = true
    this.#lose({reason: 'destroyed', message: 'Device destroyed'})
    return
  }
  createBuffer(d: W.GPUBufferDescriptor): W.GPUBuffer {
    const b = new D3D12Buffer(this, d)
    this.guard(() => b.create(d), () => b.invalidate())
    return b
  }
  createTexture(d: W.GPUTextureDescriptor): W.GPUTexture {
    const t = new D3D12Texture(this, d)
    this.guard(() => t.create(), () => { t.valid = false })
    return t
  }
  createSampler(d: W.GPUSamplerDescriptor = {}): W.GPUSampler {
    const s = new D3D12Sampler(this, d)
    this.guard(() => s.create(d), () => { s.valid = false })
    return s
  }
  importExternalTexture(d: W.GPUExternalTextureDescriptor): W.GPUExternalTexture {
    const image = hostPixels(d.source, 'importExternalTexture')
    const texture = this.createTexture({size: [image.width, image.height], format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST})
    this.queue.copyExternalImageToTexture({source: image}, {texture}, [image.width, image.height])
    const view = this.own(texture.createView(), D3D12TextureView, 'texture view')
    return new D3D12ExternalTexture(this, view)
  }
  createBindGroupLayout(d: W.GPUBindGroupLayoutDescriptor): W.GPUBindGroupLayout {
    const l = new D3D12BindGroupLayout(this, d)
    this.guard(() => l.create(), () => { l.valid = false })
    return l
  }
  createPipelineLayout(d: W.GPUPipelineLayoutDescriptor): W.GPUPipelineLayout {
    return this.guard(() => {
      const l = new D3D12PipelineLayout(this, d)
      this.guard(() => l.create(), () => { l.valid = false })
      return l
    }, () => {
      const l = new D3D12PipelineLayout(this, {bindGroupLayouts: []})
      l.valid = false
      return l
    })
  }
  createBindGroup(d: W.GPUBindGroupDescriptor): W.GPUBindGroup {
    return this.guard(() => {
      const g = new D3D12BindGroup(this, d)
      this.guard(() => g.create(d), () => { g.valid = false })
      return g
    }, () => {
      const g = new D3D12BindGroup(this, {layout: new D3D12BindGroupLayout(this, {entries: []}), entries: []})
      g.valid = false
      return g
    })
  }
  createShaderModule(d: W.GPUShaderModuleDescriptor): W.GPUShaderModule {
    const m = new D3D12ShaderModule(this, d)
    this.guard(() => m.create(d), () => { m.valid = false })
    return m
  }
  createRenderPipeline(d: W.GPURenderPipelineDescriptor): W.GPURenderPipeline {
    const p = new D3D12RenderPipeline(this, d)
    this.guard(() => p.create(d), () => { p.valid = false })
    return p
  }
  createComputePipeline(d: W.GPUComputePipelineDescriptor): W.GPUComputePipeline {
    const p = new D3D12ComputePipeline(this, d)
    this.guard(() => p.create(d), () => { p.valid = false })
    return p
  }
  // Validation runs now; DXC and pipeline creation run on native worker
  // threads, so several async creates compile in parallel.
  createRenderPipelineAsync(d: W.GPURenderPipelineDescriptor): Promise<W.GPURenderPipeline> {
    const p = new D3D12RenderPipeline(this, d)
    return this.#settle(p, () => p.create(d, true))
  }
  createComputePipelineAsync(d: W.GPUComputePipelineDescriptor): Promise<W.GPUComputePipeline> {
    const p = new D3D12ComputePipeline(this, d)
    return this.#settle(p, () => p.create(d, true))
  }
  #settle<P extends Pipeline>(p: P, start: () => void): Promise<P> {
    try {
      start()
    } catch (error) {
      p.valid = false
      return Promise.reject(new GPUPipelineError(error instanceof Error ? error.message : String(error), {reason: 'validation'}))
    }
    return this.native.settle(p.id).then(() => p, (error: unknown) => {
      p.valid = false
      throw new GPUPipelineError(error instanceof Error ? error.message : String(error), {reason: 'internal'})
    })
  }
  createCommandEncoder(d: W.GPUCommandEncoderDescriptor = {}): W.GPUCommandEncoder {
    return new D3D12CommandEncoder(this, d.label)
  }
  createRenderBundleEncoder(d: W.GPURenderBundleEncoderDescriptor): W.GPURenderBundleEncoder {
    return new D3D12RenderBundleEncoder(this, d)
  }
  createQuerySet(d: W.GPUQuerySetDescriptor): W.GPUQuerySet {
    const q = new D3D12QuerySet(this, d)
    this.guard(() => q.create(), () => { q.valid = false })
    return q
  }
  createAccelerationStructure(d: W.GPUAccelerationStructureDescriptor): W.GPUAccelerationStructure {
    const a = new D3D12AccelerationStructure(this, d)
    this.guard(() => a.create(), () => { a.valid = false })
    return a
  }
}
