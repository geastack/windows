// node --experimental-ffi desktop\d3d12\webgpu-test.mts [directory]
// The WebGPU layer on Direct3D 12, offscreen, checked by readback. Shaders
// use the private HLSL hint until the WGSL front end is built.
import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {getRawPointer, toString} from 'node:ffi'
import {existsSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {deflateSync} from 'node:zlib'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {setFlagsFromString} from 'node:v8'
import {runInNewContext} from 'node:vm'
import {loadNative, loadWebGPU} from './native-abi.mts'
import {createD3D12WebGPU, createD3D12WebGPUAsync, GPUBufferUsage, GPUTextureUsage, GPUShaderStage, GPUMapMode, GPUValidationError, GPUPipelineError, hostPixelsSymbol} from './webgpu.mts'
import type * as W from './webgpu-types.mts'

const directory = resolve(process.argv[2] ?? fileURLToPath(new URL('../../../../../build/d3d12', import.meta.url)))
// Test 29 starts this file again as a child: one process start on a given cache folder.
if (process.argv[3] === '--cache-child') {
  await cacheChild(process.argv[4] ?? '')
  process.exit(0)
}
// Test 30's child: draws, then process.exit(0) with the renderer open.
if (process.argv[3] === '--exit-child') await exitChild(process.argv.slice(4))
// Test 37's children: async creation, and teardown, exit and device loss with uploads pending.
if (process.argv[3] === '--upload-child') {
  await uploadChild(process.argv[4] ?? '')
  process.exit(0)
}
const size = 64
const webgpu = createD3D12WebGPU({directory, width: size, height: size, entryStats: true})
const adapter = await webgpu.gpu.requestAdapter()
assert.ok(adapter)
console.log('adapter', adapter.info.description, [...adapter.features].join(' '))
const rayQuery = adapter.features.has('gea-ray-query')
const optional: W.GPUFeatureName[] = ['timestamp-query', 'gea-ray-query', 'shader-f16', 'subgroups', 'clip-distances',
  'primitive-index', 'dual-source-blending', 'texture-formats-tier1', 'bgra8unorm-storage']
const device = await adapter.requestDevice({requiredFeatures: optional.filter(f => adapter.features.has(f))})
device.addEventListener('uncapturederror', event => {
  const error = Reflect.get(event, 'error')
  throw Error('Uncaptured: ' + (error instanceof Error || (typeof error === 'object' && error !== null) ? String(Reflect.get(error, 'message')) : String(error)))
})

function hlsl(code: string): W.GPUShaderModule {
  return device.createShaderModule({code: '', gea: {hlsl: code}})
}
function wgsl(code: string): W.GPUShaderModule {
  return device.createShaderModule({code})
}
function target(format: W.GPUTextureFormat = 'rgba8unorm', samples = 1): W.GPUTexture {
  return device.createTexture({size: [size, size], format, sampleCount: samples,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING})
}
async function read(texture: W.GPUTexture): Promise<Uint8Array> {
  const buffer = device.createBuffer({size: 256 * size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ})
  const encoder = device.createCommandEncoder()
  encoder.copyTextureToBuffer({texture}, {buffer, bytesPerRow: 256}, [size, size])
  device.queue.submit([encoder.finish()])
  await buffer.mapAsync(GPUMapMode.READ)
  const bytes = new Uint8Array(buffer.getMappedRange().slice(0))
  buffer.unmap()
  buffer.destroy()
  return bytes
}
function pixel(bytes: Uint8Array, x: number, y: number): number[] {
  const at = y * 256 + x * 4
  return Array.from(bytes.subarray(at, at + 4))
}
function pass(encoder: W.GPUCommandEncoder, view: W.GPUTextureView, extra: Partial<W.GPURenderPassDescriptor> = {}): W.GPURenderPassEncoder {
  return encoder.beginRenderPass({colorAttachments: [{view, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1]}], ...extra})
}
const empty = device.createPipelineLayout({bindGroupLayouts: []})

const fullscreen = `
struct VOut { @builtin(position) pos: vec4f, @location(0) color: vec4f }
@vertex fn vs(@builtin(vertex_index) id: u32, @builtin(instance_index) instance: u32) -> VOut {
  let p = vec2f(f32((id << 1u) & 2u), f32(id & 2u));
  let depth = select(0.5, 0.3, instance == 0u);
  return VOut(vec4f(p * 2.0 - 1.0, depth, 1.0), select(vec4f(0, 1, 0, 1), vec4f(1, 0, 0, 1), instance == 0u));
}
@fragment fn fs(v: VOut) -> @location(0) vec4f { return v.color; }
`
const fullscreenHlsl = `
struct VOut { float4 pos : SV_Position; float4 color : LOC0; };
VOut vs(uint id : SV_VertexID, uint instance : SV_InstanceID) {
  VOut o;
  float2 p = float2((id << 1) & 2, id & 2);
  o.pos = float4(p * 2 - 1, 0.3, 1);
  o.color = float4(1, 0, 0, 1);
  return o;
}
float4 fs(VOut v) : SV_Target0 { return v.color; }
`
// 1. Triangle to an offscreen texture, WGSL and the private HLSL hint.
for (const module of [wgsl(fullscreen), hlsl(fullscreenHlsl)]) {
  const pipeline = device.createRenderPipeline({layout: empty, vertex: {module, entryPoint: 'vs'},
    fragment: {module, entryPoint: 'fs', targets: [{format: 'rgba8unorm'}]}})
  const texture = target()
  const encoder = device.createCommandEncoder()
  const p = pass(encoder, texture.createView())
  p.setPipeline(pipeline)
  p.draw(3)
  p.end()
  device.queue.submit([encoder.finish()])
  const bytes = await read(texture)
  assert.deepEqual(pixel(bytes, 32, 32), [255, 0, 0, 255])
  console.log('Pass triangle with readback,', module === undefined ? '' : 'module ok')
}

// 2. Indexed + instanced, vertex and instance buffers.
{
  const module = wgsl(`
struct VOut { @builtin(position) pos: vec4f, @location(0) color: vec4f }
@vertex fn vs(@location(0) pos: vec2f, @location(1) offset: vec2f, @location(2) color: vec4f) -> VOut {
  return VOut(vec4f(pos + offset, 0, 1), color);
}
@fragment fn fs(v: VOut) -> @location(0) vec4f { return v.color; }`)
  const pipeline = device.createRenderPipeline({layout: empty,
    vertex: {module, entryPoint: 'vs', buffers: [
      {arrayStride: 8, attributes: [{format: 'float32x2', offset: 0, shaderLocation: 0}]},
      {arrayStride: 12, stepMode: 'instance', attributes: [{format: 'float32x2', offset: 0, shaderLocation: 1},
        {format: 'unorm8x4', offset: 8, shaderLocation: 2}]}]},
    fragment: {module, entryPoint: 'fs', targets: [{format: 'rgba8unorm'}]}})
  const quad = new Float32Array([0, -1, 1, -1, 1, 1, 0, 1])
  const vertices = device.createBuffer({size: quad.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST})
  device.queue.writeBuffer(vertices, 0, quad)
  const instanceData = new ArrayBuffer(24)
  new Float32Array(instanceData, 0, 2).set([-1, 0])
  new Uint8Array(instanceData, 8, 4).set([0, 255, 0, 255])
  new Float32Array(instanceData, 12, 2).set([0, 0])
  new Uint8Array(instanceData, 20, 4).set([0, 0, 255, 255])
  const instances = device.createBuffer({size: 24, usage: GPUBufferUsage.VERTEX, mappedAtCreation: true})
  new Uint8Array(instances.getMappedRange()).set(new Uint8Array(instanceData))
  instances.unmap()
  const indices = device.createBuffer({size: 12, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST})
  device.queue.writeBuffer(indices, 0, new Uint16Array([0, 1, 2, 0, 2, 3]))
  const texture = target()
  const encoder = device.createCommandEncoder()
  const p = pass(encoder, texture.createView())
  p.setPipeline(pipeline)
  p.setVertexBuffer(0, vertices)
  p.setVertexBuffer(1, instances)
  p.setIndexBuffer(indices, 'uint16')
  p.drawIndexed(6, 2)
  p.end()
  device.queue.submit([encoder.finish()])
  const bytes = await read(texture)
  assert.deepEqual(pixel(bytes, 16, 32), [0, 255, 0, 255])
  assert.deepEqual(pixel(bytes, 48, 32), [0, 0, 255, 255])
  console.log('Pass indexed instanced draw with vertex and instance buffers')
}

