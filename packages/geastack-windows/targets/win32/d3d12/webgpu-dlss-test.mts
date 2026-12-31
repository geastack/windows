// node --experimental-ffi desktop\d3d12\webgpu-dlss-test.mts [directory]
// gea-dlss: the DLSS contract on GPUTextures. A frame rendered by WebGPU
// (top half red, bottom half blue checkers) is upscaled by DLSS super
// resolution and, when available, by ray reconstruction; the output must
// keep the picture the right way up. Then, in a child process (one renderer
// per process), the standalone layer on a window: DLAA, frame generation,
// vsync and resize, with no WebGL2 context.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {dlopen, getRawPointer} from 'node:ffi'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createD3D12WebGPU, GPUBufferUsage, GPUMapMode, GPUTextureUsage} from './webgpu.mts'
import {toHalf} from './webgpu-device.mts'
import type * as W from './webgpu-types.mts'
import type {DlssFrame} from './dlss-types.mts'

const directory = resolve(process.argv[2] ?? fileURLToPath(new URL('../../../../../build/d3d12', import.meta.url)))
const width = 1920, height = 1080
if (process.argv.includes('--windowed')) {
  await windowed()
  process.exit(0)
}
const webgpu = createD3D12WebGPU({directory, width, height, dlss: true})
const adapter = await webgpu.gpu.requestAdapter()
assert.ok(adapter)
if (!adapter.features.has('gea-dlss')) {
  console.log('gea-dlss not offered (DLSS super resolution unavailable here); nothing to check')
  process.exit(0)
}
const plainAdapter = await webgpu.gpu.requestAdapter()
assert.ok(plainAdapter)
const plain = await plainAdapter.requestDevice()
assert.equal(plain.dlss, null, 'dlss is null unless gea-dlss is requested')
const device = await adapter.requestDevice({requiredFeatures: ['gea-dlss']})
device.addEventListener('uncapturederror', event => { throw Error('Uncaptured: ' + String(Reflect.get(Reflect.get(event, 'error'), 'message'))) })
const dlss = device.dlss
assert.ok(dlss)
const support = dlss.support
assert.equal(support.superResolution, true)

const size = dlss.renderSize(width, height, 'quality')
assert.ok(size && size.width < width && size.height < height)
const {width: w, height: h} = size
const sampled = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
const color = device.createTexture({size: [w, h], format: 'rgba16float', usage: sampled | GPUTextureUsage.RENDER_ATTACHMENT})
const depth = device.createTexture({size: [w, h], format: 'depth32float', usage: sampled | GPUTextureUsage.RENDER_ATTACHMENT})
const motion = device.createTexture({size: [w, h], format: 'rg16float', usage: sampled | GPUTextureUsage.RENDER_ATTACHMENT})
const output = device.createTexture({size: [width, height], format: 'rgba8unorm', usage: sampled | GPUTextureUsage.COPY_SRC})

