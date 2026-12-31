import type {Driver} from './driver.mts'
import {GlBuffer,GlVertexArray,own,ownOrNull,type Gl} from './gl.mts'

export type BinarySource = ArrayBufferView | ArrayBufferLike

// Keep the bytes required for indexed topology conversion, pixel-buffer
// readback and uniforms. Vertex buffers live on the GPU once uploaded.
export function dataView(source: BinarySource, offset = 0, length = 0): Uint8Array {
  const data = ArrayBuffer.isView(source) ? source : new Uint8Array(source)
  const size = 'BYTES_PER_ELEMENT' in data && typeof data.BYTES_PER_ELEMENT === 'number' ? data.BYTES_PER_ELEMENT || 1 : 1
  const start = offset * size, bytes = length ? length * size : data.byteLength - start
  if (start < 0 || bytes < 0 || start + bytes > data.byteLength) throw RangeError('Outside source buffer')
  return new Uint8Array(data.buffer, data.byteOffset + start, bytes)
}

export interface UploadStats {uploads: number, uploadBytes: number, largestUpload: number}
interface Converted {id: number, b?: GlBuffer | null, revision?: number, first?: number, type?: number, count?: number, output: number}
export interface Buffers {
  listStrips: boolean
  buffer(target: number): GlBuffer | null
  resolveRead(b: GlBuffer | null): void
  ensureGpu(b: GlBuffer): void
  gpuWritten(b: GlBuffer): void
  copy(src: GlBuffer, srcOffset: number, dst: GlBuffer, dstOffset: number, size: number): void
  /** Indexed UNIFORM_BUFFER bindings. */
  readonly groups: (GlBuffer | null)[]
  readonly defaults: Float32Array
  topology(s: Uint32Array, mode: number, count: number, first: number, type: number): void
  readonly stats: UploadStats
  readonly array: GlVertexArray
}

const asBuffer = (b: WebGLBuffer | null) => ownOrNull(b, GlBuffer, 'WebGLBuffer')