// 3. Depth test: the nearer first instance wins over the later, farther one.
{
  const module = wgsl(fullscreen)
  const pipeline = device.createRenderPipeline({layout: empty, vertex: {module, entryPoint: 'vs'},
    fragment: {module, entryPoint: 'fs', targets: [{format: 'rgba8unorm'}]},
    depthStencil: {format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less'}})
  const texture = target()
  const depth = device.createTexture({size: [size, size], format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT})
  const encoder = device.createCommandEncoder()
  const p = pass(encoder, texture.createView(), {depthStencilAttachment: {view: depth.createView(), depthLoadOp: 'clear',
    depthStoreOp: 'store', depthClearValue: 1}})
  p.setPipeline(pipeline)
  p.draw(3, 2)
  p.end()
  device.queue.submit([encoder.finish()])
  assert.deepEqual(pixel(await read(texture), 32, 32), [255, 0, 0, 255])
  console.log('Pass depth24plus test')
}

// 4. MSAA with resolve: the diagonal edge resolves to partial coverage.
{
  const module = wgsl(`
@vertex fn vs(@builtin(vertex_index) id: u32) -> @builtin(position) vec4f {
  var p = array(vec2f(-1, -1), vec2f(1, -1), vec2f(-1, 1));
  return vec4f(p[id], 0, 1);
}
@fragment fn fs() -> @location(0) vec4f { return vec4f(1); }`)
  const pipeline = device.createRenderPipeline({layout: empty, vertex: {module, entryPoint: 'vs'},
    fragment: {module, entryPoint: 'fs', targets: [{format: 'rgba8unorm'}]}, multisample: {count: 4}})
  const ms = target('rgba8unorm', 4)
  const resolved = target()
  const encoder = device.createCommandEncoder()
  const p = encoder.beginRenderPass({colorAttachments: [{view: ms.createView(), resolveTarget: resolved.createView(),
    loadOp: 'clear', storeOp: 'discard', clearValue: [0, 0, 0, 1]}]})
  p.setPipeline(pipeline)
  p.draw(3)
  p.end()
  device.queue.submit([encoder.finish()])
  const bytes = await read(resolved)
  assert.deepEqual(pixel(bytes, 5, 50), [255, 255, 255, 255])
  assert.deepEqual(pixel(bytes, 58, 5), [0, 0, 0, 255])
  let partial = 0
  for (let x = 0; x < size; x++) {
    const v = pixel(bytes, x, x)[0]
    if (v > 0 && v < 255) partial++
  }
  assert.ok(partial > 0, 'edge pixels resolve to partial coverage')
  console.log('Pass 4x MSAA with resolve,', partial, 'partially covered edge pixels')
}

// 5+6. Mip levels, sampler, and a bind group with a dynamic uniform offset.
{
  const texture = device.createTexture({size: [4, 4], mipLevelCount: 3, format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST})
  const colors = [[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255]]
  for (let mip = 0; mip < 3; mip++) {
    const edge = 4 >> mip
    const data = new Uint8Array(edge * edge * 4)
    for (let i = 0; i < edge * edge; i++) data.set(colors[mip], i * 4)
    device.queue.writeTexture({texture, mipLevel: mip}, data, {bytesPerRow: edge * 4}, [edge, edge])
  }
  const uniforms = device.createBuffer({size: 512, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST})
  device.queue.writeBuffer(uniforms, 0, new Float32Array([1]))
  device.queue.writeBuffer(uniforms, 256, new Float32Array([2]))
  const layout = device.createBindGroupLayout({entries: [
    {binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: {type: 'uniform', hasDynamicOffset: true}},
    {binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {}},
    {binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: {}}]})
  const group = device.createBindGroup({layout, entries: [
    {binding: 0, resource: {buffer: uniforms, size: 16}},
    {binding: 1, resource: texture.createView()},
    {binding: 2, resource: device.createSampler({mipmapFilter: 'nearest'})}]})
  const module = wgsl(`
@group(0) @binding(0) var<uniform> lod: f32;
@group(0) @binding(1) var tex: texture_2d<f32>;
@group(0) @binding(2) var smp: sampler;
@vertex fn vs(@builtin(vertex_index) id: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32((id << 1u) & 2u), f32(id & 2u)) * 2.0 - 1.0, 0, 1);
}
@fragment fn fs() -> @location(0) vec4f { return textureSampleLevel(tex, smp, vec2f(0.5), lod); }`)
  const pipeline = device.createRenderPipeline({layout: device.createPipelineLayout({bindGroupLayouts: [layout]}),
    vertex: {module, entryPoint: 'vs'}, fragment: {module, entryPoint: 'fs', targets: [{format: 'rgba8unorm'}]}})
  const out = target()
  const encoder = device.createCommandEncoder()
  const p = pass(encoder, out.createView())
  p.setPipeline(pipeline)
  p.setScissorRect(0, 0, 32, 64)
  p.setBindGroup(0, group, [0])
  p.draw(3)
  p.setScissorRect(32, 0, 32, 64)
  p.setBindGroup(0, group, [256])
  p.draw(3)
  p.end()
  device.queue.submit([encoder.finish()])
  const bytes = await read(out)
  assert.deepEqual(pixel(bytes, 10, 10), colors[1])
  assert.deepEqual(pixel(bytes, 50, 10), colors[2])
  console.log('Pass mip levels, sampler, dynamic uniform offsets')
}

// 7. Compute: workgroup prefix sum over a storage buffer, then indirect dispatch.
{
  const count = 256
  const input = new Uint32Array(count).map((_, i) => i + 1)
  const data = device.createBuffer({size: count * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST})
  device.queue.writeBuffer(data, 0, input)
  const layout = device.createBindGroupLayout({entries: [{binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: {type: 'storage'}}]})
  const module = wgsl(`
@group(0) @binding(0) var<storage, read_write> data: array<u32>;
var<workgroup> scratch: array<u32, 256>;
@compute @workgroup_size(256) fn scan(@builtin(local_invocation_index) i: u32) {
  scratch[i] = data[i];
  workgroupBarrier();
  for (var step = 1u; step < 256u; step <<= 1u) {
    let v = select(0u, scratch[i - step], i >= step);
    workgroupBarrier();
    scratch[i] += v;
    workgroupBarrier();
  }
  data[i] = scratch[i];
}
@compute @workgroup_size(256) fn twice(@builtin(local_invocation_index) i: u32) { data[i] = data[i] * 2u; }`)
  const pipelineLayout = device.createPipelineLayout({bindGroupLayouts: [layout]})
  const scan = device.createComputePipeline({layout: pipelineLayout, compute: {module, entryPoint: 'scan'}})
  const twice = await device.createComputePipelineAsync({layout: pipelineLayout, compute: {module, entryPoint: 'twice'}})
  const group = device.createBindGroup({layout, entries: [{binding: 0, resource: {buffer: data}}]})
  const indirect = device.createBuffer({size: 12, usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST})
  device.queue.writeBuffer(indirect, 0, new Uint32Array([1, 1, 1]))
  const readback = device.createBuffer({size: count * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST})
  const encoder = device.createCommandEncoder()
  const c = encoder.beginComputePass()
  c.setBindGroup(0, group)
  c.setPipeline(scan)
  c.dispatchWorkgroups(1)
  c.setPipeline(twice)
  c.dispatchWorkgroupsIndirect(indirect, 0)
  c.end()
  encoder.copyBufferToBuffer(data, 0, readback, 0, count * 4)
  device.queue.submit([encoder.finish()])
  await readback.mapAsync(GPUMapMode.READ)
  const result = new Uint32Array(readback.getMappedRange())
  for (let i = 0; i < count; i++) assert.equal(result[i], (i + 1) * (i + 2), 'prefix sum at ' + i)
  readback.unmap()
  console.log('Pass compute prefix sum, storage buffer, indirect dispatch')
}

// 8. Indirect draw, 9. timestamp queries.
{
  const module = wgsl(fullscreen)
  const pipeline = device.createRenderPipeline({layout: empty, vertex: {module, entryPoint: 'vs'},
    fragment: {module, entryPoint: 'fs', targets: [{format: 'rgba8unorm'}]}})
  const args = device.createBuffer({size: 16, usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST})
  device.queue.writeBuffer(args, 0, new Uint32Array([3, 1, 0, 0]))
  const queries = device.createQuerySet({type: 'timestamp', count: 2})
  const resolved = device.createBuffer({size: 256, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC})
  const readback = device.createBuffer({size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST})
  const texture = target()
  const encoder = device.createCommandEncoder()
  const p = pass(encoder, texture.createView(), {timestampWrites: {querySet: queries, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1}})
  p.setPipeline(pipeline)
  p.drawIndirect(args, 0)
  p.end()
  encoder.resolveQuerySet(queries, 0, 2, resolved, 0)
  encoder.copyBufferToBuffer(resolved, 0, readback, 0, 16)
  device.queue.submit([encoder.finish()])
  assert.deepEqual(pixel(await read(texture), 32, 32), [255, 0, 0, 255])
  await readback.mapAsync(GPUMapMode.READ)
  const [begin, end] = new BigUint64Array(readback.getMappedRange())
  readback.unmap()
  const ns = Number(end - begin)
  assert.ok(end >= begin && ns < 1e9, 'pass took ' + ns + ' ns')
  console.log('Pass indirect draw; timestamp query: pass took', ns, 'ns')
}

// 10. Validation errors surface in error scopes, never as crashes.
{
  device.pushErrorScope('validation')
  device.createBuffer({size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.MAP_WRITE})
  const first = await device.popErrorScope()
  assert.ok(first instanceof GPUValidationError, 'bad buffer usage is a GPUValidationError')
  device.pushErrorScope('validation')
  device.createTexture({size: [4, 4], format: 'rgb9e5ufloat', usage: GPUTextureUsage.RENDER_ATTACHMENT})
  assert.ok(await device.popErrorScope() instanceof GPUValidationError, 'non-renderable attachment')
  device.pushErrorScope('validation')
  const bad = wgsl('@fragment fn fs() -> @location(0) vec4f {\n  return vec4f(1.0, oops);\n}')
  assert.ok(await device.popErrorScope() instanceof GPUValidationError, 'WGSL compile error')
  const info = await bad.getCompilationInfo()
  assert.equal(info.messages[0].type, 'error')
  assert.equal(info.messages[0].lineNum, 2, 'error line: ' + info.messages[0].message)
  assert.ok(info.messages[0].linePos > 0)
  device.pushErrorScope('validation')
  hlsl('this is not hlsl')
  assert.ok(await device.popErrorScope() instanceof GPUValidationError, 'HLSL hint compile error')
  device.pushErrorScope('validation')
  const encoder = device.createCommandEncoder()
  const c = encoder.beginComputePass()
  c.dispatchWorkgroups(1)
  c.end()
  device.queue.submit([encoder.finish()])
  const errors = [await device.popErrorScope()]
  assert.ok(errors[0] instanceof GPUValidationError, 'dispatch without pipeline invalidates the command buffer')
  device.pushErrorScope('validation')
  assert.equal(await device.popErrorScope(), null)
  console.log('Pass error scopes:', first.message)
}

// A fullscreen triangle whose fragment shader is `body`, layout: 'auto',
// bind group 0 from getBindGroupLayout(0). Returns the 64x64 readback.
const fullscreenVertex = `@vertex fn vs(@builtin(vertex_index) id: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32((id << 1u) & 2u), f32(id & 2u)) * 2.0 - 1.0, 0, 1);
}
`
async function shade(body: string, entries?: (layout: W.GPUBindGroupLayout) => W.GPUBindGroupEntry[]): Promise<Uint8Array> {
  // Directives (enable ...) must precede the shared vertex stage.
  const directives = body.match(/^(enable [^;]+;\s*)*/)?.[0] ?? ''
  const module = wgsl(directives + fullscreenVertex + body.slice(directives.length))
  const pipeline = device.createRenderPipeline({layout: 'auto', vertex: {module},
    fragment: {module, targets: [{format: 'rgba8unorm'}]}})
  const texture = target()
  const encoder = device.createCommandEncoder()
  const p = pass(encoder, texture.createView())
  p.setPipeline(pipeline)
  const list = entries ? entries(pipeline.getBindGroupLayout(0)) : []
  if (list.length) p.setBindGroup(0, device.createBindGroup({layout: pipeline.getBindGroupLayout(0), entries: list}))
  p.draw(3)
  p.end()
  device.queue.submit([encoder.finish()])
  return read(texture)
}
function solid(texture: W.GPUTexture, layer: number, color: number[], edge: number, mip = 0): void {
  const data = new Uint8Array(edge * edge * 4)
  for (let i = 0; i < edge * edge; i++) data.set(color, i * 4)
  device.queue.writeTexture({texture, mipLevel: mip, origin: [0, 0, layer]}, data, {bytesPerRow: edge * 4}, [edge, edge, 1])
}
const palette = [[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255], [255, 255, 0, 255], [0, 255, 255, 255], [255, 0, 255, 255]]

// 12. layout: 'auto' and getBindGroupLayout from the WGSL front end's reflection.
{
  const module = wgsl(`
@group(0) @binding(3) var<storage, read> source: array<u32>;
@group(0) @binding(5) var<storage, read_write> result: array<u32>;
@group(1) @binding(0) var<uniform> scale: u32;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) { result[id.x] = source[id.x] * scale; }`)
  const pipeline = device.createComputePipeline({layout: 'auto', compute: {module}})
  const source = device.createBuffer({size: 256, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST})
  device.queue.writeBuffer(source, 0, new Uint32Array(64).map((_, i) => i))
  const result = device.createBuffer({size: 256, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC})
  const scale = device.createBuffer({size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST})
  device.queue.writeBuffer(scale, 0, new Uint32Array([3]))
  const readback = device.createBuffer({size: 256, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST})
  const encoder = device.createCommandEncoder()
  const c = encoder.beginComputePass()
  c.setPipeline(pipeline)
  c.setBindGroup(0, device.createBindGroup({layout: pipeline.getBindGroupLayout(0), entries: [
    {binding: 3, resource: {buffer: source}}, {binding: 5, resource: {buffer: result}}]}))
  c.setBindGroup(1, device.createBindGroup({layout: pipeline.getBindGroupLayout(1), entries: [{binding: 0, resource: {buffer: scale}}]}))
  c.dispatchWorkgroups(1)
  c.end()
  encoder.copyBufferToBuffer(result, 0, readback, 0, 256)
  device.queue.submit([encoder.finish()])
  await readback.mapAsync(GPUMapMode.READ)
  assert.deepEqual(Array.from(new Uint32Array(readback.getMappedRange()).subarray(60, 64)), [180, 183, 186, 189])
  readback.unmap()
  console.log("Pass layout: 'auto' with two groups from shader reflection")
}

// 13. Render bundles, 14. occlusion queries.
{
  const module = wgsl(fullscreenVertex + `
@fragment fn fs() -> @location(0) vec4f { return vec4f(0, 0, 1, 1); }`)
  const visible = device.createRenderPipeline({layout: 'auto', vertex: {module}, fragment: {module, targets: [{format: 'rgba8unorm'}]},
    depthStencil: {format: 'depth32float', depthCompare: 'always', depthWriteEnabled: false}})
  const hidden = device.createRenderPipeline({layout: 'auto', vertex: {module}, fragment: {module, targets: [{format: 'rgba8unorm'}]},
    depthStencil: {format: 'depth32float', depthCompare: 'never', depthWriteEnabled: false}})
  const bundleEncoder = device.createRenderBundleEncoder({colorFormats: ['rgba8unorm'], depthStencilFormat: 'depth32float'})
  bundleEncoder.setPipeline(visible)
  bundleEncoder.draw(3)
  const bundle = bundleEncoder.finish()
  const queries = device.createQuerySet({type: 'occlusion', count: 2})
  const resolved = device.createBuffer({size: 256, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC})
  const readback = device.createBuffer({size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST})
  const texture = target()
  const depth = device.createTexture({size: [size, size], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT})
  const encoder = device.createCommandEncoder()
  const p = pass(encoder, texture.createView(), {occlusionQuerySet: queries, depthStencilAttachment: {view: depth.createView(),
    depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 1}})
  p.beginOcclusionQuery(0)
  p.executeBundles([bundle])
  p.endOcclusionQuery()
  p.beginOcclusionQuery(1)
  p.setPipeline(hidden)
  p.draw(3)
  p.endOcclusionQuery()
  p.end()
  encoder.resolveQuerySet(queries, 0, 2, resolved, 0)
  encoder.copyBufferToBuffer(resolved, 0, readback, 0, 16)
  device.queue.submit([encoder.finish()])
  assert.deepEqual(pixel(await read(texture), 32, 32), [0, 0, 255, 255])
  await readback.mapAsync(GPUMapMode.READ)
  const [seen, unseen] = new BigUint64Array(readback.getMappedRange())
  readback.unmap()
  assert.ok(seen >= BigInt(size * size), 'visible draw passed ' + seen + ' samples')
  assert.equal(unseen, 0n)
  console.log('Pass render bundle; occlusion queries', seen, unseen)
}

// 15. Cube, 2D-array and 3D views, sampled.
{
  const cube = device.createTexture({size: [4, 4, 6], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST})
  for (let face = 0; face < 6; face++) solid(cube, face, palette[face], 4)
  const smp = device.createSampler()
  for (const [direction, face] of [['1, 0, 0', 0], ['-1, 0, 0', 1], ['0, 1, 0', 2], ['0, -1, 0', 3], ['0, 0, 1', 4], ['0, 0, -1', 5]] as const) {
    const bytes = await shade(`@group(0) @binding(0) var t: texture_cube<f32>;
@group(0) @binding(1) var s: sampler;
@fragment fn fs() -> @location(0) vec4f { return textureSampleLevel(t, s, vec3f(${direction}), 0.0); }`,
    () => [{binding: 0, resource: cube.createView({dimension: 'cube'})}, {binding: 1, resource: smp}])
    assert.deepEqual(pixel(bytes, 10, 10), palette[face], 'cube face ' + face)
  }
  const array = device.createTexture({size: [4, 4, 4], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST})
  for (let layer = 0; layer < 4; layer++) solid(array, layer, palette[layer], 4)
  const layered = await shade(`@group(0) @binding(0) var t: texture_2d_array<f32>;
@fragment fn fs() -> @location(0) vec4f { return textureLoad(t, vec2u(1, 1), 2, 0); }`,
    () => [{binding: 0, resource: array.createView({dimension: '2d-array'})}])
  assert.deepEqual(pixel(layered, 10, 10), palette[2])
  // A 2D view of one array layer.
  const one = await shade(`@group(0) @binding(0) var t: texture_2d<f32>;
@fragment fn fs() -> @location(0) vec4f { return textureLoad(t, vec2u(1, 1), 0); }`,
    () => [{binding: 0, resource: array.createView({dimension: '2d', baseArrayLayer: 3, arrayLayerCount: 1})}])
  assert.deepEqual(pixel(one, 10, 10), palette[3])
  // 3D: upload slices, render one slice with depthSlice, sample it back.
  const volume = device.createTexture({size: [4, 4, 4], dimension: '3d', format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT})
  for (let z = 0; z < 4; z++) solid(volume, z, palette[z], 4)
  const module = wgsl(fullscreenVertex + `@fragment fn fs() -> @location(0) vec4f { return vec4f(1, 0, 1, 1); }`)
  const paint = device.createRenderPipeline({layout: 'auto', vertex: {module}, fragment: {module, targets: [{format: 'rgba8unorm'}]}})
  const encoder = device.createCommandEncoder()
  const p = encoder.beginRenderPass({colorAttachments: [{view: volume.createView(), depthSlice: 1, loadOp: 'load', storeOp: 'store'}]})
  p.setPipeline(paint)
  p.draw(3)
  p.end()
  device.queue.submit([encoder.finish()])
  for (const [z, expected] of [[0, palette[0]], [1, palette[5]], [2, palette[2]]] as const) {
    const bytes = await shade(`@group(0) @binding(0) var t: texture_3d<f32>;
@fragment fn fs() -> @location(0) vec4f { return textureLoad(t, vec3u(2, 2, ${z}), 0); }`,
      () => [{binding: 0, resource: volume.createView()}])
    assert.deepEqual(pixel(bytes, 10, 10), expected, '3D slice ' + z)
  }
  console.log('Pass cube, 2d-array, single-layer and 3D views; render to a 3D slice (depthSlice)')
}

// 16. Storage textures: compute writes, a second pass reads read-only.
{
  const image = device.createTexture({size: [16, 16], format: 'rgba8unorm',
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC})
  const module = wgsl(`
@group(0) @binding(0) var image: texture_storage_2d<rgba8unorm, write>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  textureStore(image, id.xy, vec4f(f32(id.x) / 15.0, f32(id.y) / 15.0, 0.5, 1.0));
}`)
  const pipeline = device.createComputePipeline({layout: 'auto', compute: {module}})
  const encoder = device.createCommandEncoder()
  const c = encoder.beginComputePass()
  c.setPipeline(pipeline)
  c.setBindGroup(0, device.createBindGroup({layout: pipeline.getBindGroupLayout(0), entries: [{binding: 0, resource: image.createView()}]}))
  c.dispatchWorkgroups(2, 2)
  c.end()
  device.queue.submit([encoder.finish()])
  const bytes = await shade(`@group(0) @binding(0) var image: texture_storage_2d<rgba8unorm, read>;
@fragment fn fs() -> @location(0) vec4f { return textureLoad(image, vec2u(15, 0)); }`,
    () => [{binding: 0, resource: image.createView()}])
  const stored = pixel(bytes, 10, 10)
  assert.ok([255, 0, 128, 255].every((v, i) => Math.abs(v - stored[i]) <= 1), 'stored ' + stored)
  console.log('Pass storage texture write (compute) and read-only read (fragment)')
}

// 17. BC compressed formats: one 4x4 block each.
{
  const smp = device.createSampler()
  const blocks: [W.GPUTextureFormat, number[], number[]][] = [
    ['bc1-rgba-unorm', [0x00, 0xf8, 0x00, 0xf8, 0, 0, 0, 0], [255, 0, 0, 255]],
    ['bc3-rgba-unorm', [255, 255, 0, 0, 0, 0, 0, 0, 0xe0, 0x07, 0xe0, 0x07, 0, 0, 0, 0], [0, 255, 0, 255]],
    ['bc4-r-unorm', [255, 255, 0, 0, 0, 0, 0, 0], [255, 0, 0, 255]],
    // BC7 mode 6: blue and alpha endpoints 127 with p-bits 1, every index 0.
    ['bc7-rgba-unorm', [64, 0, 0, 0, 248, 255, 255, 255, 1, 0, 0, 0, 0, 0, 0, 0], [0, 0, 255, 255]]
  ]
  for (const [format, block, expected] of blocks) {
    const texture = device.createTexture({size: [4, 4], format, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST})
    device.queue.writeTexture({texture}, new Uint8Array(block), {bytesPerRow: block.length}, [4, 4])
    const bytes = await shade(`@group(0) @binding(0) var t: texture_2d<f32>;
@group(0) @binding(1) var s: sampler;
@fragment fn fs() -> @location(0) vec4f { let c = textureSampleLevel(t, s, vec2f(0.5), 0.0); return vec4f(c.rgb, 1.0); }`,
      () => [{binding: 0, resource: texture.createView()}, {binding: 1, resource: smp}])
    const got = pixel(bytes, 10, 10)
    assert.ok(got.every((v, i) => Math.abs(v - expected[i]) <= 3), format + ' decoded ' + got)
  }
  console.log('Pass BC1, BC3, BC4 and BC7 uploads and sampling')
}

// 18. gea-ray-query: an acceleration structure from GPUBuffers, traced by a
// WGSL ray query per pixel. The triangle covers the lower-left half.
if (rayQuery) {
  const positions = new Float32Array([-1, -1, 0, 1, -1, 0, -1, 1, 0, 9, 9, 9])
  const vertexBuffer = device.createBuffer({size: positions.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST})
  device.queue.writeBuffer(vertexBuffer, 0, positions)
  const indexBuffer = device.createBuffer({size: 8, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST})
  device.queue.writeBuffer(indexBuffer, 0, new Uint16Array([0, 1, 2, 3]))
  const scene = device.createAccelerationStructure({label: 'triangle', geometries: [
    {vertexBuffer, vertexCount: 4, indexBuffer, indexFormat: 'uint16', indexCount: 3}]})
  assert.equal(scene.triangleCount, 1)
  const bytes = await shade(`enable wgpu_ray_query;
@group(0) @binding(0) var scene: acceleration_structure;
@fragment fn fs(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let origin = vec3f(at.x / 32.0 - 1.0, 1.0 - at.y / 32.0, 2.0);
  var query: ray_query;
  rayQueryInitialize(&query, scene, RayDesc(RAY_FLAG_NONE, 0xffu, 0.0, 100.0, origin, vec3f(0.0, 0.0, -1.0)));
  rayQueryProceed(&query);
  let hit = rayQueryGetCommittedIntersection(&query);
  if (hit.kind == RAY_QUERY_INTERSECTION_NONE) { return vec4f(0, 0, 1, 1); }
  return vec4f(1, hit.t / 4.0, 0, 1);
}`, () => [{binding: 0, resource: scene}])
  const hit = pixel(bytes, 10, 54)
  assert.ok(hit[0] === 255 && Math.abs(hit[1] - 127.5) <= 1 && hit[2] === 0, 'ray hits the triangle at t = 2: ' + hit)
  assert.deepEqual(pixel(bytes, 54, 10), [0, 0, 255, 255], 'ray misses outside the triangle')
  // Rebuild after moving the triangle out of the rays' path.
  device.queue.writeBuffer(vertexBuffer, 0, new Float32Array([-1, -1, 5, 1, -1, 5, -1, 1, 5]))
  scene.rebuild()
  const moved = await shade(`enable wgpu_ray_query;
@group(0) @binding(0) var scene: acceleration_structure;
@fragment fn fs(@builtin(position) at: vec4f) -> @location(0) vec4f {
  var query: ray_query;
  rayQueryInitialize(&query, scene, RayDesc(RAY_FLAG_NONE, 0xffu, 0.0, 100.0, vec3f(-0.5, -0.5, 2.0), vec3f(0.0, 0.0, -1.0)));
  rayQueryProceed(&query);
  return select(vec4f(1, 0, 0, 1), vec4f(0, 0, 1, 1), rayQueryGetCommittedIntersection(&query).kind == RAY_QUERY_INTERSECTION_NONE);
}`, () => [{binding: 0, resource: scene}])
  assert.deepEqual(pixel(moved, 10, 10), [0, 0, 255, 255], 'rebuilt structure follows the buffer')
  scene.destroy()
  console.log('Pass gea-ray-query: acceleration structure from GPUBuffers, WGSL ray query hit/miss, rebuild')
} else console.log('Skip gea-ray-query: the adapter has no inline ray queries')

// Helpers for the feature tests below.
async function drawWith(module: W.GPUShaderModule, count: number, blend?: W.GPUBlendState,
                        format: W.GPUTextureFormat = 'rgba8unorm'): Promise<Uint8Array> {
  const pipeline = device.createRenderPipeline({layout: 'auto', vertex: {module}, fragment: {module, targets: [{format, blend}]}})
  const texture = target(format)
  const encoder = device.createCommandEncoder()
  const p = pass(encoder, texture.createView())
  p.setPipeline(pipeline)
  p.draw(count)
  p.end()
  device.queue.submit([encoder.finish()])
  return read(texture)
}
function dispatch(pipeline: W.GPUComputePipeline, entries: W.GPUBindGroupEntry[], x = 1): void {
  const encoder = device.createCommandEncoder()
  const c = encoder.beginComputePass()
  c.setPipeline(pipeline)
  c.setBindGroup(0, device.createBindGroup({layout: pipeline.getBindGroupLayout(0), entries}))
  c.dispatchWorkgroups(x)
  c.end()
  device.queue.submit([encoder.finish()])
}
async function readBuffer(source: W.GPUBuffer, bytes: number): Promise<ArrayBuffer> {
  const buffer = device.createBuffer({size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ})
  const encoder = device.createCommandEncoder()
  encoder.copyBufferToBuffer(source, 0, buffer, 0, bytes)
  device.queue.submit([encoder.finish()])
  await buffer.mapAsync(GPUMapMode.READ)
  const result = buffer.getMappedRange().slice(0)
  buffer.unmap()
  buffer.destroy()
  return result
}
function storageBuffer(bytes: number): W.GPUBuffer {
  return device.createBuffer({size: bytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC})
}
const has = (f: W.GPUFeatureName): boolean => device.features.has(f)

// 19. Pipeline-overridable constants: by name and by @id, defaults, and an
// override workgroup size; a missing constant without a default is an error.
{
  const module = wgsl(`
override scale: f32 = 1.0;
@id(7) override offset: u32;
override size: u32 = 4;
@group(0) @binding(0) var<storage, read_write> out: array<f32>;
@compute @workgroup_size(size) fn main(@builtin(global_invocation_id) id: vec3u) {
  out[id.x] = f32(id.x + offset) * scale;
}`)
  const out = storageBuffer(32)
  const wide = device.createComputePipeline({layout: 'auto', compute: {module, constants: {scale: 2, 7: 10, size: 8}}})
  dispatch(wide, [{binding: 0, resource: {buffer: out}}])
  const narrow = device.createComputePipeline({layout: 'auto', compute: {module, constants: {7: 1}}})
  dispatch(narrow, [{binding: 0, resource: {buffer: out}}])
  assert.deepEqual(Array.from(new Float32Array(await readBuffer(out, 32))), [1, 2, 3, 4, 28, 30, 32, 34])
  device.pushErrorScope('validation')
  device.createComputePipeline({layout: 'auto', compute: {module}})
  assert.ok(await device.popErrorScope() instanceof GPUValidationError, 'an override without default needs a constant')
  console.log('Pass pipeline-overridable constants (name, @id, default, workgroup size)')
}

// 20. shader-f16: half arithmetic in a fragment shader.
if (has('shader-f16')) {
  const bytes = await shade(`enable f16;
@fragment fn fs() -> @location(0) vec4f { let h = vec4h(0.5h, 0.25h, 1.0h, 1.0h) * 2.0h; return vec4f(h) * 0.5; }`)
  const got = pixel(bytes, 10, 10)
  assert.ok([128, 64, 255, 255].every((v, i) => Math.abs(v - got[i]) <= 1), 'f16 ' + got)
  console.log('Pass shader-f16')
} else console.log('Skip shader-f16: not offered')

// 21. subgroups: subgroupAdd over a 64-wide workgroup and the subgroup size builtin.
if (has('subgroups')) {
  const module = wgsl(`enable subgroups;
@group(0) @binding(0) var<storage, read_write> out: array<u32>;
@compute @workgroup_size(64) fn main(@builtin(local_invocation_index) i: u32, @builtin(subgroup_size) n: u32) {
  out[i] = subgroupAdd(1u);
  out[64u + i] = n;
}`)
  const out = storageBuffer(512)
  dispatch(device.createComputePipeline({layout: 'auto', compute: {module}}), [{binding: 0, resource: {buffer: out}}])
  const words = new Uint32Array(await readBuffer(out, 512))
  const lanes = words[64]
  assert.ok(lanes >= adapter.info.subgroupMinSize && lanes <= adapter.info.subgroupMaxSize, 'subgroup size ' + lanes)
  assert.ok(words.subarray(0, 64).every(v => v === lanes), 'subgroupAdd(1) is the subgroup size')
  console.log('Pass subgroups: subgroupAdd, subgroup_size ' + lanes)
} else console.log('Skip subgroups: not offered')

// 22. clip-distances: clip the left half of a fullscreen triangle.
if (has('clip-distances')) {
  const bytes = await drawWith(wgsl(`enable clip_distances;
struct V { @builtin(position) pos: vec4f, @builtin(clip_distances) clip: array<f32, 1> }
@vertex fn vs(@builtin(vertex_index) id: u32) -> V {
  let p = vec2f(f32((id << 1u) & 2u), f32(id & 2u)) * 2.0 - 1.0;
  return V(vec4f(p, 0, 1), array<f32, 1>(p.x));
}
@fragment fn fs() -> @location(0) vec4f { return vec4f(1, 0, 0, 1); }`), 3)
  assert.deepEqual(pixel(bytes, 54, 32), [255, 0, 0, 255], 'right half drawn')
  assert.deepEqual(pixel(bytes, 10, 32), [0, 0, 0, 255], 'left half clipped')
  console.log('Pass clip-distances')
} else console.log('Skip clip-distances: not offered')

// 23. primitive-index: two triangles of a quad, coloured by primitive.
if (has('primitive-index')) {
  const bytes = await drawWith(wgsl(`enable primitive_index;
@vertex fn vs(@builtin(vertex_index) id: u32) -> @builtin(position) vec4f {
  var corners = array(vec2f(-1, -1), vec2f(1, -1), vec2f(-1, 1), vec2f(1, -1), vec2f(1, 1), vec2f(-1, 1));
  return vec4f(corners[id], 0, 1);
}
@fragment fn fs(@builtin(primitive_index) primitive: u32) -> @location(0) vec4f {
  return select(vec4f(1, 0, 0, 1), vec4f(0, 1, 0, 1), primitive == 1u);
}`), 6)
  assert.deepEqual(pixel(bytes, 5, 58), [255, 0, 0, 255], 'primitive 0 lower left')
  assert.deepEqual(pixel(bytes, 58, 5), [0, 255, 0, 255], 'primitive 1 upper right')
  console.log('Pass primitive-index')
} else console.log('Skip primitive-index: not offered')

// 24. dual-source-blending: the second fragment output scales the first.
if (has('dual-source-blending')) {
  const bytes = await drawWith(wgsl(`enable dual_source_blending;
@vertex fn vs(@builtin(vertex_index) id: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32((id << 1u) & 2u), f32(id & 2u)) * 2.0 - 1.0, 0, 1);
}
struct F { @location(0) @blend_src(0) color: vec4f, @location(0) @blend_src(1) factor: vec4f }
@fragment fn fs() -> F { return F(vec4f(1, 1, 1, 1), vec4f(0.25, 0.5, 1, 1)); }`), 3,
    {color: {srcFactor: 'src1', dstFactor: 'zero'}, alpha: {srcFactor: 'one', dstFactor: 'zero'}})
  const got = pixel(bytes, 10, 10)
  assert.ok([64, 128, 255, 255].every((v, i) => Math.abs(v - got[i]) <= 1), 'dual source ' + got)
  console.log('Pass dual-source-blending')
} else console.log('Skip dual-source-blending: not offered')

// 25. texture-formats-tier1: an snorm colour target, r8unorm storage
// written by compute and read read-only by a fragment shader.
if (has('texture-formats-tier1')) {
  const snorm = await drawWith(wgsl(`
@vertex fn vs(@builtin(vertex_index) id: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32((id << 1u) & 2u), f32(id & 2u)) * 2.0 - 1.0, 0, 1);
}
@fragment fn fs() -> @location(0) vec4f { return vec4f(0.5, -1.0, 0.0, 1.0); }`), 3, undefined, 'rgba8snorm')
  const signed = pixel(snorm, 10, 10)
  // 0.5 is 63.5 in 8-bit snorm: either neighbour is right.
  assert.ok([64, 129, 0, 127].every((v, i) => Math.abs(v - signed[i]) <= 1), 'rgba8snorm target (0.5, -1, 0, 1): ' + signed)
  const image = device.createTexture({size: [8, 8], format: 'r8unorm', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC})
  const writer = wgsl(`@group(0) @binding(0) var image: texture_storage_2d<r8unorm, write>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) { textureStore(image, id.xy, vec4f(f32(id.x) / 7.0)); }`)
  dispatch(device.createComputePipeline({layout: 'auto', compute: {module: writer}}), [{binding: 0, resource: image.createView()}])
  const bytes = await shade(`@group(0) @binding(0) var image: texture_storage_2d<r8unorm, read>;
@fragment fn fs() -> @location(0) vec4f { return vec4f(textureLoad(image, vec2u(7, 3)).r, textureLoad(image, vec2u(0, 3)).r, 0, 1); }`,
    () => [{binding: 0, resource: image.createView()}])
  assert.deepEqual(pixel(bytes, 10, 10), [255, 0, 0, 255], 'r8unorm storage write and read-only read')
  console.log('Pass texture-formats-tier1: rgba8snorm target, r8unorm storage write/read')
} else console.log('Skip texture-formats-tier1: not offered')

// 26. bgra8unorm-storage: compute writes red; the bytes land in BGRA order.
if (has('bgra8unorm-storage')) {
  const image = device.createTexture({size: [size, size], format: 'bgra8unorm', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC})
  const module = wgsl(`@group(0) @binding(0) var image: texture_storage_2d<bgra8unorm, write>;
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) { textureStore(image, id.xy, vec4f(1, 0, 0, 1)); }`)
  dispatch(device.createComputePipeline({layout: 'auto', compute: {module}}), [{binding: 0, resource: image.createView()}], 8)
  assert.deepEqual(pixel(await read(image), 3, 3), [0, 0, 255, 255])
  console.log('Pass bgra8unorm-storage')
} else console.log('Skip bgra8unorm-storage: not offered')

// 27. What three's texture utilities do: render into one layer and mip of
// an array texture through a '2d' view (array cameras, mipmaps, flipY), and
// copy a whole depth subresource texture to texture, then to a buffer.
{
  const array = device.createTexture({size: [16, 16, 3], format: 'rgba8unorm', mipLevelCount: 2,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC})
  const encoder = device.createCommandEncoder()
  encoder.beginRenderPass({colorAttachments: [{view: array.createView({dimension: '2d', baseArrayLayer: 2, arrayLayerCount: 1,
    baseMipLevel: 1, mipLevelCount: 1}), loadOp: 'clear', storeOp: 'store', clearValue: [0, 1, 0, 1]}]}).end()
  const layerBuffer = device.createBuffer({size: 256 * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ})
  encoder.copyTextureToBuffer({texture: array, mipLevel: 1, origin: [0, 0, 2]}, {buffer: layerBuffer, bytesPerRow: 256}, [8, 8, 1])
  const depth = device.createTexture({size: [8, 8], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC})
  const copy = device.createTexture({size: [8, 8], format: 'depth32float', usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC})
  encoder.beginRenderPass({colorAttachments: [], depthStencilAttachment: {view: depth.createView(), depthLoadOp: 'clear',
    depthStoreOp: 'store', depthClearValue: 0.25}}).end()
  encoder.copyTextureToTexture({texture: depth}, {texture: copy}, [8, 8])
  const depthBuffer = device.createBuffer({size: 256 * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ})
  encoder.copyTextureToBuffer({texture: copy, aspect: 'depth-only'}, {buffer: depthBuffer, bytesPerRow: 256}, [8, 8])
  device.queue.submit([encoder.finish()])
  await Promise.all([layerBuffer.mapAsync(GPUMapMode.READ), depthBuffer.mapAsync(GPUMapMode.READ)])
  assert.deepEqual(Array.from(new Uint8Array(layerBuffer.getMappedRange(), 256 * 7 + 28, 4)), [0, 255, 0, 255], 'layer 2 mip 1 rendered')
  assert.equal(new Float32Array(depthBuffer.getMappedRange(), 256 * 7 + 28, 1)[0], 0.25, 'depth copied texture to texture')
  console.log('Pass render to a layer/mip through a 2d view; depth32float texture-to-texture and buffer copies')
}

// 28. Stress: a town's worth of bind groups. Each round creates 5,000
// textures with one sampler each (four distinct descriptors, as three
// makes one GPUSampler per texture) and 20,000 bind groups over them,
// draws every group, then drops it all. Descriptor pools must recycle:
// no validation error, and live descriptors back at the baseline after GC.
{
  setFlagsFromString('--expose-gc')
  const collector: unknown = runInNewContext('gc')
  if (typeof collector !== 'function') throw Error('gc is not available')
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 4; i++) {
      Reflect.apply(collector, undefined, [])
      await new Promise(done => setTimeout(done, 0))
    }
  }
  interface PoolStats { used: number, peak: number, chunks: number, limit: number }
  interface Stats { views: PoolStats, samplers: PoolStats, rtvs: PoolStats, dsvs: PoolStats, groups: number, distinctSamplers: number, textures: number }
  const native = loadWebGPU(directory)
  const stats = (): Stats => {
    const raw: unknown = JSON.parse(toString(native.wgStats()))
    const pool = (key: string): PoolStats => {
      const p: unknown = Reflect.get(Object(raw), key)
      const n = (k: string): number => Number(Reflect.get(Object(p), k))
      return {used: n('used'), peak: n('peak'), chunks: n('chunks'), limit: n('limit')}
    }
    const n = (k: string): number => Number(Reflect.get(Object(raw), k))
    return {views: pool('views'), samplers: pool('samplers'), rtvs: pool('rtvs'), dsvs: pool('dsvs'),
      groups: n('groups'), distinctSamplers: n('distinctSamplers'), textures: n('textures')}
  }
  const module = wgsl(`@group(0) @binding(0) var t: texture_2d<f32>;
@group(0) @binding(1) var s: sampler;
@vertex fn vs(@builtin(vertex_index) id: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32((id << 1u) & 2u), f32(id & 2u)) * 2.0 - 1.0, 0, 1);
}
@fragment fn fs() -> @location(0) vec4f { return textureSampleLevel(t, s, vec2f(0.5), 0.0); }`)
  const pipeline = device.createRenderPipeline({layout: 'auto', vertex: {module}, fragment: {module, targets: [{format: 'rgba8unorm'}]}})
  const layout = pipeline.getBindGroupLayout(0)
  const textureCount = 5000, groupCount = 20000
  const modes: W.GPUAddressMode[] = ['clamp-to-edge', 'repeat', 'mirror-repeat']
  await settle()
  const baseline = stats()
  const after: Stats[] = []
  const started = Date.now()
  // One round in its own frame: nothing it made outlives it but the pixel.
  const play = async (round: number): Promise<void> => {
    const textures: W.GPUTexture[] = [], samplers: W.GPUSampler[] = []
    for (let i = 0; i < textureCount; i++) {
      const texture = device.createTexture({size: [4, 4], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST})
      solid(texture, 0, [i % 256, (i >> 8) % 256, round * 50, 255], 4)
      textures.push(texture)
      samplers.push(device.createSampler({addressModeU: modes[i % 3], magFilter: i % 4 < 2 ? 'linear' : 'nearest'}))
    }
    const views = textures.map(t => t.createView())
    const groups: W.GPUBindGroup[] = []
    for (let i = 0; i < groupCount; i++)
      groups.push(device.createBindGroup({layout, entries: [{binding: 0, resource: views[i % textureCount]},
        {binding: 1, resource: samplers[i % textureCount]}]}))
    const image = target()
    const encoder = device.createCommandEncoder()
    const p = pass(encoder, image.createView())
    p.setPipeline(pipeline)
    for (const group of groups) {
      p.setBindGroup(0, group)
      p.draw(3)
    }
    p.end()
    device.queue.submit([encoder.finish()])
    const last = (groupCount - 1) % textureCount
    assert.deepEqual(pixel(await read(image), 32, 32), [last % 256, (last >> 8) % 256, round * 50, 255], 'round ' + round + ' draws the last group')
    for (const t of textures) t.destroy()
    image.destroy()
  }
  for (let round = 0; round < 3; round++) {
    await play(round)
    await settle()
    after.push(stats())
  }
  const live = after.map(a => a.views.used - baseline.views.used)
  const peak = after[after.length - 1]
  // Everything a round made is gone after GC, and pools stop growing after round one.
  assert.ok(after.every(a => a.groups <= baseline.groups + 1 && a.textures <= baseline.textures + 1), 'bind groups and textures released: ' + JSON.stringify(after.map(a => [a.groups, a.textures])))
  assert.ok(live.every(v => v <= 4), 'view descriptors recycled: ' + live)
  assert.ok(after.every(a => a.samplers.used <= baseline.samplers.used + 4), 'sampler descriptors recycled')
  assert.equal(peak.views.chunks, after[0].views.chunks, 'no pool growth after the first round')
  assert.equal(peak.samplers.chunks, after[0].samplers.chunks, 'no sampler pool growth after the first round')
  console.log('Pass stress: 3 rounds of %d textures, %d samplers, %d bind groups drawn and released in %d ms; ' +
    'peak %d view / %d sampler descriptors in %d / %d chunks, live after GC +%d', textureCount, textureCount, groupCount,
    Date.now() - started, peak.views.peak, peak.samplers.peak, peak.views.chunks, peak.samplers.chunks, live[live.length - 1])
}

// 29. The persistent cache. A cold start compiles WGSL, DXIL and pipeline
// state; a fresh process on the same folder compiles nothing and draws the
// same. Corrupt entries are survived and rewritten, and a pipeline blob the
// driver rejects (another pipeline's, in a valid envelope) falls back to a
// full compile.
{
  const folder = resolve(directory, 'shader-cache-test')
  rmSync(folder, {recursive: true, force: true})
  const run = (): CacheRun => {
    const out = execFileSync(process.execPath, ['--experimental-ffi', fileURLToPath(import.meta.url), directory, '--cache-child', folder],
      {encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit']})
    const line = out.trim().split('\n').pop() ?? ''
    return parseCacheRun(line)
  }
  const cold = run()
  assert.ok(cold.dxilMisses > 0 && cold.psoMisses > 0 && cold.wgslMisses > 0, 'a cold start compiles: ' + JSON.stringify(cold))
  assert.ok(cold.ticks > 0, 'async pipelines compile off the JS thread')
  console.log('Pass async pipelines: 9 compiled on workers in %s ms wall, %s ms of DXC in all, %d JS timer ticks meanwhile',
    cold.asyncMs.toFixed(1), cold.compileMs.toFixed(1), cold.ticks)
  const warm = run()
  assert.deepEqual([warm.dxilMisses, warm.psoMisses, warm.wgslMisses], [0, 0, 0], 'a warm start compiles nothing: ' + JSON.stringify(warm))
  assert.equal(warm.psoHits, cold.psoMisses, 'every pipeline comes from its cached blob')
  assert.deepEqual(warm.output, cold.output, 'warm output is identical')
  console.log('Pass cache: cold %s ms (%d DXIL + %d PSO + %d WGSL compiles, %s ms DXC), warm %s ms (0 compiles, %d PSO + %d DXIL hits, %s ms loading)',
    cold.ms.toFixed(1), cold.dxilMisses, cold.psoMisses, cold.wgslMisses, cold.compileMs.toFixed(1), warm.ms.toFixed(1), warm.psoHits,
    warm.dxilHits, warm.loadMs.toFixed(1))
  const files = readdirSync(folder)
  const of = (ext: string): string[] => files.filter(f => f.endsWith(ext)).map(f => resolve(folder, f))
  const [dxil] = of('.wgdxil'), [wgslFile] = of('.wgsl'), psos = of('.pso')
  assert.ok(dxil && wgslFile && psos.length >= 2, 'the cache holds DXIL, WGSL and pipeline entries')
  writeFileSync(dxil, 'not a cache entry')
  const text = readFileSync(wgslFile)
  writeFileSync(wgslFile, text.subarray(0, text.length >> 1))
  // Entry layout (shader-cache.inl BlobHeader): magic[8], key[32], data digest[32], u64 size, data.
  const victim = readFileSync(psos[0]), other = readFileSync(psos[1]), payload = other.subarray(80)
  const forged = Buffer.concat([victim.subarray(0, 40), createHash('sha256').update(payload).digest(), Buffer.alloc(8), payload])
  forged.writeBigUInt64LE(BigInt(payload.length), 72)
  writeFileSync(psos[0], forged)
  const repaired = run()
  assert.deepEqual(repaired.output, cold.output, 'output after corruption is identical')
  assert.equal(repaired.corrupt, 1, 'the garbled DXIL entry fails its envelope check')
  assert.equal(repaired.psoRejected, 1, 'the driver rejected the foreign pipeline blob')
  assert.deepEqual([repaired.dxilMisses, repaired.psoMisses, repaired.wgslMisses], [1, 1, 1], 'exactly the damaged entries were compiled again')
  const again = run()
  assert.deepEqual([again.dxilMisses, again.psoMisses, again.wgslMisses, again.corrupt, again.psoRejected], [0, 0, 0, 0, 0],
    'the rewritten entries hit: ' + JSON.stringify(again))
  assert.deepEqual(again.output, cold.output)
  rmSync(folder, {recursive: true, force: true})
  console.log('Pass cache: a garbled DXIL entry, a truncated WGSL entry and a rejected pipeline blob are recompiled and rewritten')
}

// 30. Exiting without close(): process.exit(0) with a renderer open, a
// pipeline compiling and a draw done exits with code 0, with and without the
// cache, and with the exit-time close (driver.mts) removed so only the DLL's
// own detach handling is left. An abrupt first run leaves a complete cache:
// the second run finds the pipeline whose async compile the first never awaited.
{
  const folder = resolve(directory, 'shader-cache-exit')
  rmSync(folder, {recursive: true, force: true})
  const child = (...args: string[]): {status: number | null, out: string} => {
    const r = spawnSync(process.execPath, ['--experimental-ffi', fileURLToPath(import.meta.url), directory, '--exit-child', ...args],
      {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']})
    return {status: r.status, out: r.stdout}
  }
  for (const variant of [[folder, 'handler'], ['', 'handler'], [folder, 'native'], ['', 'native']]) {
    const {status} = child(...variant)
    assert.equal(status, 0, 'process.exit(0) without close() exits 0: ' + (variant[0] ? 'cache' : 'no cache') + ', ' + variant[1])
  }
  rmSync(folder, {recursive: true, force: true})
  assert.equal(child(folder, 'handler').status, 0)
  const second = child(folder, 'handler', 'await')
  assert.equal(second.status, 0)
  const run = parseCacheRun(second.out.trim().split('\n').pop() ?? '')
  assert.deepEqual([run.dxilMisses, run.psoMisses, run.wgslMisses], [0, 0, 0], 'the abrupt first run cached everything: ' + second.out)
  rmSync(folder, {recursive: true, force: true})
  console.log('Pass exit without close(): code 0 with and without the cache, with and without the exit-time close; the cache is complete')
}

// 31. Builtins on constant f32 arguments. three's AttributeNode stands in
// 0.0 for a missing attribute, so shaders take fwidth() of a constant; naga
// once wrote the bare literal and DXC picked the double overload (DXIL
// validation: "intrinsic overload must be valid"). Every derivative form on
// literals, a let of a literal, splats and composes, plus math, relational
// and select calls whose arguments are all constants (naga's front end could
// not concretize mix, smoothstep and determinant of literals at all).
{
  const bytes = await shade(`@fragment fn fs() -> @location(0) vec4f {
  let x = 0.0;
  let d = fwidth(0.0) + dpdx(1.0) + dpdy(x) + dpdxCoarse(0.5) + dpdyCoarse(x) + dpdxFine(x) + dpdyFine(vec2(0.5)).x +
    fwidthCoarse(vec3(1.0)).y + fwidthFine(vec2f(2.0, x)).y;
  let m = step(0.5, 1.0) * clamp(2.0, 0.0, 1.0) * pow(2.0, 0.0) * max(min(1.0, 3.0), 0.0) * mix(0.0, 1.0, 1.0);
  let z = smoothstep(0.0, 1.0, 0.0) + f32(!all(vec2(true))) + abs(dpdx(-1.0)) + determinant(mat2x2(1.0, 2.0, 2.0, 4.0)) +
    normalize(vec2(0.0, 1.0)).x;
  return vec4f(d + m, select(0.0, 1.0, true), z, 1.0);
}`)
  assert.deepEqual(pixel(bytes, 32, 32), [255, 255, 0, 255])
  console.log('Pass fwidth(0.0), dpdx(1.0), dpdy(let x = 0.0) and every derivative form on constants, with math on constants')
}

// 32. copyExternalImageToTexture from every source a Node DOM host offers,
// as structural stand-ins (the layer reads them without DOM types): ImageData,
// an ImageBitmap with data, a 2D canvas, a decoded <img> drawn through the
// host's OffscreenCanvas. origin, size, flipY and premultipliedAlpha act the
// same for all; an undecoded image and an unknown source throw.
{
  const width = 4, height = 2
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) data.set([x * 10 + 1, y * 100 + 1, 7, x === 3 ? 128 : 255], (y * width + x) * 4)
  const at = (bytes: Uint8Array | Uint8ClampedArray, x: number, y: number, stride: number): number[] =>
    Array.from(bytes.subarray(y * stride + x * 4, y * stride + x * 4 + 4))
  interface Pixels { readonly width: number, readonly height: number, readonly data: Uint8ClampedArray }
  class ImageData implements Pixels { readonly width: number = width; readonly height: number = height; readonly data: Uint8ClampedArray = data }
  class ImageBitmap { readonly width = width; readonly height = height; get data(): Uint8ClampedArray { return data } }
  const decoded = new WeakMap<object, Uint8ClampedArray>()
  class Context2D {
    readonly pixels: Uint8ClampedArray
    readonly width: number
    readonly height: number
    constructor(width: number, height: number) {
      this.width = width
      this.height = height
      this.pixels = new Uint8ClampedArray(width * height * 4)
    }
    drawImage(image: object, x: number, y: number): void {
      const from = decoded.get(image)
      if (from && x === 0 && y === 0) this.pixels.set(from.subarray(0, this.pixels.length))
    }
    getImageData(x: number, y: number, w: number, h: number): Pixels {
      assert.deepEqual([x, y, w, h], [0, 0, this.width, this.height])
      return {width: w, height: h, data: this.pixels}
    }
  }
  class HTMLCanvasElement {
    readonly context: Context2D
    readonly width: number
    readonly height: number
    constructor(width: number, height: number) {
      this.width = width
      this.height = height
      this.context = new Context2D(width, height)
    }
    getContext(type: string): Context2D | null { return type === '2d' ? this.context : null }
  }
  class OffscreenCanvas extends HTMLCanvasElement {}
  class HTMLImageElement { complete = true; naturalWidth = width; naturalHeight = height }
  class HTMLVideoElement { videoWidth = 4; videoHeight = 2 }
  const canvas = new HTMLCanvasElement(width, height)
  canvas.context.pixels.set(data)
  const image = new HTMLImageElement()
  decoded.set(image, data)
  const copy = async (source: object, options: {origin?: [number, number], flipY?: boolean, premultipliedAlpha?: boolean} = {},
    size: [number, number] = [width, height]): Promise<Uint8Array> => {
    const texture = device.createTexture({size: [width, height], format: 'rgba8unorm',
      usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT})
    const info = {source, origin: options.origin, flipY: options.flipY} as W.GPUCopyExternalImageSourceInfo
    device.queue.copyExternalImageToTexture(info, {texture, premultipliedAlpha: options.premultipliedAlpha}, size)
    const buffer = device.createBuffer({size: 256 * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ})
    const encoder = device.createCommandEncoder()
    encoder.copyTextureToBuffer({texture}, {buffer, bytesPerRow: 256}, [width, height])
    device.queue.submit([encoder.finish()])
    await buffer.mapAsync(GPUMapMode.READ)
    const bytes = new Uint8Array(buffer.getMappedRange().slice(0))
    buffer.destroy()
    texture.destroy()
    return bytes
  }
  const Offscreen = Reflect.get(globalThis, 'OffscreenCanvas')
  Object.defineProperty(globalThis, 'OffscreenCanvas', {value: OffscreenCanvas, configurable: true, writable: true})
  try {
    for (const source of [new ImageData(), new ImageBitmap(), canvas, image]) {
      const name = source.constructor.name
      const plain = await copy(source)
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) assert.deepEqual(at(plain, x, y, 256), at(data, x, y, width * 4), name + ' pixel ' + x + ',' + y)
      // A 2x2 region at (1, 0), flipped: the region's bottom row lands first.
      const region = await copy(source, {origin: [1, 0], flipY: true}, [2, 2])
      assert.deepEqual([at(region, 0, 0, 256), at(region, 1, 1, 256)], [at(data, 1, 1, width * 4), at(data, 2, 0, width * 4)], name + ' origin + flipY')
      const premultiplied = await copy(source, {premultipliedAlpha: true})
      assert.deepEqual(at(premultiplied, 3, 0, 256), [16, 1, 4, 128], name + ' premultipliedAlpha')
    }
    // A host raster handed over as it is: Skia's premultiplied BGRA with padded
    // 32-byte rows, through the hostPixels symbol (no draw, no getImageData).
    const pitch = 32
    const raster = new Uint8Array(pitch * height)
    const premul = (c: number, a: number): number => Math.floor((c * a + 127) / 255)
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const [r, g, b, a] = at(data, x, y, width * 4)
        raster.set([premul(b, a), premul(g, a), premul(r, a), a], y * pitch + x * 4)
      }
    const host = {[hostPixelsSymbol]: () => ({width, height, data: raster, rowBytes: pitch, format: 'bgra8unorm', premultiplied: true})}
    const straight = await copy(host)
    const unpremul = (c: number, a: number): number => a ? Math.min(255, Math.floor((c * 255 + Math.floor(a / 2)) / a)) : 0
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const [r, g, b, a] = at(data, x, y, width * 4)
        const expected = a === 255 ? [r, g, b, a] : [unpremul(premul(r, a), a), unpremul(premul(g, a), a), unpremul(premul(b, a), a), a]
        assert.deepEqual(at(straight, x, y, 256), expected, 'host raster pixel ' + x + ',' + y)
      }
    assert.deepEqual(at(await copy(host, {premultipliedAlpha: true, origin: [1, 0], flipY: true}, [3, 2]), 2, 1, 256), [16, 1, 4, 128],
      'host raster premultipliedAlpha + origin + flipY')
    const pending = new HTMLImageElement()
    pending.complete = false
    await assert.rejects(copy(pending), (e: unknown) => e instanceof DOMException && e.name === 'InvalidStateError')
    await assert.rejects(copy(new HTMLVideoElement()), (e: unknown) => e instanceof TypeError && e.message.includes('HTMLVideoElement'))
    await assert.rejects(copy(new ImageData(), {origin: [2, 0]}), (e: unknown) => e instanceof DOMException && e.name === 'OperationError')
  } finally {
    if (Offscreen === undefined) Reflect.deleteProperty(globalThis, 'OffscreenCanvas')
    else Object.defineProperty(globalThis, 'OffscreenCanvas', {value: Offscreen, configurable: true, writable: true})
  }
  console.log('Pass copyExternalImageToTexture: ImageData, ImageBitmap, 2D canvas, decoded <img> and a premultiplied BGRA host raster with padded rows, with origin, flipY and premultipliedAlpha')
}

// 34. Every async pipeline settles: success and the cached repeat resolve;
// a validation failure and a DXC failure (a vertex entry using derivatives,
// rejected by DXIL validation on a worker) reject with GPUPipelineError in
// bounded time; and a caller that yields only through microtasks between
// submits (no timer ever runs) still sees its pipeline, from the submit path.
{
  const bounded = <T,>(promise: Promise<T>, what: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(what + ' never settled')), 10000) })
    return Promise.race([promise, late]).finally(() => clearTimeout(timer))
  }
  const good = wgsl(fullscreen)
  const describe = (module: W.GPUShaderModule, entryPoint = 'vs'): W.GPURenderPipelineDescriptor => ({layout: empty,
    vertex: {module, entryPoint}, fragment: {module, entryPoint: 'fs', targets: [{format: 'rgba8unorm'}]}})
  await bounded(device.createRenderPipelineAsync(describe(good)), 'a new pipeline')
  await bounded(device.createRenderPipelineAsync(describe(good)), 'a cached pipeline')
  const failed = async (promise: Promise<W.GPURenderPipeline>, reason: string, what: string): Promise<string> => {
    try {
      await bounded(promise, what)
    } catch (error) {
      assert.ok(error instanceof GPUPipelineError, what + ': ' + String(error))
      assert.equal(error.reason, reason, what)
      return error.message
    }
    throw new Error(what + ' resolved')
  }
  await failed(device.createRenderPipelineAsync(describe(good, 'missing')), 'validation', 'a missing entry point')
  const derivative = hlsl(fullscreenHlsl.replace('o.pos = float4(p * 2 - 1, 0.3, 1);', 'o.pos = float4(p * 2 - 1, 0.3, 1) + ddx(p.x);'))
  const message = await failed(device.createRenderPipelineAsync(describe(derivative)), 'internal', 'a pipeline DXC refuses')
  const rendered = device.createRenderPipelineAsync({...describe(good), primitive: {topology: 'triangle-strip'}})
  let settled = false
  void rendered.then(() => { settled = true })
  const started = performance.now()
  while (!settled) {
    assert.ok(performance.now() - started < 10000, 'a pipeline awaited through microtasks never settled')
    device.queue.submit([device.createCommandEncoder().finish()])
    await Promise.resolve()
  }
  console.log('Pass async pipelines settle: new and cached resolve, validation and DXC failures reject (%s), microtask-only callers resolve',
    message.split('\n')[0].slice(0, 60))
}