// The scene: WGSL checkers, depth 0.5, zero motion.
const module = device.createShaderModule({code: `
@vertex fn vs(@builtin(vertex_index) id: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32((id << 1u) & 2u), f32(id & 2u)) * 2.0 - 1.0, 0.5, 1);
}
struct Out { @location(0) color: vec4f, @location(1) motion: vec2f }
@fragment fn fs(@builtin(position) at: vec4f) -> Out {
  let check = f32((u32(at.x) / 16u + u32(at.y) / 16u) & 1u);
  let top = at.y < ${h / 2};
  return Out(select(vec4f(0.1, 0.1, 0.4 + 0.5 * check, 1), vec4f(0.4 + 0.5 * check, 0.1, 0.1, 1), top), vec2f(0));
}`})
const pipeline = device.createRenderPipeline({layout: 'auto', vertex: {module}, fragment: {module, targets: [{format: 'rgba16float'}, {format: 'rg16float'}]},
  depthStencil: {format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always'}})
// DLSS frames advance at present, as on the WebGL2 context: each frame
// draws the canvas and lets the layer present it.
const context = webgpu.canvas.getContext('webgpu')
context.configure({device, format: 'rgba8unorm'})
async function present(): Promise<void> {
  const encoder = device.createCommandEncoder()
  encoder.beginRenderPass({colorAttachments: [{view: context.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store'}]}).end()
  device.queue.submit([encoder.finish()])
  await new Promise(done => setImmediate(done))
}
function render(): void {
  const encoder = device.createCommandEncoder()
  const pass = encoder.beginRenderPass({colorAttachments: [
    {view: color.createView(), loadOp: 'clear', storeOp: 'store'}, {view: motion.createView(), loadOp: 'clear', storeOp: 'store'}],
  depthStencilAttachment: {view: depth.createView(), depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 1}})
  pass.setPipeline(pipeline)
  pass.draw(3)
  pass.end()
  device.queue.submit([encoder.finish()])
}
// WebGPU clip space: depth 0..1, column-major like three's matrices.
const near = 0.1, far = 100, fov = Math.PI / 3, f = 1 / Math.tan(fov / 2)
const projection = new Float32Array([f * h / w, 0, 0, 0, 0, f, 0, 0, 0, 0, far / (near - far), -1, 0, 0, near * far / (near - far), 0])
const view = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -5, 1])
const halton = (n: number, b: number): number => { let s = 1, r = 0; for (; n > 0; n = Math.floor(n / b)) { s /= b; r += s * (n % b) } return r }
function frame(i: number): DlssFrame<W.GPUTexture> {
  return {color, depth, motion, output, renderWidth: w, renderHeight: h, jitterX: halton(i + 1, 2) - 0.5, jitterY: halton(i + 1, 3) - 0.5,
    projection, view, previousProjection: projection, previousView: view, near, far, fov, reset: i === 0}
}
async function readOutput(): Promise<Uint8Array> {
  const buffer = device.createBuffer({size: width * 4 * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ})
  const encoder = device.createCommandEncoder()
  encoder.copyTextureToBuffer({texture: output}, {buffer, bytesPerRow: width * 4}, [width, height])
  device.queue.submit([encoder.finish()])
  await buffer.mapAsync(GPUMapMode.READ)
  const bytes = new Uint8Array(buffer.getMappedRange().slice(0))
  buffer.unmap()
  return bytes
}
// Top rows red, bottom rows blue: DLSS saw the frame the right way up.
function judge(bytes: Uint8Array, what: string): void {
  let lit = 0, topRed = 0, bottomBlue = 0
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x += 7) {
    const i = (y * width + x) * 4, r = bytes[i], b = bytes[i + 2]
    if (r + bytes[i + 1] + b > 24) lit++
    if (y < height * 0.4 && r > b + 40) topRed++
    if (y > height * 0.6 && b > r + 40) bottomBlue++
  }
  const columns = Math.ceil(width / 7), band = columns * Math.floor(height * 0.4)
  console.log(what, 'lit', lit, 'top red', (topRed / band * 100).toFixed(1) + '%', 'bottom blue', (bottomBlue / band * 100).toFixed(1) + '%')
  assert.ok(lit > columns * height / 2, what + ' output is not black')
  assert.ok(topRed > band * 0.95 && bottomBlue > band * 0.95, what + ' output keeps the picture upright')
}

assert.throws(() => dlss.evaluate({...frame(0), color: plain.createTexture({size: [w, h], format: 'rgba16float', usage: sampled})}), TypeError)
dlss.configure({mode: 'quality', outputWidth: width, outputHeight: height, hdr: true})
for (let i = 0; i < 8; i++) {
  render()
  dlss.evaluate(frame(i))
  await present()
}
judge(await readOutput(), 'Super resolution ' + w + 'x' + h + ' -> ' + width + 'x' + height)
const stats = dlss.statistics()
assert.equal(stats.mode, 'quality')
assert.equal(stats.renderWidth, w)

if (support.rayReconstruction) {
  dlss.configure({mode: 'quality', outputWidth: width, outputHeight: height, rayReconstruction: true})
  const rr = dlss.renderSize(width, height, 'quality')
  assert.ok(rr)
  assert.deepEqual(rr, size, 'this test reuses the render targets')
  const surface = (rgba: number[]): W.GPUTexture => {
    const t = device.createTexture({size: [w, h], format: 'rgba16float', usage: sampled})
    const halves = new Uint16Array(w * h * 4)
    const one = rgba.map(toHalf)
    for (let i = 0; i < w * h; i++) halves.set(one, i * 4)
    device.queue.writeTexture({texture: t}, halves, {bytesPerRow: w * 8}, [w, h])
    return t
  }
  const surfaces = {diffuseAlbedo: surface([0.8, 0.8, 0.8, 1]), specularAlbedo: surface([0.04, 0.04, 0.04, 1]),
    normalRoughness: surface([0, 0, 1, 0.5])}
  assert.throws(() => dlss.evaluate(frame(0)), /surfaces/)
  for (let i = 0; i < 8; i++) {
    render()
    dlss.evaluate({...frame(i), surfaces})
    await present()
  }
  judge(await readOutput(), 'Ray reconstruction')
}
dlss.configure({mode: 'off', outputWidth: width, outputHeight: height})
// close() returns promptly with Streamline loaded, even where NGX's shutdown
// never returns (its telemetry wait, from a session without a desktop).
const closing = performance.now()
webgpu.close()
const closeMs = performance.now() - closing
assert.ok(closeMs < 1000, 'close() with Streamline took ' + closeMs.toFixed(0) + ' ms')
console.log('Pass close() with Streamline in %s ms', closeMs.toFixed(0))
process.stdout.write(execFileSync(process.execPath, ['--experimental-ffi', fileURLToPath(import.meta.url), directory, '--windowed'],
  {encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit']}))
console.log('webgpu dlss ok', JSON.stringify(support.versions))
process.exit(0)

// A borderless window of the predefined STATIC class (no window procedure)
// and the layer standalone on it: its own swap chain, vsync, DLAA through
// gea-dlss, frame generation with Reflex markers and a HUD-less mark, and a
// resize through webgpu.resize().
async function windowed(): Promise<void> {
  const user32 = dlopen('user32.dll', {
    CreateWindowExW: {return: 'pointer', arguments: ['uint32', 'pointer', 'pointer', 'uint32', 'int32', 'int32', 'int32', 'int32', 'pointer', 'pointer', 'pointer', 'pointer']},
    DestroyWindow: {return: 'int32', arguments: ['pointer']},
    PeekMessageW: {return: 'int32', arguments: ['pointer', 'pointer', 'uint32', 'uint32', 'uint32']},
    DispatchMessageW: {return: 'pointer', arguments: ['pointer']}
  }).functions
  const wide = (text: string): Uint16Array => Uint16Array.from(text + '\0', c => c.charCodeAt(0))
  const name = wide('STATIC'), title = wide('gea-dlss WebGPU standalone')
  const hwnd = BigInt(user32.CreateWindowExW(0, getRawPointer(name), getRawPointer(title), 0x90000000, 0, 0, width, height, 0n, 0n, 0n, 0n))
  if (!hwnd) {
    console.log('Windowed standalone not exercised: no window could be created')
    return
  }
  const message = new Uint8Array(48)
  const pump = (): void => { while (user32.PeekMessageW(getRawPointer(message), 0n, 0, 0, 1)) user32.DispatchMessageW(getRawPointer(message)) }
  let host: ReturnType<typeof createD3D12WebGPU>
  try {
    host = createD3D12WebGPU({directory, width, height, hwnd, dlss: true, vsync: true})
  } catch (e) {
    user32.DestroyWindow(hwnd)
    // A non-interactive logon (ssh, services) has no desktop to present to.
    if (!(e instanceof Error && /0x887A0022/.test(e.message))) throw e
    console.log('Windowed standalone not exercised: this session cannot create a swap chain (DXGI_ERROR_NOT_CURRENTLY_AVAILABLE)')
    return
  }
  try {
    const adapter = await host.gpu.requestAdapter()
    assert.ok(adapter)
    const device = await adapter.requestDevice({requiredFeatures: adapter.features.has('gea-dlss') ? ['gea-dlss'] : []})
    const context = host.canvas.getContext('webgpu')
    context.configure({device, format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST})
    const dlss = device.dlss
    const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT
    let targets: {color: W.GPUTexture, depth: W.GPUTexture, motion: W.GPUTexture, output: W.GPUTexture} | null = null
    const make = (w: number, h: number): NonNullable<typeof targets> => ({
      color: device.createTexture({size: [w, h], format: 'rgba16float', usage}),
      depth: device.createTexture({size: [w, h], format: 'depth32float', usage}),
      motion: device.createTexture({size: [w, h], format: 'rg16float', usage}),
      output: device.createTexture({size: [w, h], format: 'rgba8unorm', usage: usage | GPUTextureUsage.COPY_SRC})
    })
    const run = async (count: number): Promise<void> => {
      for (let i = 0; i < count; i++) {
        pump()
        const canvasTexture = context.getCurrentTexture()
        const encoder = device.createCommandEncoder()
        if (dlss && targets) {
          dlss.marker('simulation-start')
          dlss.marker('simulation-end')
          dlss.marker('render-submit-start')
          const {color, depth, motion, output} = targets
          const w = color.width, h = color.height
          encoder.beginRenderPass({colorAttachments: [{view: color.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [(i % 60) / 60, 0.5, 1 - (i % 60) / 60, 1]}],
            depthStencilAttachment: {view: depth.createView(), depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 1}}).end()
          encoder.beginRenderPass({colorAttachments: [{view: motion.createView(), loadOp: 'clear', storeOp: 'store'}]}).end()
          device.queue.submit([encoder.finish()])
          const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
          dlss.evaluate({color, depth, motion, output, renderWidth: w, renderHeight: h, jitterX: 0, jitterY: 0, projection: identity,
            view: identity, previousProjection: identity, previousView: identity, near: 0.1, far: 100, fov: Math.PI / 3, reset: i === 0})
          const copy = device.createCommandEncoder()
          copy.copyTextureToTexture({texture: output}, {texture: canvasTexture}, [canvasTexture.width, canvasTexture.height])
          device.queue.submit([copy.finish()])
          dlss.markHudless()
          dlss.marker('render-submit-end')
        } else {
          encoder.beginRenderPass({colorAttachments: [{view: canvasTexture.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0.5, 1, 1]}]}).end()
          device.queue.submit([encoder.finish()])
        }
        // The layer presents the canvas after the task.
        await new Promise(done => setImmediate(done))
      }
    }
    if (!dlss) {
      await run(30)
      host.resize(1600, 900)
      await run(10)
      console.log('Pass windowed standalone: presents with vsync and resizes (gea-dlss not offered here)')
      return
    }
    // DLAA: DLSS at the output size.
    dlss.configure({mode: 'dlaa', outputWidth: width, outputHeight: height})
    targets = make(width, height)
    const support = dlss.support
    if (support.frameGeneration) dlss.frameGeneration({enabled: true, generatedFrames: 1})
    dlss.statistics()
    await run(90)
    const on = dlss.statistics()
    assert.equal(on.mode, 'dlaa')
    host.resize(1600, 900)
    dlss.configure({mode: 'dlaa', outputWidth: 1600, outputHeight: 900})
    targets = make(1600, 900)
    await run(30)
    if (support.frameGeneration) {
      dlss.frameGeneration({enabled: false})
      assert.ok(on.generatedFrames > 0, 'frame generation produced frames: ' + JSON.stringify(on))
    }
    await run(5)
    const frames = host.frameStatistics()
    assert.ok(frames.gpuFrames > 0, JSON.stringify(frames))
    console.log('Pass windowed standalone: DLAA, vsync, resize, frame generation %s (%s), %d GPU frames, mean %s ms',
      support.frameGeneration ? 'on' : 'unavailable', JSON.stringify(on), frames.gpuFrames, frames.meanGpuMs?.toFixed(2))
  } finally {
    host.close()
    user32.DestroyWindow(hwnd)
  }
}
