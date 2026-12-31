// Command encoders record one word stream per command buffer; the queue
// hands all streams of a submit to native in a single call, where
// webgpu-replay.inl turns them into D3D12 commands. Opcodes match WgOp.
import type * as W from './webgpu-types.mts'
import {GPUBufferUsage, GPUTextureUsage} from './webgpu-constants.mts'
import {colorOf, extent, origin3, ValidationFailure, D3D12Buffer, D3D12BindGroup, D3D12ComputePipeline, D3D12QuerySet,
  D3D12RenderPipeline, D3D12Texture, D3D12TextureView, type D3D12Device} from './webgpu-device.mts'

export const Op = {
  beginRender: 1, endRender: 2, beginCompute: 3, endCompute: 4, setRender: 5, setCompute: 6, setGroup: 7,
  setVertex: 8, setIndex: 9, viewport: 10, scissor: 11, blendConstant: 12, stencilReference: 13, draw: 14,
  drawIndexed: 15, drawIndirect: 16, drawIndexedIndirect: 17, dispatch: 18, dispatchIndirect: 19,
  beginOcclusion: 20, endOcclusion: 21, copyBuffer: 22, copyBufferToTexture: 23, copyTextureToBuffer: 24,
  copyTexture: 25, clearBuffer: 26, resolveQuery: 27, writeTimestamp: 28
} as const
const none = 0xffffffff

class Words {
  data = new Uint32Array(256)
  floats = new Float32Array(this.data.buffer)
  length = 0
  reserve(n: number): void {
    if (this.length + n <= this.data.length) return
    let size = this.data.length * 2
    while (size < this.length + n) size *= 2
    const next = new Uint32Array(size)
    next.set(this.data.subarray(0, this.length))
    this.data = next
    this.floats = new Float32Array(next.buffer)
  }
  u(v: number): void {
    this.reserve(1)
    this.data[this.length++] = v >>> 0
  }
  i(v: number): void { this.u(v | 0) }
  f(v: number): void {
    this.reserve(1)
    this.floats[this.length++] = v
  }
  q(v: number): void {
    this.u(v >>> 0)
    this.u(Math.floor(v / 0x100000000))
  }
  words(): Uint32Array { return this.data.slice(0, this.length) }
  append(other: Uint32Array): void {
    this.reserve(other.length)
    this.data.set(other, this.length)
    this.length += other.length
  }
}

export class D3D12CommandBuffer implements W.GPUCommandBuffer {
  label: string
  readonly words: Uint32Array
  readonly valid: boolean
  readonly error: string
  readonly refs: readonly object[]
  submitted = false
  constructor(label: string, words: Uint32Array, valid: boolean, error: string, refs: readonly object[]) {
    this.label = label
    this.words = words
    this.valid = valid
    this.error = error
    this.refs = refs
  }
  validateResources(): void {
    for (const r of this.refs) {
      if (r instanceof D3D12Buffer && (r.destroyed || r.mapState !== 'unmapped'))
        throw new ValidationFailure('A command buffer uses a destroyed or mapped buffer')
      if (r instanceof D3D12Texture && r.destroyed) throw new ValidationFailure('A command buffer uses a destroyed texture')
    }
  }
}

// Shared recording state of encoders, passes and bundles.
class Recorder {
  readonly device: D3D12Device
  readonly out = new Words()
  readonly refs: object[] = []
  error = ''
  constructor(device: D3D12Device) { this.device = device }
  fail(message: string): void {
    if (!this.error) this.error = message
  }
  step(body: () => void): undefined {
    try {
      body()
    } catch (error) {
      if (error instanceof TypeError) throw error
      this.fail(error instanceof Error ? error.message : String(error))
    }
    return
  }
  hold<T extends object>(value: T): T {
    this.refs.push(value)
    return value
  }
  buffer(value: W.GPUBuffer, usage: number, what: string): D3D12Buffer {
    const b = this.hold(this.device.own(value, D3D12Buffer, 'buffer'))
    if (!b.valid) throw new ValidationFailure('Invalid buffer used as ' + what)
    if (!(b.usage & usage)) throw new ValidationFailure(what + ' buffer lacks the required usage')
    return b
  }
}