// 35. Upload speed: a 4096x4096 RGBA8 image is a straight copy into the
// upload heap (flipY, premultiplication and the BGRA swap are done natively
// on the way), from ImageData, an ImageBitmap-shaped object and an image
// exposing Symbol.for('gea.hostPixels') (core's node-dom does), and into a
// mip level. The bounds are generous (the GPU and CPU here are shared); the
// figures are printed. A BGRA, flipped, premultiplied copy is read back.
{
  const n = 4096
  const data = new Uint8ClampedArray(n * n * 4)
  const words = new Uint32Array(data.buffer)
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) words[y * n + x] = ((x & 255) | (y & 255) << 8 | 7 << 16 | 128 << 24) >>> 0
  class ImageBitmap { readonly width = n; readonly height = n; get data(): Uint8ClampedArray { return data } }
  let asked = 0
  class HTMLImageElement {
    readonly complete = true
    readonly naturalWidth = n
    readonly naturalHeight = n;
    [Symbol.for('gea.hostPixels')](): {width: number, height: number, data: Uint8ClampedArray} {
      asked++
      return {width: n, height: n, data}
    }
  }
  const texture = device.createTexture({size: [n, n], format: 'rgba8unorm', mipLevelCount: 2,
    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING})
  const timed = (label: string, run: () => void): string => {
    let best = Infinity
    for (let i = 0; i < 3; i++) {
      const started = performance.now()
      run()
      best = Math.min(best, performance.now() - started)
    }
    assert.ok(best < 400, label + ' took ' + best.toFixed(1) + ' ms')
    return label + ' ' + best.toFixed(1) + ' ms'
  }
  const figures = [
    timed('ImageData', () => device.queue.copyExternalImageToTexture({source: {width: n, height: n, data}}, {texture}, [n, n])),
    timed('ImageBitmap', () => device.queue.copyExternalImageToTexture({source: new ImageBitmap()}, {texture}, [n, n])),
    timed('<img>', () => device.queue.copyExternalImageToTexture({source: new HTMLImageElement()}, {texture}, [n, n])),
    timed('flipY + premultiplied', () => device.queue.copyExternalImageToTexture({source: new ImageBitmap(), flipY: true},
      {texture, premultipliedAlpha: true}, [n, n])),
    timed('mip 1', () => device.queue.copyExternalImageToTexture({source: new ImageBitmap(), origin: [5, 9]}, {texture, mipLevel: 1}, [n / 2, n / 2]))
  ]
  assert.equal(asked, 3, 'the image handed its pixels over through the symbol')
  texture.destroy()
  const bgra = device.createTexture({size: [n, n], format: 'bgra8unorm', usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC})
  device.queue.copyExternalImageToTexture({source: new ImageBitmap(), flipY: true}, {texture: bgra, premultipliedAlpha: true}, [n, n])
  const buffer = device.createBuffer({size: n * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ})
  const encoder = device.createCommandEncoder()
  encoder.copyTextureToBuffer({texture: bgra, origin: [0, 1]}, {buffer, bytesPerRow: n * 4}, [n, 1])
  device.queue.submit([encoder.finish()])
  await buffer.mapAsync(GPUMapMode.READ)
  const row = new Uint8Array(buffer.getMappedRange())
  // Row 1 of the texture is source row n - 2 (254 & 255 = 254); x = 200; premultiplied by 128/255.
  const p = (c: number): number => Math.round(c * 128 / 255)
  assert.deepEqual(Array.from(row.subarray(800, 804)), [p(7), p(254), p(200), 128], 'BGRA, flipped, premultiplied')
  buffer.destroy()
  bgra.destroy()
  console.log('Pass 4096x4096 uploads: %s', figures.join(', '))
}

