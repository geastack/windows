// The WebGPU types of the Direct3D 12 layer: the package's one WebGPU
// definition (src/gpu/renderers/webgpu/WebGPUTypes.ts, written from the
// specification's IDL, which three.js's WebGPU renderer is typed against too),
// plus the layer's own extensions, declared here as extensions of the spec types:
//
// - features 'gea-ray-query', 'gea-dlss' and 'gea-multi-draw-indirect';
// - gea-ray-query: GPUAccelerationStructure (a bind-group layout entry
//   `accelerationStructure`, a binding resource, `device.createAccelerationStructure`);
// - gea-dlss: `device.dlss`;
// - the `gea: {hlsl}` shader-module hint;
// - `GPUCommandEncoder.writeTimestamp` (Chromium's encoder-level timestamp extension);
// - GPUDevice is an EventTarget and GPUUncapturedErrorEvent an Event (the DOM bases the spec file leaves out);
// - image sources: copyExternalImageToTexture and importExternalTexture take the
//   specification's sources and read them structurally (webgpu-device.mts hostPixels):
//   ImageData, an ImageBitmap carrying RGBA8 `data`, a decoded HTMLImageElement, a 2D
//   HTMLCanvasElement or OffscreenCanvas; any other kind is a TypeError, as a browser
//   throws for a source it cannot copy.
//
// Every name the spec file exports is re-exported; the names declared here replace
// it with the extended type, so code typed against this module sees the layer's API.
// The feature names and the acceleration structure are the gea extensions three's
// WebGPU backend knows (src/gpu/renderers/webgpu/GeaWebGPUTypes.ts), so a device of
// this layer is a GPUDevice three's WebGPURenderer({device}) takes without a cast
// (gate/webgpu-device-conformance.ts checks it).
import type * as Spec from '../../../../../../core/packages/host/gpu/WebGPUTypes.ts'
import type * as Gea from '../../../../../../core/packages/host/gpu/GeaWebGPUTypes.ts'
import type {Dlss} from './dlss-types.mts'

export type * from '../../../../../../core/packages/host/gpu/WebGPUTypes.ts'

// GPUDevice and GPUUncapturedErrorEvent extend the DOM's (or Node's) EventTarget and Event.
// A program without either (tsconfig.json: lib ES2022, no DOM) type-checks this module
// against these empty declarations; where the real ones exist the declarations merge.
declare global {
  interface Event {}
  interface EventTarget {}
}

export type GPUFeatureName = Gea.GeaRequiredFeatureName

export interface GPUDeviceDescriptor extends Omit<Spec.GPUDeviceDescriptor, 'requiredFeatures'> {
  requiredFeatures?: Iterable<GPUFeatureName>
}
export interface GPU extends Spec.GPU {
  requestAdapter(options?: Spec.GPURequestAdapterOptions): Promise<GPUAdapter | null>
}
export interface GPUAdapter extends Spec.GPUAdapter {
  requestDevice(descriptor?: GPUDeviceDescriptor): Promise<GPUDevice>
}

export interface GPUAccelerationStructureBindingLayout extends Gea.GeaGPUAccelerationStructureBindingLayout {}
export interface GPUBindGroupLayoutEntry extends Spec.GPUBindGroupLayoutEntry {
  /** gea-ray-query: a top-level acceleration structure (HLSL RaytracingAccelerationStructure). */
  accelerationStructure?: GPUAccelerationStructureBindingLayout
}
export interface GPUBindGroupLayoutDescriptor extends Spec.GPUBindGroupLayoutDescriptor { entries: Iterable<GPUBindGroupLayoutEntry> }
export type GPUBindingResource = Spec.GPUBindingResource | GPUAccelerationStructure
export interface GPUBindGroupEntry extends Omit<Spec.GPUBindGroupEntry, 'resource'> { resource: GPUBindingResource }
export interface GPUBindGroupDescriptor extends Omit<Spec.GPUBindGroupDescriptor, 'entries'> { entries: Iterable<GPUBindGroupEntry> }

export interface GPUShaderModuleDescriptor extends Spec.GPUShaderModuleDescriptor {
  /** Private: HLSL used instead of translating `code` (registers: @group(g) @binding(b) -> register(xb, space g)). */
  gea?: { hlsl: string }
}