class Binding {
  readonly r: Recorder
  constructor(r: Recorder) { this.r = r }
  setBindGroup(index: number, group: W.GPUBindGroup | null, offsets?: Iterable<number> | Uint32Array, start = 0, length?: number): undefined {
    return this.r.step(() => {
      if (index >= 4) throw new ValidationFailure('Bind group index must be below 4')
      const list: number[] = offsets instanceof Uint32Array ?
        Array.from(offsets.subarray(start, start + (length ?? offsets.length - start))) : [...(offsets ?? [])]
      const g = group ? this.r.hold(this.r.device.own(group, D3D12BindGroup, 'bind group')) : null
      if (g && !g.valid) throw new ValidationFailure('Invalid bind group')
      if (g && list.length !== g.layout.entries.filter(e => e.dynamic).length)
        throw new ValidationFailure('Dynamic offset count does not match the bind group layout')
      if (list.some(o => o % 256)) throw new ValidationFailure('Dynamic offsets must be multiples of 256')
      const o = this.r.out
      o.u(Op.setGroup)
      o.u(index)
      o.u(g ? g.id : 0)
      o.u(list.length)
      for (const v of list) o.u(v)
    })
  }
  pushDebugGroup(_label: string): undefined { return }
  popDebugGroup(): undefined { return }
  insertDebugMarker(_label: string): undefined { return }
}

class RenderCommands extends Binding {
  pipeline: D3D12RenderPipeline | null = null
  setPipeline(pipeline: W.GPURenderPipeline): undefined {
    return this.r.step(() => {
      const p = this.r.hold(this.r.device.own(pipeline, D3D12RenderPipeline, 'render pipeline'))
      if (!p.valid) throw new ValidationFailure('Invalid render pipeline')
      this.pipeline = p
      this.r.out.u(Op.setRender)
      this.r.out.u(p.id)
    })
  }
  setIndexBuffer(buffer: W.GPUBuffer, format: W.GPUIndexFormat, offset = 0, size?: number): undefined {
    return this.r.step(() => {
      const b = this.r.buffer(buffer, GPUBufferUsage.INDEX, 'index')
      const o = this.r.out
      o.u(Op.setIndex)
      o.u(b.id)
      o.u(format === 'uint32' ? 32 : 16)
      o.q(offset)
      if (size === undefined) {
        o.u(none)
        o.u(none)
      } else o.q(size)
    })
  }
  setVertexBuffer(slot: number, buffer: W.GPUBuffer | null, offset = 0, size?: number): undefined {
    return this.r.step(() => {
      const b = buffer ? this.r.buffer(buffer, GPUBufferUsage.VERTEX, 'vertex') : null
      const o = this.r.out
      o.u(Op.setVertex)
      o.u(slot)
      o.u(b ? b.id : 0)
      o.q(offset)
      if (size === undefined) {
        o.u(none)
        o.u(none)
      } else o.q(size)
    })
  }
  draw(vertexCount: number, instanceCount = 1, firstVertex = 0, firstInstance = 0): undefined {
    return this.r.step(() => {
      if (!this.pipeline) throw new ValidationFailure('draw without a pipeline')
      const o = this.r.out
      o.u(Op.draw)
      o.u(vertexCount)
      o.u(instanceCount)
      o.u(firstVertex)
      o.u(firstInstance)
    })
  }
  drawIndexed(indexCount: number, instanceCount = 1, firstIndex = 0, baseVertex = 0, firstInstance = 0): undefined {
    return this.r.step(() => {
      if (!this.pipeline) throw new ValidationFailure('drawIndexed without a pipeline')
      const o = this.r.out
      o.u(Op.drawIndexed)
      o.u(indexCount)
      o.u(instanceCount)
      o.u(firstIndex)
      o.i(baseVertex)
      o.u(firstInstance)
    })
  }
  drawIndirect(buffer: W.GPUBuffer, offset: number): undefined {
    return this.r.step(() => {
      if (!this.pipeline) throw new ValidationFailure('drawIndirect without a pipeline')
      if (offset % 4) throw new ValidationFailure('Indirect offsets must be multiples of 4')
      const b = this.r.buffer(buffer, GPUBufferUsage.INDIRECT, 'indirect')
      this.r.out.u(Op.drawIndirect)
      this.r.out.u(b.id)
      this.r.out.q(offset)
    })
  }
  drawIndexedIndirect(buffer: W.GPUBuffer, offset: number): undefined {
    return this.r.step(() => {
      if (!this.pipeline) throw new ValidationFailure('drawIndexedIndirect without a pipeline')
      if (offset % 4) throw new ValidationFailure('Indirect offsets must be multiples of 4')
      const b = this.r.buffer(buffer, GPUBufferUsage.INDIRECT, 'indirect')
      this.r.out.u(Op.drawIndexedIndirect)
      this.r.out.u(b.id)
      this.r.out.q(offset)
    })
  }
  /** gea-multi-draw-indirect: `count` consecutive indirect draws. */
  multiDrawIndirect(buffer: W.GPUBuffer, offset: number, count: number, indexed = false): undefined {
    const stride = indexed ? 20 : 16
    for (let i = 0; i < count; i++) {
      if (indexed) this.drawIndexedIndirect(buffer, offset + i * stride)
      else this.drawIndirect(buffer, offset + i * stride)
    }
    return
  }
}