// 36. Back-to-back submits: 48 lists, each stamping its index into one
// 16 MiB buffer and copying it into the other, land in order without the
// thread waiting on the GPU for the list two back (contexts are added
// instead, at most 8); mapAsync and onSubmittedWorkDone resolve by polling.
{
  const bytes = 16 << 20, lists = 48
  const a = device.createBuffer({size: bytes, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST})
  const b = device.createBuffer({size: bytes, usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST})
  const before = webgpu.stats().queue
  for (let i = 0; i < lists; i++) {
    const [from, to] = i % 2 ? [b, a] : [a, b]
    device.queue.writeBuffer(from, 0, new Uint32Array([i]))
    const encoder = device.createCommandEncoder()
    encoder.copyBufferToBuffer(from, 0, to, 0, bytes)
    device.queue.submit([encoder.finish()])
  }
  const readback = device.createBuffer({size: 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ})
  const encoder = device.createCommandEncoder()
  encoder.copyBufferToBuffer(a, 0, readback, 0, 256)
  device.queue.submit([encoder.finish()])
  await Promise.all([readback.mapAsync(GPUMapMode.READ), device.queue.onSubmittedWorkDone()])
  assert.equal(new Uint32Array(readback.getMappedRange(0, 4))[0], lists - 1)
  readback.unmap()
  const after = webgpu.stats().queue
  assert.ok(after.contexts >= 2 && after.contexts <= 8 && after.submits - before.submits >= lists, JSON.stringify(after))
  console.log('Pass back-to-back submits: %d lists, %d contexts, %d waits (%s ms)', lists + 1, after.contexts,
    after.waits - before.waits, (after.waitMs - before.waitMs).toFixed(1))
  for (const buffer of [a, b, readback]) buffer.destroy()
}

