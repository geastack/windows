// node --experimental-ffi desktop\d3d12\webgpu-upload-bench.mts [directory] [--async]
// A start-up load shaped like a game's: image textures uploaded with
// copyExternalImageToTexture and mipmapped by render passes (as three's
// WebGPURenderer does), data textures written with writeTexture (one of them
// an rgba32float 4096x3 array of 53 layers), and render targets; then one
// frame. Prints wall times and, from stats().entries, the milliseconds the
// JavaScript thread spent inside each layer entry point and the time worker
// threads spent for it. Sizes: BENCH_IMAGES (121), BENCH_EDGE (4096),
// BENCH_DATA (79), BENCH_TARGETS (102). BENCH_WORK=<ms> adds that much
// JavaScript work after each image (decode, parse), which async uploads overlap.
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import * as layer from './webgpu.mts'
import {createD3D12WebGPU, GPUTextureUsage, hostPixelsSymbol, type D3D12WebGPU, type D3D12WebGPUOptions} from './webgpu.mts'
import type * as W from './webgpu-types.mts'

const directory = resolve(process.argv.slice(2).find(a => !a.startsWith('--')) ?? fileURLToPath(new URL('../../coverage/d3d12', import.meta.url)))
const env = (name: string, fallback: number): number => Number(process.env[name] ?? fallback)
const images = env('BENCH_IMAGES', 121), edge = env('BENCH_EDGE', 4096), dataCount = env('BENCH_DATA', 79), targets = env('BENCH_TARGETS', 102)
const work = env('BENCH_WORK', 0)
// BENCH_MUTABLE=1: sources without `immutable`, so every copy finishes before copyExternalImageToTexture returns.
const immutable = env('BENCH_MUTABLE', 0) === 0

const options: D3D12WebGPUOptions = {directory, width: 1280, height: 720, hidden: true, entryStats: true}
const started = performance.now()
let webgpu: D3D12WebGPU
const asyncCreate: unknown = Reflect.get(layer, 'createD3D12WebGPUAsync')
if (process.argv.includes('--async') && typeof asyncCreate === 'function') {
  const pending: unknown = Reflect.apply(asyncCreate, undefined, [options])
  if (!(pending instanceof Promise)) throw Error('createD3D12WebGPUAsync returned no promise')
  // What a host does meanwhile: evaluate modules, read files.
  let ticks = 0
  const ticker = setInterval(() => { ticks++ }, 1)
  const created: unknown = await pending
  clearInterval(ticker)
  webgpu = created as D3D12WebGPU
  console.log('async creation: the JavaScript thread ran %d timer ticks meanwhile', ticks)
} else webgpu = createD3D12WebGPU(options)
const createMs = performance.now() - started
const adapter = await webgpu.gpu.requestAdapter()
if (!adapter) throw Error('No adapter')
const device = await adapter.requestDevice()

// Four distinct sources, each handed over as the engine's decoded raster.
const sources = Array.from({length: 4}, (_, k) => {
  const data = new Uint8Array(edge * edge * 4)
  new Uint32Array(data.buffer).fill((0xff000000 | (k * 0x404040 + 0x102030)) >>> 0)
  return {[hostPixelsSymbol]: () => ({width: edge, height: edge, data, rowBytes: edge * 4, format: 'rgba8unorm', premultiplied: false, immutable})}
})
const module = device.createShaderModule({code: `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var smp: sampler;
struct V { @builtin(position) p: vec4f, @location(0) uv: vec2f }
@vertex fn vs(@builtin(vertex_index) i: u32) -> V {
  let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return V(vec4f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), 0.0, 1.0), uv);
}
@fragment fn fs(v: V) -> @location(0) vec4f { return textureSample(src, smp, v.uv); }`})
const mipPipeline = device.createRenderPipeline({layout: 'auto', vertex: {module, entryPoint: 'vs'},
  fragment: {module, entryPoint: 'fs', targets: [{format: 'rgba8unorm'}]}})
const sampler = device.createSampler({minFilter: 'linear', magFilter: 'linear'})
const busy = (ms: number): void => {
  const until = performance.now() + ms
  while (performance.now() < until);
}

const loadStarted = performance.now()
const textures: W.GPUTexture[] = []
const levels = Math.floor(Math.log2(edge)) + 1
for (let i = 0; i < images; i++) {
  const texture = device.createTexture({size: [edge, edge], format: 'rgba8unorm', mipLevelCount: levels,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT})
  device.queue.copyExternalImageToTexture({source: sources[i % sources.length], flipY: i % 2 === 1} as W.GPUCopyExternalImageSourceInfo, {texture}, [edge, edge])
  const encoder = device.createCommandEncoder()
  for (let m = 1; m < levels; m++) {
    const group = device.createBindGroup({layout: mipPipeline.getBindGroupLayout(0), entries: [
      {binding: 0, resource: texture.createView({baseMipLevel: m - 1, mipLevelCount: 1})}, {binding: 1, resource: sampler}]})
    const pass = encoder.beginRenderPass({colorAttachments: [{view: texture.createView({baseMipLevel: m, mipLevelCount: 1}),
      loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0]}]})
    pass.setPipeline(mipPipeline)
    pass.setBindGroup(0, group)
    pass.draw(3)
    pass.end()
  }
  device.queue.submit([encoder.finish()])
  textures.push(texture)
  if (work) busy(work)
}
const imagesMs = performance.now() - loadStarted