export class D3D12RenderPassEncoder extends RenderCommands implements W.GPURenderPassEncoder {
  label: string
  readonly encoder: D3D12CommandEncoder
  readonly occlusion: D3D12QuerySet | null
  #query = -1
  #ended = false
  constructor(encoder: D3D12CommandEncoder, r: Recorder, label: string | undefined, occlusion: D3D12QuerySet | null) {
    super(r)
    this.encoder = encoder
    this.label = label ?? ''
    this.occlusion = occlusion
  }
  setViewport(x: number, y: number, width: number, height: number, minDepth: number, maxDepth: number): undefined {
    return this.r.step(() => {
      if (width < 0 || height < 0 || minDepth < 0 || maxDepth > 1 || minDepth > maxDepth) throw new ValidationFailure('Invalid viewport')
      const o = this.r.out
      o.u(Op.viewport)
      for (const v of [x, y, width, height, minDepth, maxDepth]) o.f(v)
    })
  }
  setScissorRect(x: number, y: number, width: number, height: number): undefined {
    return this.r.step(() => {
      const o = this.r.out
      o.u(Op.scissor)
      for (const v of [x, y, width, height]) o.u(v)
    })
  }
  setBlendConstant(color: W.GPUColor): undefined {
    return this.r.step(() => {
      this.r.out.u(Op.blendConstant)
      for (const v of colorOf(color)) this.r.out.f(v)
    })
  }
  setStencilReference(reference: number): undefined {
    return this.r.step(() => {
      this.r.out.u(Op.stencilReference)
      this.r.out.u(reference)
    })
  }
  beginOcclusionQuery(index: number): undefined {
    return this.r.step(() => {
      if (!this.occlusion) throw new ValidationFailure('Render pass has no occlusionQuerySet')
      if (this.#query >= 0) throw new ValidationFailure('An occlusion query is already active')
      if (index >= this.occlusion.count) throw new ValidationFailure('Occlusion query index out of range')
      this.#query = index
      this.r.out.u(Op.beginOcclusion)
      this.r.out.u(index)
    })
  }
  endOcclusionQuery(): undefined {
    return this.r.step(() => {
      if (this.#query < 0) throw new ValidationFailure('No active occlusion query')
      this.r.out.u(Op.endOcclusion)
      this.r.out.u(this.#query)
      this.#query = -1
    })
  }
  executeBundles(bundles: Iterable<W.GPURenderBundle>): undefined {
    return this.r.step(() => {
      for (const b of bundles) {
        const bundle = this.r.hold(this.r.device.own(b, D3D12RenderBundle, 'render bundle'))
        if (!bundle.valid) throw new ValidationFailure('Invalid render bundle: ' + bundle.error)
        this.r.refs.push(...bundle.refs)
        this.r.out.append(bundle.words)
      }
      // Bundles leave no state behind.
      this.pipeline = null
    })
  }
  end(): undefined {
    if (this.#ended) {
      this.r.fail('end() called twice')
      return
    }
    this.#ended = true
    if (this.#query >= 0) this.r.fail('Render pass ended with an active occlusion query')
    this.r.out.u(Op.endRender)
    this.encoder.passEnded()
    return
  }
}

export class D3D12ComputePassEncoder extends Binding implements W.GPUComputePassEncoder {
  label: string
  readonly encoder: D3D12CommandEncoder
  pipeline: D3D12ComputePipeline | null = null
  #ended = false
  constructor(encoder: D3D12CommandEncoder, r: Recorder, label: string | undefined) {
    super(r)
    this.encoder = encoder
    this.label = label ?? ''
  }
  setPipeline(pipeline: W.GPUComputePipeline): undefined {
    return this.r.step(() => {
      const p = this.r.hold(this.r.device.own(pipeline, D3D12ComputePipeline, 'compute pipeline'))
      if (!p.valid) throw new ValidationFailure('Invalid compute pipeline')
      this.pipeline = p
      this.r.out.u(Op.setCompute)
      this.r.out.u(p.id)
    })
  }
  dispatchWorkgroups(x: number, y = 1, z = 1): undefined {
    return this.r.step(() => {
      if (!this.pipeline) throw new ValidationFailure('dispatchWorkgroups without a pipeline')
      const max = this.r.device.limits.maxComputeWorkgroupsPerDimension
      if (x > max || y > max || z > max) throw new ValidationFailure('Workgroup count exceeds maxComputeWorkgroupsPerDimension')
      const o = this.r.out
      o.u(Op.dispatch)
      o.u(x)
      o.u(y)
      o.u(z)
    })
  }
  dispatchWorkgroupsIndirect(buffer: W.GPUBuffer, offset: number): undefined {
    return this.r.step(() => {
      if (!this.pipeline) throw new ValidationFailure('dispatchWorkgroupsIndirect without a pipeline')
      const b = this.r.buffer(buffer, GPUBufferUsage.INDIRECT, 'indirect')
      this.r.out.u(Op.dispatchIndirect)
      this.r.out.u(b.id)
      this.r.out.q(offset)
    })
  }
  end(): undefined {
    if (this.#ended) {
      this.r.fail('end() called twice')
      return
    }
    this.#ended = true
    this.r.out.u(Op.endCompute)
    this.encoder.passEnded()
    return
  }
}

export class D3D12RenderBundle implements W.GPURenderBundle {
  label: string
  readonly words: Uint32Array
  readonly refs: readonly object[]
  readonly valid: boolean
  readonly error: string
  constructor(label: string, words: Uint32Array, refs: readonly object[], valid: boolean, error: string) {
    this.label = label
    this.words = words
    this.refs = refs
    this.valid = valid
    this.error = error
  }
}
export class D3D12RenderBundleEncoder extends RenderCommands implements W.GPURenderBundleEncoder {
  label: string
  constructor(device: D3D12Device, d: W.GPURenderBundleEncoderDescriptor) {
    super(new Recorder(device))
    this.label = d.label ?? ''
  }
  finish(d: W.GPURenderBundleDescriptor = {}): W.GPURenderBundle {
    return new D3D12RenderBundle(d.label ?? this.label, this.r.out.words(), this.r.refs, !this.r.error, this.r.error)
  }
}

function texelInfo(r: Recorder, info: W.GPUTexelCopyTextureInfo, usage: number, what: string): [D3D12Texture, number, number, number, number, number] {
  const t = r.hold(r.device.own(info.texture, D3D12Texture, 'texture'))
  if (!t.valid) throw new ValidationFailure('Invalid texture used as ' + what)
  if (!(t.usage & usage)) throw new ValidationFailure(what + ' texture lacks ' + (usage === GPUTextureUsage.COPY_SRC ? 'COPY_SRC' : 'COPY_DST'))
  const mip = info.mipLevel ?? 0
  if (mip >= t.mipLevelCount) throw new ValidationFailure('Copy mip level is outside the texture')
  const [x, y, z] = origin3(info.origin)
  const aspect = info.aspect === 'stencil-only' ? 1 : info.aspect === 'depth-only' ? 2 : 0
  return [t, mip, x, y, z, aspect]
}

export class D3D12CommandEncoder implements W.GPUCommandEncoder {
  label: string
  readonly r: Recorder
  #open = false
  #finished = false
  constructor(device: D3D12Device, label: string | undefined) {
    this.r = new Recorder(device)
    this.label = label ?? ''
  }
  passEnded(): void { this.#open = false }
  #outside(what: string): void {
    if (this.#open) throw new ValidationFailure(what + ' while a pass is open')
    if (this.#finished) throw new ValidationFailure(what + ' after finish()')
  }
  #timestamps(t: W.GPURenderPassTimestampWrites | undefined): [number, number, number] {
    if (!t) return [0, none, none]
    const q = this.r.hold(this.r.device.own(t.querySet, D3D12QuerySet, 'query set'))
    if (q.type !== 'timestamp') throw new ValidationFailure('timestampWrites needs a timestamp query set')
    const begin = t.beginningOfPassWriteIndex, end = t.endOfPassWriteIndex
    if ((begin ?? 0) >= q.count || (end ?? 0) >= q.count) throw new ValidationFailure('Timestamp index out of range')
    return [q.id, begin ?? none, end ?? none]
  }
  beginRenderPass(d: W.GPURenderPassDescriptor): W.GPURenderPassEncoder {
    let occlusion: D3D12QuerySet | null = null
    const pass = (): D3D12RenderPassEncoder => new D3D12RenderPassEncoder(this, this.r, d.label, occlusion)
    this.r.step(() => {
      this.#outside('beginRenderPass')
      const colors = [...d.colorAttachments]
      const o = this.r.out
      const words = new Words()
      words.u(Op.beginRender)
      words.u(colors.length)
      let size: [number, number] | null = null
      const match = (view: D3D12TextureView): void => {
        const w = Math.max(1, view.texture.width >> view.baseMipLevel), h = Math.max(1, view.texture.height >> view.baseMipLevel)
        if (size && (size[0] !== w || size[1] !== h)) throw new ValidationFailure('Render pass attachments differ in size')
        size = [w, h]
      }
      for (const c of colors) {
        if (!c) {
          for (let i = 0; i < 5; i++) words.u(i === 2 ? none : 0)
          for (let i = 0; i < 4; i++) words.f(0)
          continue
        }
        const view = this.r.hold(this.r.device.own(c.view, D3D12TextureView, 'texture view'))
        if (!view.valid || view.texture.destroyed) throw new ValidationFailure('Invalid colour attachment view')
        if (!(view.texture.usage & GPUTextureUsage.RENDER_ATTACHMENT)) throw new ValidationFailure('Colour attachment lacks RENDER_ATTACHMENT usage')
        match(view)
        const resolve = c.resolveTarget ? this.r.hold(this.r.device.own(c.resolveTarget, D3D12TextureView, 'texture view')) : null
        if (resolve && view.texture.sampleCount === 1) throw new ValidationFailure('resolveTarget needs a multisampled attachment')
        const is3d = view.dimension === '3d'
        if (is3d && c.depthSlice === undefined) throw new ValidationFailure('A 3D colour attachment needs depthSlice')
        if (!is3d && c.depthSlice !== undefined) throw new ValidationFailure('depthSlice is only for 3D colour attachments')
        words.u(view.id)
        words.u(resolve ? resolve.id : 0)
        words.u(c.depthSlice ?? none)
        words.u(c.loadOp === 'clear' ? 1 : 0)
        words.u(c.storeOp === 'discard' ? 1 : 0)
        for (const v of colorOf(c.clearValue)) words.f(v)
      }
      const ds = d.depthStencilAttachment
      if (ds) {
        const view = this.r.hold(this.r.device.own(ds.view, D3D12TextureView, 'texture view'))
        if (!view.valid || view.texture.destroyed) throw new ValidationFailure('Invalid depth attachment view')
        const info = view.texture.info
        if (!info.depth && !info.stencil) throw new ValidationFailure('Depth attachment must have a depth or stencil format')
        match(view)
        words.u(view.id)
        words.u(ds.depthLoadOp === 'clear' ? 1 : 0)
        words.u(ds.depthStoreOp === 'discard' ? 1 : 0)
        words.f(ds.depthClearValue ?? 0)
        words.u(ds.depthReadOnly ? 1 : 0)
        words.u(ds.stencilLoadOp === 'clear' ? 1 : 0)
        words.u(ds.stencilStoreOp === 'discard' ? 1 : 0)
        words.u(ds.stencilClearValue ?? 0)
        words.u(ds.stencilReadOnly ? 1 : 0)
      } else for (let i = 0; i < 9; i++) words.u(0)
      if (d.occlusionQuerySet) {
        occlusion = this.r.hold(this.r.device.own(d.occlusionQuerySet, D3D12QuerySet, 'query set'))
        if (occlusion.type !== 'occlusion') throw new ValidationFailure('occlusionQuerySet must be an occlusion query set')
      }
      words.u(occlusion ? occlusion.id : 0)
      for (const v of this.#timestamps(d.timestampWrites)) words.u(v)
      if (!size) throw new ValidationFailure('A render pass needs at least one attachment')
      o.append(words.words())
      this.#open = true
    })
    return pass()
  }
  beginComputePass(d: W.GPUComputePassDescriptor = {}): W.GPUComputePassEncoder {
    this.r.step(() => {
      this.#outside('beginComputePass')
      this.r.out.u(Op.beginCompute)
      for (const v of this.#timestamps(d.timestampWrites)) this.r.out.u(v)
      this.#open = true
    })
    return new D3D12ComputePassEncoder(this, this.r, d.label)
  }
  copyBufferToBuffer(source: W.GPUBuffer, a: number | W.GPUBuffer, b?: W.GPUBuffer | number, c?: number, e?: number): undefined {
    return this.r.step(() => {
      this.#outside('copyBufferToBuffer')
      let sourceOffset = 0, destination: W.GPUBuffer, destinationOffset = 0, size: number | undefined
      if (typeof a === 'number') {
        sourceOffset = a
        if (b === undefined || typeof b === 'number') throw new TypeError('copyBufferToBuffer needs a destination buffer')
        destination = b
        destinationOffset = c ?? 0
        size = e
      } else {
        destination = a
        size = typeof b === 'number' ? b : undefined
      }
      const s = this.r.buffer(source, GPUBufferUsage.COPY_SRC, 'copy source')
      const d = this.r.buffer(destination, GPUBufferUsage.COPY_DST, 'copy destination')
      const count = size ?? s.size - sourceOffset
      if (count % 4 || sourceOffset % 4 || destinationOffset % 4) throw new ValidationFailure('Buffer copies must be 4-byte aligned')
      if (sourceOffset + count > s.size || destinationOffset + count > d.size) throw new ValidationFailure('Buffer copy range is outside a buffer')
      if (s === d) throw new ValidationFailure('Buffer copies need two different buffers')
      const o = this.r.out
      o.u(Op.copyBuffer)
      o.u(s.id)
      o.q(sourceOffset)
      o.u(d.id)
      o.q(destinationOffset)
      o.q(count)
    })
  }
  copyBufferToTexture(source: W.GPUTexelCopyBufferInfo, destination: W.GPUTexelCopyTextureInfo, size: W.GPUExtent3D): undefined {
    return this.r.step(() => {
      this.#outside('copyBufferToTexture')
      const b = this.r.buffer(source.buffer, GPUBufferUsage.COPY_SRC, 'copy source')
      const [t, mip, x, y, z, aspect] = texelInfo(this.r, destination, GPUTextureUsage.COPY_DST, 'copy destination')
      const [w, h, d] = extent(size)
      if (source.bytesPerRow !== undefined && source.bytesPerRow % 256) throw new ValidationFailure('bytesPerRow must be a multiple of 256')
      const o = this.r.out
      o.u(Op.copyBufferToTexture)
      o.u(b.id)
      o.q(source.offset ?? 0)
      o.u(source.bytesPerRow ?? 0)
      o.u(source.rowsPerImage ?? 0)
      for (const v of [t.id, mip, x, y, z, aspect, w, h, d]) o.u(v)
    })
  }
  copyTextureToBuffer(source: W.GPUTexelCopyTextureInfo, destination: W.GPUTexelCopyBufferInfo, size: W.GPUExtent3D): undefined {
    return this.r.step(() => {
      this.#outside('copyTextureToBuffer')
      const [t, mip, x, y, z, aspect] = texelInfo(this.r, source, GPUTextureUsage.COPY_SRC, 'copy source')
      const b = this.r.buffer(destination.buffer, GPUBufferUsage.COPY_DST, 'copy destination')
      const [w, h, d] = extent(size)
      if (destination.bytesPerRow !== undefined && destination.bytesPerRow % 256) throw new ValidationFailure('bytesPerRow must be a multiple of 256')
      if (t.sampleCount > 1) throw new ValidationFailure('Multisampled textures cannot be copied to buffers')
      const o = this.r.out
      o.u(Op.copyTextureToBuffer)
      for (const v of [t.id, mip, x, y, z, aspect]) o.u(v)
      o.u(b.id)
      o.q(destination.offset ?? 0)
      o.u(destination.bytesPerRow ?? 0)
      o.u(destination.rowsPerImage ?? 0)
      for (const v of [w, h, d]) o.u(v)
    })
  }
  copyTextureToTexture(source: W.GPUTexelCopyTextureInfo, destination: W.GPUTexelCopyTextureInfo, size: W.GPUExtent3D): undefined {
    return this.r.step(() => {
      this.#outside('copyTextureToTexture')
      const a = texelInfo(this.r, source, GPUTextureUsage.COPY_SRC, 'copy source')
      const b = texelInfo(this.r, destination, GPUTextureUsage.COPY_DST, 'copy destination')
      if (a[0].sampleCount !== b[0].sampleCount) throw new ValidationFailure('Texture copies need equal sample counts')
      const [w, h, d] = extent(size)
      const o = this.r.out
      o.u(Op.copyTexture)
      for (const v of [a[0].id, a[1], a[2], a[3], a[4], a[5], b[0].id, b[1], b[2], b[3], b[4], b[5], w, h, d]) o.u(v)
    })
  }
  clearBuffer(buffer: W.GPUBuffer, offset = 0, size?: number): undefined {
    return this.r.step(() => {
      this.#outside('clearBuffer')
      const b = this.r.buffer(buffer, GPUBufferUsage.COPY_DST, 'clear')
      const count = size ?? b.size - offset
      if (offset % 4 || count % 4 || offset + count > b.size) throw new ValidationFailure('clearBuffer range is invalid')
      const o = this.r.out
      o.u(Op.clearBuffer)
      o.u(b.id)
      o.q(offset)
      o.q(count)
    })
  }
  resolveQuerySet(querySet: W.GPUQuerySet, first: number, count: number, destination: W.GPUBuffer, offset: number): undefined {
    return this.r.step(() => {
      this.#outside('resolveQuerySet')
      const q = this.r.hold(this.r.device.own(querySet, D3D12QuerySet, 'query set'))
      const b = this.r.buffer(destination, GPUBufferUsage.QUERY_RESOLVE, 'query resolve')
      if (first + count > q.count) throw new ValidationFailure('resolveQuerySet range is outside the query set')
      if (offset % 256) throw new ValidationFailure('resolveQuerySet destinationOffset must be a multiple of 256')
      if (offset + count * 8 > b.size) throw new ValidationFailure('resolveQuerySet destination is too small')
      const o = this.r.out
      o.u(Op.resolveQuery)
      o.u(q.id)
      o.u(first)
      o.u(count)
      o.u(b.id)
      o.q(offset)
    })
  }
  writeTimestamp(querySet: W.GPUQuerySet, index: number): undefined {
    return this.r.step(() => {
      this.#outside('writeTimestamp')
      const q = this.r.hold(this.r.device.own(querySet, D3D12QuerySet, 'query set'))
      if (q.type !== 'timestamp' || index >= q.count) throw new ValidationFailure('Invalid writeTimestamp query')
      this.r.out.u(Op.writeTimestamp)
      this.r.out.u(q.id)
      this.r.out.u(index)
    })
  }
  pushDebugGroup(_label: string): undefined { return }
  popDebugGroup(): undefined { return }
  insertDebugMarker(_label: string): undefined { return }
  finish(d: W.GPUCommandBufferDescriptor = {}): W.GPUCommandBuffer {
    if (this.#open) this.r.fail('finish() while a pass is open')
    if (this.#finished) this.r.fail('finish() called twice')
    this.#finished = true
    if (this.r.error) this.r.device.reportValidation(this.r.error)
    return new D3D12CommandBuffer(d.label ?? this.label, this.r.out.words(), !this.r.error, this.r.error, this.r.refs)
  }
}