// 37. Uploads off the thread. An immutable source (`immutable: true`, as a
// decoded image is) is converted by worker threads after
// copyExternalImageToTexture returns; anything the queue runs later sees the
// pixels, with no await in between: a draw sampling it, copyTextureToTexture,
// a render pass making mip 1, copyTextureToBuffer + mapAsync. Each result is
// bit-identical to the same copy of a mutable source (rows written before the
// call returns). Then: destroy() with the copy pending, 40 x 16 MiB uploads
// (more than the 256 MiB page pool and the 96 MiB a list holds), 300 textures
// with mips, writeTexture split across workers (the caller may change its
// array right after), placed textures starting zeroed on reused blocks, and
// in child processes async creation, close / exit / device loss with copies
// still pending.
{
  const n = 1024
  const reader = (w: number, h: number): W.GPUBuffer =>
    device.createBuffer({size: Math.ceil(w * 4 / 256) * 256 * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ})
  // Tight RGBA8 rows of mip `mip` (w x h).
  async function readBack(texture: W.GPUTexture, w: number, h: number, mip = 0): Promise<Uint8Array> {
    const pitch = Math.ceil(w * 4 / 256) * 256
    const buffer = reader(w, h)
    const encoder = device.createCommandEncoder()
    encoder.copyTextureToBuffer({texture, mipLevel: mip}, {buffer, bytesPerRow: pitch}, [w, h])
    device.queue.submit([encoder.finish()])
    await buffer.mapAsync(GPUMapMode.READ)
    const padded = new Uint8Array(buffer.getMappedRange())
    const out = new Uint8Array(w * h * 4)
    for (let y = 0; y < h; y++) out.set(padded.subarray(y * pitch, y * pitch + w * 4), y * w * 4)
    buffer.unmap()
    buffer.destroy()
    return out
  }
  const usage = GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT
  const load = wgsl(`
@group(0) @binding(0) var src: texture_2d<f32>;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, 0.0, 1.0);
}
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f { return textureLoad(src, vec2i(p.xy), 0); }`)
  const loadPipeline = device.createRenderPipeline({layout: 'auto', vertex: {module: load, entryPoint: 'vs'},
    fragment: {module: load, entryPoint: 'fs', targets: [{format: 'rgba8unorm'}]}})
  const filter = wgsl(`
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var smp: sampler;
struct V { @builtin(position) p: vec4f, @location(0) uv: vec2f }
@vertex fn vs(@builtin(vertex_index) i: u32) -> V {
  let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return V(vec4f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), 0.0, 1.0), uv);
}
@fragment fn fs(v: V) -> @location(0) vec4f { return textureSample(src, smp, v.uv); }`)
  const mipPipelines = new Map((['rgba8unorm', 'bgra8unorm'] as const).map(format => [format,
    device.createRenderPipeline({layout: 'auto', vertex: {module: filter, entryPoint: 'vs'},
      fragment: {module: filter, entryPoint: 'fs', targets: [{format}]}})]))
  const linear = device.createSampler({minFilter: 'linear', magFilter: 'linear'})
  const makeMip = (encoder: W.GPUCommandEncoder, texture: W.GPUTexture, level: number): void => {
    const mipPipeline = mipPipelines.get(texture.format === 'bgra8unorm' ? 'bgra8unorm' : 'rgba8unorm')
    assert.ok(mipPipeline)
    const p = encoder.beginRenderPass({colorAttachments: [{view: texture.createView({baseMipLevel: level, mipLevelCount: 1}),
      loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0]}]})
    p.setPipeline(mipPipeline)
    p.setBindGroup(0, device.createBindGroup({layout: mipPipeline.getBindGroupLayout(0), entries: [
      {binding: 0, resource: texture.createView({baseMipLevel: level - 1, mipLevelCount: 1})}, {binding: 1, resource: linear}]}))
    p.draw(3)
    p.end()
  }
  type Variant = {flipY: boolean, premultipliedAlpha: boolean, format: 'rgba8unorm' | 'bgra8unorm'}
  const variants: Variant[] = [{flipY: false, premultipliedAlpha: false, format: 'rgba8unorm'},
    {flipY: true, premultipliedAlpha: true, format: 'rgba8unorm'}, {flipY: true, premultipliedAlpha: false, format: 'bgra8unorm'}]
  const before = webgpu.stats()
  for (const variant of variants) {
    const data = pattern(n, 3)
    // Per path: the texture, the draw sampling it, the copy of it, all recorded before anything is awaited.
    const run = (immutable: boolean): {texture: W.GPUTexture, drawn: W.GPUTexture, copied: W.GPUTexture} => {
      const texture = device.createTexture({size: [n, n], format: variant.format, mipLevelCount: 2, usage})
      device.queue.copyExternalImageToTexture({source: {width: n, height: n, data, immutable}, flipY: variant.flipY},
        {texture, premultipliedAlpha: variant.premultipliedAlpha}, [n, n])
      const drawn = device.createTexture({size: [n, n], format: 'rgba8unorm', usage})
      const copied = device.createTexture({size: [n, n], format: variant.format, usage})
      const encoder = device.createCommandEncoder()
      const p = encoder.beginRenderPass({colorAttachments: [{view: drawn.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0]}]})
      p.setPipeline(loadPipeline)
      p.setBindGroup(0, device.createBindGroup({layout: loadPipeline.getBindGroupLayout(0), entries: [
        {binding: 0, resource: texture.createView({baseMipLevel: 0, mipLevelCount: 1})}]}))
      p.draw(3)
      p.end()
      encoder.copyTextureToTexture({texture}, {texture: copied}, [n, n])
      makeMip(encoder, texture, 1)
      device.queue.submit([encoder.finish()])
      return {texture, drawn, copied}
    }
    const owned = run(true), copiedNow = run(false)
    const results: Array<[string, Uint8Array, Uint8Array]> = []
    for (const [label, mip, pick] of [['readback', 0, 'texture'], ['draw', 0, 'drawn'], ['copyTextureToTexture', 0, 'copied'],
      ['mip 1', 1, 'texture']] as const) {
      const size = mip ? n / 2 : n
      results.push([label, await readBack(owned[pick], size, size, mip), await readBack(copiedNow[pick], size, size, mip)])
    }
    for (const [label, a, b] of results) assert.ok(Buffer.compare(a, b) === 0, label + ' differs from the synchronous copy ' + JSON.stringify(variant))
    // And the pixels are the source's: row 5 of the texture is source row 5 (or n - 6 when flipped), x = 9.
    const [, base] = results[0]
    const at = (5 * n + 9) * 4, from = ((variant.flipY ? n - 6 : 5) * n + 9) * 4
    const [r, g, b, a] = Array.from(data.subarray(from, from + 4))
    const scale = (c: number): number => variant.premultipliedAlpha ? Math.round(c * a / 255) : c
    const expected = variant.format === 'bgra8unorm' ? [scale(b), scale(g), scale(r), a] : [scale(r), scale(g), scale(b), a]
    assert.deepEqual(Array.from(base.subarray(at, at + 4)), expected, 'source pixel ' + JSON.stringify(variant))
    for (const t of [...Object.values(owned), ...Object.values(copiedNow)]) t.destroy()
  }
  const mid = webgpu.stats()
  assert.ok(mid.uploads.async - before.uploads.async === variants.length && mid.uploads.sync > before.uploads.sync, JSON.stringify(mid.uploads))
  assert.ok(mid.entries !== null && mid.entries.CopyImage.workerMs > 0, JSON.stringify(mid.entries?.CopyImage))

  // destroy() while the copy is pending, then a texture on the freed blocks.
  {
    const doomed = device.createTexture({size: [2048, 2048], format: 'rgba8unorm', usage})
    device.queue.copyExternalImageToTexture({source: {width: 2048, height: 2048, data: pattern(2048, 5), immutable: true}}, {texture: doomed}, [2048, 2048])
    doomed.destroy()
    const data = pattern(2048, 6)
    const next = device.createTexture({size: [2048, 2048], format: 'rgba8unorm', usage})
    device.queue.copyExternalImageToTexture({source: {width: 2048, height: 2048, data, immutable: true}}, {texture: next}, [2048, 2048])
    assert.ok(Buffer.compare(await readBack(next, 2048, 2048), data) === 0, 'upload after a destroyed pending upload')
    next.destroy()
  }

  // More than the page pool holds: 40 x 16 MiB with no wait, every one checked.
  {
    const count = 40, side = 2048
    const sources = Array.from({length: count}, (_, i) => pattern(side, 100 + i))
    const textures = sources.map(data => {
      const texture = device.createTexture({size: [side, side], format: 'rgba8unorm', usage})
      device.queue.copyExternalImageToTexture({source: {width: side, height: side, data, immutable: true}}, {texture}, [side, side])
      return texture
    })
    for (let i = 0; i < count; i++) assert.ok(Buffer.compare(await readBack(textures[i], side, side), sources[i]) === 0, 'upload ' + i + ' of ' + count)
    for (const t of textures) t.destroy()
  }

  // 300 textures with mips (one in ten 2048x2048, the rest 512x512), sampled in one pass each right after.
  {
    const made: Array<{texture: W.GPUTexture, side: number, data: Uint8Array}> = []
    for (let i = 0; i < 300; i++) {
      const side = i % 10 === 0 ? 2048 : 512
      const data = pattern(side, 1000 + i)
      const levels = Math.log2(side) + 1
      const texture = device.createTexture({size: [side, side], format: 'rgba8unorm', mipLevelCount: levels, usage})
      device.queue.copyExternalImageToTexture({source: {width: side, height: side, data, immutable: true}}, {texture}, [side, side])
      const encoder = device.createCommandEncoder()
      for (let level = 1; level < levels; level++) makeMip(encoder, texture, level)
      device.queue.submit([encoder.finish()])
      made.push({texture, side, data})
    }
    for (const i of [0, 1, 150, 299]) {
      const {texture, side, data} = made[i]
      assert.ok(Buffer.compare(await readBack(texture, side, side), data) === 0, 'stress texture ' + i)
    }
    // The last mip of the last one: one pixel, the mean of its 512x512 source (within rounding of 9 box steps).
    const last = made[299]
    const tip = await readBack(last.texture, 1, 1, Math.log2(last.side))
    let sum = 0
    for (let i = 0; i < last.data.length; i += 4) sum += last.data[i]
    assert.ok(Math.abs(tip[0] - sum / (last.data.length / 4)) < 6, 'mip chain tip ' + tip[0] + ' vs ' + (sum / (last.data.length / 4)).toFixed(1))
    for (const {texture} of made) texture.destroy()
  }

  // writeTexture: 16 MiB split across workers, the array changed right after the call; a 2D array with 53 layers.
  {
    const side = 2048
    const data = pattern(side, 7)
    const expected = data.slice()
    const texture = device.createTexture({size: [side, side], format: 'rgba8unorm', usage})
    device.queue.writeTexture({texture}, data, {bytesPerRow: side * 4}, [side, side])
    data.fill(0)
    assert.ok(Buffer.compare(await readBack(texture, side, side), expected) === 0, 'writeTexture rows')
    texture.destroy()
    const layers = 53, w = 4096, h = 3
    const values = new Float32Array(w * h * 4 * layers)
    for (let i = 0; i < values.length; i++) values[i] = (i % 977) / 977
    const array = device.createTexture({size: [w, h, layers], format: 'rgba32float', usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC})
    device.queue.writeTexture({texture: array}, values, {bytesPerRow: w * 16, rowsPerImage: h}, [w, h, layers])
    const buffer = device.createBuffer({size: w * 16 * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ})
    const encoder = device.createCommandEncoder()
    encoder.copyTextureToBuffer({texture: array, origin: [0, 0, 41]}, {buffer, bytesPerRow: w * 16, rowsPerImage: h}, [w, h, 1])
    device.queue.submit([encoder.finish()])
    await buffer.mapAsync(GPUMapMode.READ)
    assert.deepEqual(new Float32Array(buffer.getMappedRange()), values.subarray(41 * w * h * 4, 42 * w * h * 4), 'array layer 41')
    buffer.unmap()
    buffer.destroy()
    array.destroy()
  }

  // Placed textures start zeroed: a sampled texture and a render target on blocks a freed one wrote.
  {
    const side = 1024
    for (const target of [false, true]) {
      const flags = target ? usage : GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING
      const dirty = device.createTexture({size: [side, side], format: 'rgba8unorm', usage: flags})
      device.queue.writeTexture({texture: dirty}, pattern(side, 9), {bytesPerRow: side * 4}, [side, side])
      await device.queue.onSubmittedWorkDone()
      dirty.destroy()
      await device.queue.onSubmittedWorkDone()
      const fresh = device.createTexture({size: [side, side], format: 'rgba8unorm', usage: flags})
      const bytes = await readBack(fresh, side, side)
      assert.ok(bytes.every(v => v === 0), (target ? 'render target' : 'texture') + ' on reused blocks is not zero')
      fresh.destroy()
    }
  }

  await device.queue.onSubmittedWorkDone()
  const after = webgpu.stats()
  assert.equal(after.uploads.pending, 0, JSON.stringify(after.uploads))
  assert.equal(after.uploads.heldLists, 0, JSON.stringify(after.uploads))
  assert.ok(after.textureHeaps.placed > 300 && after.textureHeaps.zeroFills > 0 && after.textureHeaps.targetClears > 0,
    JSON.stringify(after.textureHeaps))
  console.log('Pass async uploads: draw, copy, mips and readback match the synchronous copy (%d variants); destroy pending; ' +
    '40 x 16 MiB; 300 textures; writeTexture; zeroed reuse. uploads %s, heaps %s', variants.length, JSON.stringify(after.uploads),
    JSON.stringify(after.textureHeaps))

  // node-dom's DecodedImage (core, beside this repository): immutable host pixels with retain(). Decoded,
  // copied, closed at once; the upload still reads the decoded pixels and the buffer is freed afterwards.
  const nodeDom = new URL('../../../../../../core/packages/core/node-dom/index.ts', import.meta.url)
  if (existsSync(nodeDom)) {
    const module: unknown = await import(nodeDom.href)
    const decodeImage: unknown = Reflect.get(Object(module), 'decodeImage')
    assert.equal(typeof decodeImage, 'function')
    const side = 512
    const rgba = pattern(side, 21)
    const image: unknown = Reflect.apply(decodeImage as (bytes: Uint8Array) => unknown, undefined, [pngOf(side, rgba)])
    assert.ok(typeof image === 'object' && image !== null)
    const own: unknown = Reflect.get(image, hostPixelsSymbol)
    assert.equal(typeof own, 'function')
    const view: unknown = Reflect.apply(own as () => unknown, image, [])
    assert.ok(typeof view === 'object' && view !== null && Reflect.get(view, 'immutable') === true)
    const data: unknown = Reflect.get(view, 'data')
    assert.ok(data instanceof Uint8Array && Buffer.compare(data, rgba) === 0, 'decoded as encoded')
    const before = webgpu.stats().uploads.async
    const texture = device.createTexture({size: [side, side], format: 'rgba8unorm', usage})
    device.queue.copyExternalImageToTexture({source: image} as W.GPUCopyExternalImageSourceInfo, {texture}, [side, side])
    const close: unknown = Reflect.get(image, 'close')
    Reflect.apply(close as () => void, image, [])
    assert.equal(webgpu.stats().uploads.async, before + 1, 'the decoded image was copied after the call returned')
    assert.ok(data.length > 0, 'close() left the retained buffer alone')
    assert.ok(Buffer.compare(await readBack(texture, side, side), rgba) === 0, 'DecodedImage closed during its upload')
    texture.destroy()
    // The layer lets go once the copy has executed (the read back above waited for it); close() then freed the buffer.
    for (let i = 0; i < 100 && data.length > 0; i++) await new Promise(done => setTimeout(done, 5))
    assert.equal(data.length, 0, 'the buffer is freed once the upload releases it')
    console.log('Pass node-dom DecodedImage: copied, closed at once, read back identical, freed after the upload')
  } else console.log('Skip node-dom DecodedImage: no core checkout beside this repository')

  for (const mode of ['create', 'close', 'exit', 'lost']) {
    const child = spawnSync(process.execPath, ['--experimental-ffi', fileURLToPath(import.meta.url), directory, '--upload-child', mode],
      {encoding: 'utf8', timeout: 120000})
    const line = child.stdout.trim().split('\n').pop() ?? ''
    assert.equal(child.status, 0, mode + ': ' + child.stderr.slice(-2000))
    assert.ok(line.startsWith('{'), mode + ': ' + child.stdout.slice(-500))
    console.log('Pass upload child %s: %s', mode, line)
  }
}

