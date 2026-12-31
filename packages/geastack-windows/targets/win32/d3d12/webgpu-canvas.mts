// GPUCanvasContext on the renderer's own swap chain. getCurrentTexture
// hands out one texture per frame; it is presented (flipped into the shared
// screen image and shown, or kept when hidden) on the next task, as a
// browser presents after the rendering task.
//
// A frame is presented once. present() (an extension: browsers have no
// explicit present) shows the frame now, and the automatic present after
// the task then does nothing; calling present() again before the next
// getCurrentTexture() does nothing either. So an application may call
// present() at the end of its frame without presenting twice.
import type * as W from './webgpu-types.mts'
import {GPUTextureUsage} from './webgpu-constants.mts'
import {D3D12Device, D3D12Texture, ValidationFailure} from './webgpu-device.mts'

export interface CanvasSize {
  width: number
  height: number
}
export class D3D12CanvasContext implements W.GPUCanvasContext {
  readonly canvas: CanvasSize
  #configuration: W.GPUCanvasConfiguration | null = null
  #device: D3D12Device | null = null
  #texture: D3D12Texture | null = null
  #pending = false
  /** A texture was acquired by getCurrentTexture() since the last present. */
  #frame = false
  constructor(canvas: CanvasSize) { this.canvas = canvas }
  configure(configuration: W.GPUCanvasConfiguration): undefined {
    const device = configuration.device
    if (!(device instanceof D3D12Device)) throw new TypeError('configure() needs a device from this adapter')
    if (!['bgra8unorm', 'rgba8unorm', 'rgba16float'].includes(configuration.format))
      throw new TypeError('Canvas format must be bgra8unorm, rgba8unorm or rgba16float')
    this.#configuration = {...configuration}
    this.#device = device
    this.#texture?.destroy()
    this.#texture = null
    this.#frame = false
    return
  }
  unconfigure(): undefined {
    this.#texture?.destroy()
    this.#texture = null
    this.#frame = false
    this.#configuration = null
    this.#device = null
    return
  }
  getConfiguration(): W.GPUCanvasConfiguration | null { return this.#configuration ? {...this.#configuration} : null }
  getCurrentTexture(): W.GPUTexture {
    const c = this.#configuration, device = this.#device
    if (!c || !device) throw new DOMException('getCurrentTexture() before configure()', 'InvalidStateError')
    const t = this.#texture
    if (t && t.width === this.canvas.width && t.height === this.canvas.height) {
      this.#schedule()
      return t
    }
    t?.destroy()
    const texture = device.createTexture({
      label: 'canvas', size: [this.canvas.width, this.canvas.height], format: c.format,
      usage: (c.usage ?? GPUTextureUsage.RENDER_ATTACHMENT) | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
      viewFormats: [...(c.viewFormats ?? [])]
    })
    if (!(texture instanceof D3D12Texture)) throw new ValidationFailure('Canvas texture creation failed')
    this.#texture = texture
    this.#schedule()
    return texture
  }
  #schedule(): void {
    this.#frame = true
    if (this.#pending) return
    this.#pending = true
    setImmediate(() => {
      this.#pending = false
      this.present()
    })
  }
  /**
   * Shows the current frame now. Called automatically after the task that
   * acquired it; idempotent per frame: once a frame is presented, further
   * calls (explicit or the automatic one) do nothing until the next
   * getCurrentTexture().
   */
  present(): void {
    if (!this.#frame) return
    this.#frame = false
    const t = this.#texture, device = this.#device
    if (!t || !device || !t.valid) return
    device.guard(() => device.native.check(device.native.api.wgPresent(t.id)), () => undefined)
  }
}
