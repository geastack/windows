/// <reference lib="dom" />
// Types only, no Node imports: browser programs import the DLSS contract from here.
// NVIDIA DLSS through Streamline, offered by the Direct3D 12 context as the
// GEA_dlss extension. Streamline and the DLSS libraries are loaded at run time
// from the directory of gea-d3d12.dll. When they are missing, or the adapter
// or driver cannot run a feature, the extension still exists and reports why.

export type DlssMode = 'off' | 'dlaa' | 'quality' | 'balanced' | 'performance' | 'ultra-performance'
export type ReflexMode = 'off' | 'on' | 'boost'
export type ReflexMarker =
  'simulation-start' | 'simulation-end' | 'render-submit-start' | 'render-submit-end' | 'present-start' | 'present-end'

export interface DlssSupport {
  superResolution: boolean
  /** Ray reconstruction (the DLSS 3.5 denoiser, transformer model in DLSS 4). */
  rayReconstruction: boolean
  frameGeneration: boolean
  /** Most frames that can be generated between two rendered ones, as the driver reports it: 0, 1, or more with DLSS 4 multi frame generation. */
  maxGeneratedFrames: number
  reflex: boolean
  /** Why a feature is unavailable, for logs and the settings screen. */
  reason: string
  /** Streamline and feature versions when loaded. */
  versions: Record<string, string>
}

/**
 * T is the texture type of the front end: WebGLTexture for the WebGL2
 * context (GEA_dlss), GPUTexture for WebGPU (the gea-dlss feature).
 */
export interface DlssFrame<T = WebGLTexture> {
  /** Scene colour at render resolution, linear HDR (RGBA16F) or LDR. */
  color: T
  /** Hardware depth at render resolution, as the scene wrote it. */
  depth: T
  /**
   * Motion at render resolution in RG16F: previous UV minus current UV, in
   * the UV space the texture is sampled with (WebGL: origin bottom left;
   * WebGPU: origin top left). Camera motion is included for every pixel.
   */
  motion: T
  /** Target at output resolution that receives the reconstructed frame. */
  output: T
  renderWidth: number
  renderHeight: number
  /**
   * Sub-pixel offset of this frame's projection, in render-resolution
   * pixels, in WebGL clip space: the projection was shifted by
   * (2*jitterX/renderWidth, 2*jitterY/renderHeight) in NDC.
   */
  jitterX: number
  jitterY: number
  /** Unjittered column-major WebGL matrices, as three.js stores them. */
  projection: Float32Array
  view: Float32Array
  previousProjection: Float32Array
  previousView: Float32Array
  near: number
  far: number
  /** Vertical field of view in radians. */
  fov: number
  /** Drop history after a cut, a teleport or a mode change. */
  reset?: boolean
  /** Multiplier already applied to the colour for exposure. Defaults to 1. */
  preExposure?: number
  /** Optional 1x1 exposure texture. Without it DLSS estimates exposure. */
  exposure?: T | null
  /**
   * Surface data for ray reconstruction, at render resolution. Required on
   * every frame while configure() has rayReconstruction on: DLSS then
   * denoises the ray-traced lighting in color and upscales it in one step,
   * so color must be the noisy, undenoised result.
   */
  surfaces?: DlssSurfaces<T>
}

export interface DlssSurfaces<T = WebGLTexture> {
  /** Diffuse reflectance (base colour with metals black), linear, rgb. */
  diffuseAlbedo: T
  /** Specular reflectance (F0, or the environment BRDF term), linear, rgb. */
  specularAlbedo: T
  /** World-space unit normal in rgb as signed values, linear roughness in a (RGBA16F). */
  normalRoughness: T
  /** World-space distance from the surface to the first specular hit (R16F or R32F). */
  specularHitDistance?: T | null
}

export interface Dlss<T = WebGLTexture> {
  readonly support: DlssSupport
  /** Render size DLSS wants for an output size and mode. Null when off or unavailable. */
  renderSize(outputWidth: number, outputHeight: number, mode: DlssMode): {width: number, height: number} | null
  /** Select the mode and output size. Call again on resize or a mode change. */
  configure(options: {mode: DlssMode, outputWidth: number, outputHeight: number, hdr?: boolean, rayReconstruction?: boolean}): void
  /** Reconstruct one frame into frame.output. Throws when super resolution is unavailable or off. */
  evaluate(frame: DlssFrame<T>): void
  /**
   * Frame generation on the window's swap chain. generatedFrames is clamped
   * to support.maxGeneratedFrames. Needs the same per-frame camera data as
   * evaluate, so call evaluate (or constants) every frame while enabled.
   */
  frameGeneration(options: {enabled: boolean, generatedFrames?: number}): void
  /** Camera data for a frame when frame generation runs without evaluate. */
  constants(frame: Omit<DlssFrame<T>, 'color' | 'output'>): void
  /**
   * Call after the scene is in the default framebuffer and before the HUD is
   * drawn over it, so generated frames interpolate the scene and not the UI.
   */
  markHudless(): void
  reflex(mode: ReflexMode): void
  marker(marker: ReflexMarker): void
  /** Latency and frame generation counters for an overlay. */
  statistics(): {presentedFrames: number, generatedFrames: number, mode: DlssMode, renderWidth: number, renderHeight: number}
}