// 33. stats() on the object createD3D12WebGPU returns.
{
  const stats = webgpu.stats()
  assert.ok(stats.queue.contexts >= 2 && stats.queue.submits > 0, JSON.stringify(stats.queue))
  // The 4096x4096 uploads (test 35) take their staging pages back from the shared pool.
  assert.ok(stats.queue.pagesCreated > 0 && stats.queue.pagesReused > 0 && stats.queue.pooledMiB <= 256, JSON.stringify(stats.queue))
  console.log('Pass upload page pool: %d made, %d reused, %s MiB pooled', stats.queue.pagesCreated, stats.queue.pagesReused, stats.queue.pooledMiB.toFixed(0))
  // Per-entry counters (entryStats): every submit and image copy is counted, and fence waits stay inside their entry.
  const entries = stats.entries
  assert.ok(entries !== null && entries.Submit.calls > 0 && entries.CopyImage.calls > 0 && entries.Submit.waitMs <= entries.Submit.ms &&
    entries['native.executeList'].calls > 0 && entries['native.executeList'].calls <= stats.queue.submits, JSON.stringify(entries))
  console.log('Pass entry stats: %s', Object.entries(entries).slice(0, 6).map(([name, e]) => name + ' ' + e.calls + 'x ' + e.ms.toFixed(1) + ' ms').join(', '))
  assert.ok(stats.views.peak > 0 && stats.cache.directory !== null && stats.cache.hits + stats.cache.misses > 0, JSON.stringify(stats))
  assert.equal(stats.cache.misses, stats.cache.wgsl.misses + stats.cache.dxil.misses + stats.cache.pso.misses + stats.cache.gl.misses)
  console.log('Pass stats(): %d live groups, cache %d hits / %d misses', stats.groups, stats.cache.hits, stats.cache.misses)
}