export function installBuffers(gl: Gl, driver: Driver): Buffers {
  const {api, check, ptr} = driver
  const stats: UploadStats = {uploads: 0, uploadBytes: 0, largestUpload: 0}
  function record(size: number) {
    stats.uploads++
    stats.uploadBytes += size
    stats.largestUpload = Math.max(stats.largestUpload, size)
  }
  let next = 1
  const targets = new Map<number, GlBuffer | null>(), groups: (GlBuffer | null)[] = []
  const defaults = new Float32Array(32 * 4)
  for (let i = 3; i < defaults.length; i += 4) defaults[i] = 1
  const main = new GlVertexArray(ptr)
  let array = main
  const arrays = new Set([main])
  gl.createVertexArray = () => {
    const vao = new GlVertexArray(ptr)
    arrays.add(vao)
    return vao
  }
  gl.deleteVertexArray = handle => {
    const vao = ownOrNull(handle, GlVertexArray, 'WebGLVertexArrayObject')
    if (!vao) return
    if (array === vao) array = main
    arrays.delete(vao)
  }
  gl.bindVertexArray = handle => { array = ownOrNull(handle, GlVertexArray, 'WebGLVertexArrayObject') ?? main }
  const buffer = (target: number) => (target === gl.ELEMENT_ARRAY_BUFFER ? array.element : targets.get(target)) ?? null
  const bound = (target: number) => {
    const b = buffer(target)
    if (!b) throw Error('No buffer bound to target ' + target)
    return b
  }
  gl.createBuffer = () => new GlBuffer(next++)
  const gpuTargets = new Set<number>([gl.ARRAY_BUFFER, gl.ELEMENT_ARRAY_BUFFER, gl.TRANSFORM_FEEDBACK_BUFFER,
    gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER])
  // Pixel pack writes run on the graphics queue. Rebinding and fencing do
  // not require a CPU copy. Only a client read or partial overwrite does.
  function resolveRead(b: GlBuffer | null) {
    if (b?.gpuNewer) {
      // Transform feedback or a GPU copy wrote it after the CPU shadow.
      if (b.data && b.size) check(api.dxBufferRead(b.id, 0, b.size, ptr(b.data)))
      b.gpuNewer = false
      b.revision++
    }
    if (!b?.pendingRead || !b.data) return
    check(api.dxResolveRead(b.id, b.data.byteLength, ptr(b.data)))
    b.pendingRead = false
    b.revision++
  }
  // Buffers that the GPU writes or copies need device storage regardless
  // of the target they were first filled through.
  function ensureGpu(b: GlBuffer) {
    if (b.gpu || !b.size) return
    resolveRead(b)
    const v = b.data ?? new Uint8Array(b.size)
    check(api.dxBuffer(b.id, v.byteLength, ptr(v)))
    record(v.byteLength)
    b.gpu = true
  }
  function gpuWritten(b: GlBuffer) {
    b.gpuNewer = !!b.data
    b.revision = (b.revision || 0) + 1
  }
  function copy(src: GlBuffer, srcOffset: number, dst: GlBuffer, dstOffset: number, size: number) {
    ensureGpu(src)
    ensureGpu(dst)
    if (dst.pendingRead) resolveRead(dst)
    check(api.dxCopyBuffer(src.id, srcOffset, dst.id, dstOffset, size))
    // Mirror the copy in the CPU shadow when the source shadow is current.
    if (dst.data && src.data && !src.gpuNewer && !src.pendingRead && !dst.gpuNewer) {
      dst.data.set(src.data.subarray(srcOffset, srcOffset + size), dstOffset)
      dst.revision++
    } else gpuWritten(dst)
  }
  function dropRead(b: GlBuffer) {
    if (!b.pendingRead) return
    check(api.dxDropRead(b.id))
    b.pendingRead = false
  }
  function bind(target: number, b: GlBuffer | null) {
    if (target === gl.ELEMENT_ARRAY_BUFFER) array.element = b
    else targets.set(target, b)
  }
  gl.bindBuffer = (target, handle) => bind(target, asBuffer(handle))
  gl.bindBufferBase = (target, index, handle) => {
    if (target !== gl.UNIFORM_BUFFER) throw Error('Unsupported indexed buffer target ' + target)
    const b = asBuffer(handle)
    groups[index] = b
    bind(target, b)
  }
  gl.deleteBuffer = handle => {
    const b = asBuffer(handle)
    if (!b || b.deleted) return
    dropRead(b)
    b.deleted = true
    if (b.gpu) check(api.dxDeleteBuffer(b.id))
    for (const [k, v] of targets) if (b === v) targets.delete(k)
    for (let i = 0; i < groups.length; i++) if (groups[i] === b) groups[i] = null
    for (const vao of arrays) {
      if (vao.element === b) vao.element = null
      for (let i = 0; i < 32; i++) if (vao.saved[i] === b.id) {
        vao.attrs[8 * i] = vao.saved[i] = 0
      }
    }
  }
  gl.bufferData = (target: GLenum, src: GLsizeiptr | BinarySource | null, usage: GLenum, offset?: number, length?: number) => {
    const b = bound(target)
    if (src === null) throw TypeError('bufferData needs a size or source data')
    const v = typeof src === 'number' ? new Uint8Array(src) : dataView(src, offset, length)
    dropRead(b)
    b.size = v.byteLength
    b.usage = usage
    b.revision = (b.revision || 0) + 1
    if (target !== gl.ARRAY_BUFFER) b.data = typeof src === 'number' ? v : v.slice()
    b.gpuNewer = false
    if (gpuTargets.has(target) || b.gpu) {
      if (v.length) {
        check(api.dxBuffer(b.id, v.length, ptr(v)))
        record(v.length)
        b.gpu = true
      }
    }
  }
  gl.bufferSubData = (target: GLenum, dst: GLintptr, src: BinarySource, offset?: number, length?: number) => {
    const b = bound(target), v = dataView(src, offset, length)
    if (dst < 0 || dst + v.byteLength > b.size) throw RangeError('Outside destination buffer')
    if (!dst && v.byteLength === b.size) { dropRead(b); b.gpuNewer = false }
    else resolveRead(b)
    b.data?.set(v, dst)
    b.revision++
    if (b.gpu && v.length) {
      check(api.dxSubBuffer(b.id, dst, v.byteLength, ptr(v)))
      record(v.length)
    }
  }
  gl.getBufferSubData = (target: GLenum, off: GLintptr, dst: ArrayBufferView, dstOffset?: number, length?: number) => {
    const b = buffer(target), v = dataView(dst, dstOffset, length)
    if (!b || off < 0 || off + v.byteLength > b.size) throw RangeError('Buffer readback outside the buffer')
    // Device-only vertex data, stream output and GPU copies read back from
    // the GPU after all queued work, as getBufferSubData requires.
    if (b.gpu && (!b.data || b.gpuNewer) && !b.pendingRead) {
      if (v.byteLength) check(api.dxBufferRead(b.id, off, v.byteLength, ptr(v)))
      return
    }
    if (!b.data) throw RangeError('Unavailable buffer readback')
    resolveRead(b)
    v.set(b.data.subarray(off, off + v.byteLength))
  }
  gl.enableVertexAttribArray = i => {
    array.enabled[i] = 1
    array.attrs[i * 8] = array.saved[i]
  }
  gl.disableVertexAttribArray = i => {
    array.enabled[i] = 0
    array.attrs[i * 8] = 0
  }
  function attribute(i: number, n: number, type: number, normalized: boolean, stride: number, offset: number, integer: number) {
    const b = buffer(gl.ARRAY_BUFFER)
    if (!b || !b.gpu) throw Error('Missing vertex attribute buffer')
    const a = array.attrs, k = 8 * i
    array.saved[i] = b.id
    a[k] = array.enabled[i] ? b.id : 0
    a[k + 1] = n
    a[k + 2] = type
    a[k + 3] = normalized ? 1 : 0
    a[k + 4] = stride
    a[k + 5] = offset
    a[k + 7] = integer
  }
  gl.vertexAttribPointer = (i, n, type, norm, stride, off) => attribute(i, n, type, norm, stride, off, 0)
  gl.vertexAttribIPointer = (i, n, type, stride, off) => attribute(i, n, type, false, stride, off, 1)
  gl.vertexAttribDivisor = (i, d) => { array.attrs[8 * i + 6] = d }
  const constant = (n: number) => (i: GLuint, v: Float32List) => {
    const o = 4 * i
    defaults[o] = v[0]
    defaults[o + 1] = n > 1 ? v[1] : 0
    defaults[o + 2] = n > 2 ? v[2] : 0
    defaults[o + 3] = n > 3 ? v[3] : 1
  }
  gl.vertexAttrib1fv = constant(1)
  gl.vertexAttrib2fv = constant(2)
  gl.vertexAttrib3fv = constant(3)
  gl.vertexAttrib4fv = constant(4)
  // D3D12 has no triangle fan, line loop or byte-sized index format.
  // Cache a widened topology through unchanged draws of the same range.
  const converted = new Map<number, Converted>()
  // Transform feedback captures strips as independent triangles in GL's
  // order (odd triangles as i+1, i, i+2); D3D stream output differs.
  let listStrips = false
  function indexSource(type: number, data: Uint8Array, first: number, count: number): ArrayLike<number> {
    const at = data.byteOffset + first
    if (type === gl.UNSIGNED_INT) return new Uint32Array(data.buffer, at, count)
    if (type === gl.UNSIGNED_SHORT) return new Uint16Array(data.buffer, at, count)
    return new Uint8Array(data.buffer, at, count)
  }
  function topology(s: Uint32Array, mode: number, count: number, first: number, type: number) {
    const b = type ? array.element : null
    if (type && !b?.gpu) throw Error('Missing index buffer')
    if (b) {
      const stride = type === gl.UNSIGNED_INT ? 4 : type === gl.UNSIGNED_SHORT ? 2 : 1
      if (first < 0 || first % stride || first + count * stride > b.size) throw RangeError('Outside index buffer')
    }
    const strip = listStrips && mode === gl.TRIANGLE_STRIP
    if (type !== gl.UNSIGNED_BYTE && mode !== gl.LINE_LOOP && mode !== gl.TRIANGLE_FAN && !strip) {
      s[1] = mode; s[2] = count; s[3] = first; s[4] = b ? b.id : 0; s[5] = type
      return
    }
    let record = converted.get(strip ? -mode : mode)
    if (!record) {
      record = {id: next++, output: 0}
      converted.set(strip ? -mode : mode, record)
    }
    if (record.b !== b || record.revision !== b?.revision || record.first !== first || record.type !== type || record.count !== count) {
      if (b && !b.data) throw Error('Missing index data')
      const source = b?.data ? indexSource(type, b.data, first, count) : null
      const at = (i: number) => source ? source[i] : first + i
      const fan = mode === gl.TRIANGLE_FAN, loop = mode === gl.LINE_LOOP
      const indices = new Uint32Array(fan || strip ? Math.max(0, count - 2) * 3 : count + (loop ? 1 : 0))
      if (strip) {
        for (let i = 0, k = 0; i + 2 < count; i++) {
          indices[k++] = at(i & 1 ? i + 1 : i); indices[k++] = at(i & 1 ? i : i + 1); indices[k++] = at(i + 2)
        }
      } else if (fan) {
        for (let i = 2, k = 0; i < count; i++) {
          indices[k++] = at(0); indices[k++] = at(i - 1); indices[k++] = at(i)
        }
      } else {
        for (let i = 0; i < count; i++) indices[i] = at(i)
        if (loop) indices[count] = at(0)
      }
      if (indices.length) check(api.dxBuffer(record.id, indices.byteLength, ptr(indices)))
      Object.assign(record, {b, revision: b?.revision, first, type, count, output: indices.length})
    }
    s[1] = mode === gl.TRIANGLE_FAN || strip ? gl.TRIANGLES : mode === gl.LINE_LOOP ? gl.LINE_STRIP : mode
    s[2] = record.output; s[3] = 0; s[4] = record.id; s[5] = gl.UNSIGNED_INT
  }
  return {
    get listStrips() { return listStrips },
    set listStrips(on: boolean) { listStrips = on },
    buffer, resolveRead, ensureGpu, gpuWritten, copy, groups, defaults, topology, stats,
    get array() { return array }
  }
}