/**
 * Host image: an ImageData-like object with 8-bit pixels. The optional fields let a host hand over its own
 * raster without converting it: `rowBytes` (default width * 4), `format` (default 'rgba8unorm'; 'bgra8unorm' is
 * Skia's N32 on Windows) and `premultiplied` (default false). The copy swaps and (un)premultiplies natively.
 * `immutable: true` promises that `data` is never written, detached or transferred again (a decoded image's
 * pixels): the layer then reads it on worker threads after copyExternalImageToTexture returns, holding a reference
 * until the copy has executed, instead of copying it before the call returns. A source whose close() frees the
 * memory offers `retain()`; the layer retains it for as long as it holds the reference.
 */
export interface GPUHostImage {
  readonly width: number
  readonly height: number
  readonly data: Uint8Array | Uint8ClampedArray
  readonly rowBytes?: number
  readonly format?: 'rgba8unorm' | 'bgra8unorm'
  readonly premultiplied?: boolean
  readonly immutable?: boolean
  /** Keeps `data` valid (past the source's close()) until the returned function is called; the layer calls it first. */
  retain?(): () => void
}
/** The source info of a copy the layer performs: a GPUHostImage source. */
export interface GPUHostImageSourceInfo extends Spec.GPUCopyExternalImageSourceInfo { source: GPUHostImage }

export interface GPUCommandEncoder extends Spec.GPUCommandEncoder {
  /** timestamp-query: writes the queue clock in nanoseconds (Chromium's encoder-level extension). */
  writeTimestamp(querySet: Spec.GPUQuerySet, queryIndex: number): void
}
/** The specification's queue; copyExternalImageToTexture reads the sources listed at the top of this file. */
export interface GPUQueue extends Spec.GPUQueue {}

/** The spec's `GPUUncapturedErrorEvent : Event`. */
export interface GPUUncapturedErrorEvent extends Spec.GPUUncapturedErrorEvent, Event {}

export interface GPUDevice extends Spec.GPUDevice, EventTarget {
  readonly queue: GPUQueue
  createBindGroupLayout(descriptor: GPUBindGroupLayoutDescriptor): Spec.GPUBindGroupLayout
  createBindGroup(descriptor: GPUBindGroupDescriptor): Spec.GPUBindGroup
  createShaderModule(descriptor: GPUShaderModuleDescriptor): Spec.GPUShaderModule
  createCommandEncoder(descriptor?: Spec.GPUCommandEncoderDescriptor): GPUCommandEncoder
  /**
   * gea-dlss: NVIDIA DLSS (super resolution, ray reconstruction, frame
   * generation, Reflex) on GPUTextures. Null unless the device was
   * requested with the gea-dlss feature.
   */
  readonly dlss: Dlss<Spec.GPUTexture> | null
  /** gea-ray-query only: build an acceleration structure from GPUBuffers. */
  createAccelerationStructure(descriptor: GPUAccelerationStructureDescriptor): GPUAccelerationStructure
}
export interface GPUCanvasConfiguration extends Omit<Spec.GPUCanvasConfiguration, 'device'> { device: GPUDevice }
export interface GPUCanvasContext extends Omit<Spec.GPUCanvasContext, 'configure' | 'getConfiguration'> {
  configure(configuration: GPUCanvasConfiguration): void
  getConfiguration(): GPUCanvasConfiguration | null
}

/**
 * gea-ray-query: a top-level acceleration structure with one identity
 * instance of a bottom level built from triangle geometry in GPUBuffers.
 * Bind it as `accelerationStructure` and trace it with WGSL ray queries
 * (`enable wgpu_ray_query;`, `acceleration_structure`, `ray_query`).
 */
export interface GPUAccelerationStructure extends Gea.GeaGPUAccelerationStructure {
  readonly triangleCount: number
  /** Rebuild from the same buffers, for geometry that changed. */
  rebuild(): void
  destroy(): void
}
export interface GPUAccelerationGeometry {
  /** float32x3 positions. */
  vertexBuffer: Spec.GPUBuffer
  vertexOffset?: Spec.GPUSize64
  /** Bytes between positions; default 12. */
  vertexStride?: Spec.GPUSize32
  vertexCount: Spec.GPUSize32
  indexBuffer?: Spec.GPUBuffer
  indexFormat?: Spec.GPUIndexFormat
  indexOffset?: Spec.GPUSize64
  indexCount?: Spec.GPUSize32
  /** Default true: no any-hit processing. */
  opaque?: boolean
}
export interface GPUAccelerationStructureDescriptor extends Spec.GPUObjectDescriptorBase {
  geometries: Iterable<GPUAccelerationGeometry>
}