// 11. Present to the hidden swap chain, read back through the shared screen.
{
  const context = webgpu.canvas.getContext('webgpu')
  context.configure({device, format: webgpu.gpu.getPreferredCanvasFormat()})
  const texture = context.getCurrentTexture()
  const encoder = device.createCommandEncoder()
  const top = encoder.beginRenderPass({colorAttachments: [{view: texture.createView(), loadOp: 'clear', storeOp: 'store',
    clearValue: [0, 0, 1, 1]}]})
  top.setScissorRect(0, 0, size, size / 2)
  top.end()
  device.queue.submit([encoder.finish()])
  await new Promise(done => setImmediate(done))
  await new Promise(done => setImmediate(done))
  const pixels = new Uint8Array(size * size * 4)
  const gl = loadNative(directory)
  assert.equal(gl.dxReadPixels(0, 0, size, size, 0x1908, 0x1401, 4, getRawPointer(pixels)), 1)
  // GL row order: row 0 is the bottom of the image.
  assert.deepEqual(Array.from(pixels.subarray(0, 4)), [0, 0, 255, 255])
  // The host's own capture, finish, statistics and name (no WebGL2 context here): rows top first.
  webgpu.finish()
  const captured = webgpu.readPixels()
  const row = size * 4
  for (let y = 0; y < size; y += 7)
    assert.deepEqual(captured.subarray(y * row, (y + 1) * row), pixels.subarray((size - 1 - y) * row, (size - y) * row), 'readPixels row ' + y)
  const frames = webgpu.frameStatistics()
  assert.ok(webgpu.name.length > 0 && frames.submits > 0, JSON.stringify(frames))
  webgpu.resetFrameStatistics()
  console.log('Pass present to the hidden swap chain; readPixels, finish and frame statistics on', webgpu.name)
}