const dataStarted = performance.now()
let arrayMs = 0
const kinds: Array<{size: [number, number, number], format: W.GPUTextureFormat, bytes: number}> = [
  {size: [512, 512, 1], format: 'rgba8unorm', bytes: 4}, {size: [256, 256, 1], format: 'rgba16float', bytes: 8},
  {size: [1024, 4, 1], format: 'rgba32float', bytes: 16}, {size: [2048, 2048, 1], format: 'r8unorm', bytes: 1},
  {size: [64, 64, 64], format: 'rgba8unorm', bytes: 4}, {size: [1024, 1024, 1], format: 'rgba16float', bytes: 8}]
const scratch = new Uint8Array(4096 * 3 * 53 * 16)
for (let i = 0; i < dataCount; i++) {
  const big = i === 0
  const kind = big ? {size: [4096, 3, 53] as [number, number, number], format: 'rgba32float' as const, bytes: 16} : kinds[i % kinds.length]
  const [w, h, d] = kind.size
  const t = performance.now()
  const texture = device.createTexture({size: kind.size, format: kind.format, dimension: kind.size[2] > 1 && !big ? '3d' : '2d',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC})
  device.queue.writeTexture({texture}, scratch.subarray(0, w * h * d * kind.bytes), {bytesPerRow: w * kind.bytes, rowsPerImage: h}, kind.size)
  if (big) arrayMs = performance.now() - t
  textures.push(texture)
}
const dataMs = performance.now() - dataStarted

const targetsStarted = performance.now()
const targetKinds: Array<{size: [number, number], format: W.GPUTextureFormat}> = [
  {size: [1920, 1080], format: 'rgba16float'}, {size: [1920, 1080], format: 'depth24plus'}, {size: [960, 540], format: 'rgba16float'},
  {size: [2048, 2048], format: 'depth32float'}, {size: [1024, 1024], format: 'rgba8unorm'}, {size: [480, 270], format: 'rgba16float'}]
for (let i = 0; i < targets; i++) {
  const kind = targetKinds[i % targetKinds.length]
  textures.push(device.createTexture({size: kind.size, format: kind.format,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING}))
}
const targetsMs = performance.now() - targetsStarted

// BENCH_SMALL: that many 512x512 RGBA8 textures with mips (1.3 MiB each), created only.
const smallStarted = performance.now()
for (let i = 0; i < env('BENCH_SMALL', 0); i++)
  textures.push(device.createTexture({size: [512, 512], format: 'rgba8unorm', mipLevelCount: 10,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST}))
const smallMs = performance.now() - smallStarted

// One frame sampling the first image, then the GPU drains.
const frameStarted = performance.now()
const frame = device.createTexture({size: [1920, 1080], format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT})
const encoder = device.createCommandEncoder()
const pass = encoder.beginRenderPass({colorAttachments: [{view: frame.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1]}]})
pass.setPipeline(mipPipeline)
pass.setBindGroup(0, device.createBindGroup({layout: mipPipeline.getBindGroupLayout(0), entries: [
  {binding: 0, resource: textures[0].createView()}, {binding: 1, resource: sampler}]}))
pass.draw(3)
pass.end()
device.queue.submit([encoder.finish()])
const submittedMs = performance.now() - frameStarted
await device.queue.onSubmittedWorkDone()
const drainedMs = performance.now() - frameStarted
const totalMs = performance.now() - started

const stats = webgpu.stats()
const entries = stats.entries ?? {}
const pick = ['CreateTexture', 'CopyImage', 'WriteTexture', 'Submit', 'CreateView', 'CreateBindGroup', 'Signal', 'Wait']
const row = (name: string): string => {
  const e = entries[name]
  if (!e) return name + ' -'
  const worker = Reflect.get(e, 'workerMs')
  return name + ' ' + e.calls + 'x ' + e.ms.toFixed(1) + ' ms' + (e.waitMs ? ' (wait ' + e.waitMs.toFixed(1) + ')' : '') +
    (typeof worker === 'number' && worker ? ' worker ' + worker.toFixed(1) + ' ms' : '')
}
let insideMs = 0
for (const [name, e] of Object.entries(entries)) if (!name.startsWith('native.')) insideMs += e.ms
console.log(JSON.stringify({images, edge, dataCount, targets, work, immutable, textureMode: process.env.GEA_D3D12_TEXTURES ?? 'placed', createMs: +createMs.toFixed(1), imagesMs: +imagesMs.toFixed(1),
  dataMs: +dataMs.toFixed(1), arrayTextureMs: +arrayMs.toFixed(2), targetsMs: +targetsMs.toFixed(1), smallMs: +smallMs.toFixed(1), frameSubmitMs: +submittedMs.toFixed(1),
  frameDrainedMs: +drainedMs.toFixed(1), totalMs: +totalMs.toFixed(1), insideDllMs: +insideMs.toFixed(1)}))
for (const name of pick) console.log('  ' + row(name))
for (const [name, e] of Object.entries(entries)) if (name.startsWith('native.')) console.log('  ' + name + ' ' + e.calls + 'x ' + e.ms.toFixed(1) + ' ms')
console.log('  queue', JSON.stringify(stats.queue))
const extra = Reflect.get(stats, 'uploads')
if (extra !== undefined) console.log('  uploads', JSON.stringify(extra))
const heaps = Reflect.get(stats, 'textureHeaps')
if (heaps !== undefined) console.log('  textureHeaps', JSON.stringify(heaps))
for (const t of textures) t.destroy()
webgpu.close()