webgpu.close()
console.log('webgpu ok')

interface CacheRun {
  ms: number, asyncMs: number, ticks: number, output: number[], dxilHits: number, dxilMisses: number, psoHits: number, psoMisses: number, psoRejected: number,
  wgslHits: number, wgslMisses: number, compileMs: number, loadMs: number, corrupt: number
}
function parseCacheRun(line: string): CacheRun {
  const raw: unknown = JSON.parse(line)
  const at = (...path: string[]): unknown => path.reduce<unknown>((v, k) => typeof v === 'object' && v !== null ? Reflect.get(v, k) : undefined, raw)
  const n = (...path: string[]): number => Number(at(...path))
  const output = at('output')
  return {ms: n('ms'), asyncMs: n('asyncMs'), ticks: n('ticks'), output: Array.isArray(output) ? output.map(Number) : [], dxilHits: n('cache', 'dxil', 'hits'),
    dxilMisses: n('cache', 'dxil', 'misses'), psoHits: n('cache', 'pso', 'hits'), psoMisses: n('cache', 'pso', 'misses'),
    psoRejected: n('cache', 'pso', 'rejected'), wgslHits: n('cache', 'wgsl', 'hits'), wgslMisses: n('cache', 'wgsl', 'misses'),
    compileMs: n('cache', 'compileMs'), loadMs: n('cache', 'loadMs'), corrupt: n('cache', 'corrupt')}
}
// One start on a cache folder: eight render pipelines from one module with
// overrides (async, in parallel), one sync render pipeline and one async
// compute pipeline; prints the pixels, the computed words and wgStats.cache.
async function cacheChild(folder: string): Promise<void> {
  const side = 16
  const started = performance.now()
  const gpu = createD3D12WebGPU({directory, width: side, height: side, cache: {directory: folder}})
  const adapter = await gpu.gpu.requestAdapter()
  assert.ok(adapter)
  const device = await adapter.requestDevice()
  const module = device.createShaderModule({code: `override shade: f32 = 0.0;
@vertex fn vs(@builtin(vertex_index) id: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32((id << 1u) & 2u), f32(id & 2u)) * 2.0 - 1.0, 0.5, 1.0);
}
@fragment fn fs() -> @location(0) vec4f { return vec4f(shade, 0.25, 1.0 - shade, 1.0); }`})
  const plain = device.createShaderModule({code: `@vertex fn vs(@builtin(vertex_index) id: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32((id << 1u) & 2u), f32(id & 2u)) * 2.0 - 1.0, 0.5, 1.0);
}
@fragment fn fs() -> @location(0) vec4f { return vec4f(0.5, 0.5, 0.5, 0.5); }`})
  const counter = device.createShaderModule({code: `@group(0) @binding(0) var<storage, read_write> data: array<u32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) { data[id.x] = id.x * id.x + 7u; }`})
  const target = {format: 'rgba8unorm' as const}
  // The JS thread stays free while workers compile: count timer ticks meanwhile.
  let ticks = 0
  const ticker = setInterval(() => { ticks++ }, 1)
  const asyncStarted = performance.now()
  const [renders, compute] = await Promise.all([
    Promise.all(Array.from({length: 8}, (_, i) => device.createRenderPipelineAsync({layout: 'auto', vertex: {module, constants: {shade: i / 8}},
      fragment: {module, constants: {shade: i / 8}, targets: [target]}}))),
    device.createComputePipelineAsync({layout: 'auto', compute: {module: counter}})
  ])
  const asyncMs = performance.now() - asyncStarted
  clearInterval(ticker)
  const blended = device.createRenderPipeline({layout: 'auto', vertex: {module: plain}, fragment: {module: plain, targets: [{...target,
    blend: {color: {srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha'}, alpha: {srcFactor: 'one', dstFactor: 'zero'}}}]}})
  const ms = performance.now() - started
  const output: number[] = []
  const texture = device.createTexture({size: [side, side], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC})
  const readback = device.createBuffer({size: 256 * side, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ})
  for (const pipeline of [...renders, blended]) {
    const encoder = device.createCommandEncoder()
    const p = encoder.beginRenderPass({colorAttachments: [{view: texture.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 1, 1]}]})
    p.setPipeline(pipeline)
    p.draw(3)
    p.end()
    encoder.copyTextureToBuffer({texture}, {buffer: readback, bytesPerRow: 256}, [side, side])
    device.queue.submit([encoder.finish()])
    await readback.mapAsync(GPUMapMode.READ)
    output.push(...new Uint8Array(readback.getMappedRange(8 * 256 + 8 * 4, 4)))
    readback.unmap()
  }
  const storage = device.createBuffer({size: 256, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC})
  const words = device.createBuffer({size: 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ})
  const encoder = device.createCommandEncoder()
  const pass = encoder.beginComputePass()
  pass.setPipeline(compute)
  pass.setBindGroup(0, device.createBindGroup({layout: compute.getBindGroupLayout(0), entries: [{binding: 0, resource: {buffer: storage}}]}))
  pass.dispatchWorkgroups(1)
  pass.end()
  encoder.copyBufferToBuffer(storage, 0, words, 0, 256)
  device.queue.submit([encoder.finish()])
  await words.mapAsync(GPUMapMode.READ)
  output.push(...new Uint32Array(words.getMappedRange()))
  words.unmap()
  const stats: unknown = JSON.parse(toString(loadWebGPU(directory).wgStats()))
  console.log(JSON.stringify({ms, asyncMs, ticks, output, cache: Reflect.get(Object(stats), 'cache')}))
  gpu.close()
}
// An RGBA8 PNG of side x side straight-alpha rows.
function pngOf(side: number, rgba: Uint8Array): Uint8Array {
  const crc = (bytes: Uint8Array): number => {
    let c = 0xffffffff
    for (const byte of bytes) {
      c ^= byte
      for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1
    }
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, body: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + body.length)
    const view = new DataView(out.buffer)
    view.setUint32(0, body.length)
    out.set(Buffer.from(type, 'latin1'), 4)
    out.set(body, 8)
    view.setUint32(8 + body.length, crc(out.subarray(4, 8 + body.length)))
    return out
  }
  const header = new Uint8Array(13)
  new DataView(header.buffer).setUint32(0, side)
  new DataView(header.buffer).setUint32(4, side)
  header.set([8, 6, 0, 0, 0], 8)
  const raw = new Uint8Array(side * (1 + side * 4))
  for (let y = 0; y < side; y++) raw.set(rgba.subarray(y * side * 4, (y + 1) * side * 4), y * (1 + side * 4) + 1)
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', new Uint8Array(0))])
}
// RGBA8 rows of a side x side image; alpha varies so premultiplication shows.
function pattern(side: number, seed: number): Uint8Array {
  const data = new Uint8Array(side * side * 4)
  const words = new Uint32Array(data.buffer)
  for (let y = 0; y < side; y++)
    for (let x = 0; x < side; x++) {
      const v = Math.imul(x + 1, 2654435761) ^ Math.imul(y + seed, 40503) ^ Math.imul(seed, 97)
      words[y * side + x] = ((v & 0xffffff) | ((x * 3 + y * 5 + seed) & 255) << 24) >>> 0
    }
  return data
}
// create: createD3D12WebGPUAsync with a timer counting while the native thread works, then an upload read back.
// close / exit: 16 x 64 MiB immutable uploads pending, then webgpu.close() or process.exit(0).
// lost: uploads pending, the device removed: fences report the loss, mapAsync rejects, close returns.
async function uploadChild(mode: string): Promise<void> {
  const started = performance.now()
  let ticks = 0
  const ticker = setInterval(() => { ticks++ }, 1)
  const gpu = mode === 'create' ? await createD3D12WebGPUAsync({directory, width: 16, height: 16, cache: false}) :
    createD3D12WebGPU({directory, width: 16, height: 16, cache: false})
  clearInterval(ticker)
  const createMs = performance.now() - started
  const adapter = await gpu.gpu.requestAdapter()
  assert.ok(adapter)
  const device = await adapter.requestDevice()
  const side = mode === 'create' ? 1024 : 4096
  const data = pattern(side, 11)
  const textures = Array.from({length: mode === 'create' ? 1 : 16}, () => {
    const texture = device.createTexture({size: [side, side], format: 'rgba8unorm', usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC})
    device.queue.copyExternalImageToTexture({source: {width: side, height: side, data, immutable: true}}, {texture}, [side, side])
    return texture
  })
  const pending = gpu.stats().uploads.pending
  if (mode === 'exit') {
    console.log(JSON.stringify({pending}))
    process.exit(0)
  }
  if (mode === 'close') {
    gpu.close()
    console.log(JSON.stringify({pending, closed: true}))
    return
  }
  if (mode === 'lost') {
    // The readback is recorded behind the pending copies, then the device goes before the map.
    const buffer = device.createBuffer({size: 256, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ})
    const encoder = device.createCommandEncoder()
    encoder.copyTextureToBuffer({texture: textures[textures.length - 1]}, {buffer, bytesPerRow: 256}, [16, 1])
    device.queue.submit([encoder.finish()])
    assert.ok(loadNative(directory).dxRemoveDevice())
    const outcome = await buffer.mapAsync(GPUMapMode.READ).then(() => 'resolved', (error: unknown) => 'rejected: ' + String(error).slice(0, 80))
    assert.ok(outcome.startsWith('rejected'), outcome)
    gpu.close()
    console.log(JSON.stringify({pending, outcome}))
    return
  }
  const buffer = device.createBuffer({size: side * 4 * side, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ})
  const encoder = device.createCommandEncoder()
  encoder.copyTextureToBuffer({texture: textures[0]}, {buffer, bytesPerRow: side * 4}, [side, side])
  device.queue.submit([encoder.finish()])
  await buffer.mapAsync(GPUMapMode.READ)
  assert.ok(Buffer.compare(new Uint8Array(buffer.getMappedRange()), data) === 0, 'upload after async creation')
  buffer.unmap()
  gpu.close()
  assert.ok(ticks > 0, 'the thread ran timers while the device was made')
  console.log(JSON.stringify({createMs: +createMs.toFixed(1), ticks}))
}
// [folder ('' = no cache), 'handler' | 'native', 'await'?]: one draw, an
// async pipeline left compiling (or awaited, then wgStats printed), exit.
async function exitChild([folder = '', mode = 'handler', wait = '']: string[]): Promise<never> {
  const gpu = createD3D12WebGPU({directory, width: 16, height: 16, cache: folder ? {directory: folder} : false})
  const adapter = await gpu.gpu.requestAdapter()
  assert.ok(adapter)
  const device = await adapter.requestDevice()
  const module = device.createShaderModule({code: `override tint: f32 = 0.0;
@vertex fn vs(@builtin(vertex_index) id: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32((id << 1u) & 2u), f32(id & 2u)) * 2.0 - 1.0, 0.5, 1.0);
}
@fragment fn fs() -> @location(0) vec4f { return vec4f(tint, 1.0, 0.0, 1.0); }`})
  const describe = (tint: number): W.GPURenderPipelineDescriptor => ({layout: 'auto', vertex: {module, constants: {tint}},
    fragment: {module, constants: {tint}, targets: [{format: 'rgba8unorm'}]}})
  const pipeline = device.createRenderPipeline(describe(0))
  const texture = device.createTexture({size: [16, 16], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC})
  const readback = device.createBuffer({size: 256 * 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ})
  const encoder = device.createCommandEncoder()
  const p = encoder.beginRenderPass({colorAttachments: [{view: texture.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1]}]})
  p.setPipeline(pipeline)
  p.draw(3)
  p.end()
  encoder.copyTextureToBuffer({texture}, {buffer: readback, bytesPerRow: 256}, [16, 16])
  device.queue.submit([encoder.finish()])
  await readback.mapAsync(GPUMapMode.READ)
  assert.deepEqual(Array.from(new Uint8Array(readback.getMappedRange(8 * 256 + 32, 4))), [0, 255, 0, 255])
  const later = device.createRenderPipelineAsync(describe(1))
  if (wait) {
    await later
    const stats: unknown = JSON.parse(toString(loadWebGPU(directory).wgStats()))
    console.log(JSON.stringify({ms: 0, output: [], cache: Reflect.get(Object(stats), 'cache')}))
  }
  if (mode === 'native') process.removeAllListeners('exit')
  process.exit(0)
}
