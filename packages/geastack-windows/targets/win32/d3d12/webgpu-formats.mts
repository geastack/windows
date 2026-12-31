import type {GPUTextureFormat, GPUTextureSampleType, GPUVertexFormat} from './webgpu-types.mts'

/** DXGI mapping of one WebGPU texture format. Zero means "not available". */
export interface FormatInfo {
  /** Typed format for SRV/RTV/UAV of the default view. */
  readonly dxgi: number
  /** Resource format when views reinterpret it (sRGB pairs, depth). */
  readonly typeless: number
  readonly srv: number
  readonly stencilSrv: number
  readonly dsv: number
  /** Bytes per texel block and block edge in texels. */
  readonly bytes: number
  readonly block: number
  readonly depth: boolean
  readonly stencil: boolean
  readonly renderable: boolean
  readonly storage: boolean
  readonly sampleType: GPUTextureSampleType
  /** Format with sRGB toggled, if this family has both. */
  readonly srgbPair?: GPUTextureFormat
}
function color(dxgi: number, typeless: number, bytes: number, sampleType: GPUTextureSampleType,
               renderable = true, storage = false, srgbPair?: GPUTextureFormat): FormatInfo {
  return {dxgi, typeless, srv: dxgi, stencilSrv: 0, dsv: 0, bytes, block: 1, depth: false, stencil: false,
    renderable, storage, sampleType, srgbPair}
}
function compressed(dxgi: number, typeless: number, bytes: number, srgbPair?: GPUTextureFormat, sampleType: GPUTextureSampleType = 'float'): FormatInfo {
  return {dxgi, typeless, srv: dxgi, stencilSrv: 0, dsv: 0, bytes, block: 4, depth: false, stencil: false,
    renderable: false, storage: false, sampleType, srgbPair}
}
function depth(dsv: number, typeless: number, srv: number, stencilSrv: number, bytes: number, hasDepth: boolean, hasStencil: boolean): FormatInfo {
  return {dxgi: dsv, typeless, srv, stencilSrv, dsv, bytes, block: 1, depth: hasDepth, stencil: hasStencil,
    renderable: true, storage: false, sampleType: hasDepth ? 'depth' : 'uint'}
}
// DXGI_FORMAT values from dxgiformat.h.
// ETC2/EAC and ASTC have no DXGI format: the layer does not offer texture-compression-etc2/astc.
export const formats: Readonly<Partial<Record<GPUTextureFormat, FormatInfo>>> = {
  'r8unorm': color(61, 60, 1, 'float'), 'r8snorm': color(63, 60, 1, 'float', false), 'r8uint': color(62, 60, 1, 'uint'), 'r8sint': color(64, 60, 1, 'sint'),
  'r16uint': color(57, 53, 2, 'uint'), 'r16sint': color(59, 53, 2, 'sint'), 'r16float': color(54, 53, 2, 'float'),
  'r16unorm': color(56, 53, 2, 'float'), 'r16snorm': color(58, 53, 2, 'float', false),
  'rg8unorm': color(49, 48, 2, 'float'), 'rg8snorm': color(51, 48, 2, 'float', false), 'rg8uint': color(50, 48, 2, 'uint'), 'rg8sint': color(52, 48, 2, 'sint'),
  'r32uint': color(42, 39, 4, 'uint', true, true), 'r32sint': color(43, 39, 4, 'sint', true, true), 'r32float': color(41, 39, 4, 'unfilterable-float', true, true),
  'rg16uint': color(36, 33, 4, 'uint'), 'rg16sint': color(38, 33, 4, 'sint'), 'rg16float': color(34, 33, 4, 'float'),
  'rg16unorm': color(35, 33, 4, 'float'), 'rg16snorm': color(37, 33, 4, 'float', false),
  'rgba8unorm': color(28, 27, 4, 'float', true, true, 'rgba8unorm-srgb'), 'rgba8unorm-srgb': color(29, 27, 4, 'float', true, false, 'rgba8unorm'),
  'rgba8snorm': color(31, 27, 4, 'float', false, true), 'rgba8uint': color(30, 27, 4, 'uint', true, true), 'rgba8sint': color(32, 27, 4, 'sint', true, true),
  'bgra8unorm': color(87, 90, 4, 'float', true, false, 'bgra8unorm-srgb'), 'bgra8unorm-srgb': color(91, 90, 4, 'float', true, false, 'bgra8unorm'),
  'rgb9e5ufloat': color(67, 67, 4, 'float', false), 'rgb10a2uint': color(25, 23, 4, 'uint'), 'rgb10a2unorm': color(24, 23, 4, 'float'),
  'rg11b10ufloat': color(26, 26, 4, 'float'),
  'rg32uint': color(17, 15, 8, 'uint', true, true), 'rg32sint': color(18, 15, 8, 'sint', true, true), 'rg32float': color(16, 15, 8, 'unfilterable-float', true, true),
  'rgba16uint': color(12, 9, 8, 'uint', true, true), 'rgba16sint': color(14, 9, 8, 'sint', true, true), 'rgba16float': color(10, 9, 8, 'float', true, true),
  'rgba16unorm': color(11, 9, 8, 'float'), 'rgba16snorm': color(13, 9, 8, 'float', false),
  'rgba32uint': color(3, 1, 16, 'uint', true, true), 'rgba32sint': color(4, 1, 16, 'sint', true, true), 'rgba32float': color(2, 1, 16, 'unfilterable-float', true, true),
  'stencil8': depth(45, 44, 0, 47, 1, false, true),
  'depth16unorm': depth(55, 53, 56, 0, 2, true, false),
  'depth24plus': depth(40, 39, 41, 0, 4, true, false),
  'depth24plus-stencil8': depth(45, 44, 46, 47, 4, true, true),
  'depth32float': depth(40, 39, 41, 0, 4, true, false),
  'depth32float-stencil8': depth(20, 19, 21, 22, 5, true, true),
  'bc1-rgba-unorm': compressed(71, 70, 8, 'bc1-rgba-unorm-srgb'), 'bc1-rgba-unorm-srgb': compressed(72, 70, 8, 'bc1-rgba-unorm'),
  'bc2-rgba-unorm': compressed(74, 73, 16, 'bc2-rgba-unorm-srgb'), 'bc2-rgba-unorm-srgb': compressed(75, 73, 16, 'bc2-rgba-unorm'),
  'bc3-rgba-unorm': compressed(77, 76, 16, 'bc3-rgba-unorm-srgb'), 'bc3-rgba-unorm-srgb': compressed(78, 76, 16, 'bc3-rgba-unorm'),
  'bc4-r-unorm': compressed(80, 79, 8), 'bc4-r-snorm': compressed(81, 79, 8),
  'bc5-rg-unorm': compressed(83, 82, 16), 'bc5-rg-snorm': compressed(84, 82, 16),
  'bc6h-rgb-ufloat': compressed(95, 94, 16), 'bc6h-rgb-float': compressed(96, 94, 16),
  'bc7-rgba-unorm': compressed(98, 97, 16, 'bc7-rgba-unorm-srgb'), 'bc7-rgba-unorm-srgb': compressed(99, 97, 16, 'bc7-rgba-unorm')
}
/** Colour targets 'texture-formats-tier1' adds (blendable, multisampled). */
export const tier1Renderable: ReadonlySet<GPUTextureFormat> = new Set<GPUTextureFormat>(['r8snorm', 'rg8snorm', 'rgba8snorm',
  'r16snorm', 'rg16snorm', 'rgba16snorm'])
/** Storage formats 'texture-formats-tier1' adds (write-only and read-only). */
export const tier1Storage: ReadonlySet<GPUTextureFormat> = new Set<GPUTextureFormat>(['r8unorm', 'r8snorm', 'r8uint', 'r8sint',
  'rg8unorm', 'rg8snorm', 'rg8uint', 'rg8sint', 'r16uint', 'r16sint', 'r16float', 'r16unorm', 'r16snorm', 'rg16uint', 'rg16sint',
  'rg16float', 'rg16unorm', 'rg16snorm', 'rgba16unorm', 'rgba16snorm', 'rgb10a2uint', 'rgb10a2unorm', 'rg11b10ufloat'])
/** Whether a format is a colour or depth target on a device with these features. */
export function renderable(format: GPUTextureFormat, features: ReadonlySet<string>): boolean {
  return formats[format]?.renderable === true || (features.has('texture-formats-tier1') && tier1Renderable.has(format))
}
/** Whether a format may be a storage texture on a device with these features. */
export function storable(format: GPUTextureFormat, features: ReadonlySet<string>): boolean {
  return formats[format]?.storage === true || (features.has('texture-formats-tier1') && tier1Storage.has(format)) ||
    (format === 'bgra8unorm' && features.has('bgra8unorm-storage'))
}
export function formatInfo(format: string): FormatInfo | undefined {
  return Object.hasOwn(formats, format) ? formats[format as GPUTextureFormat] : undefined
}

// Vertex formats: DXGI format and byte size.
export const vertexFormats: Readonly<Record<GPUVertexFormat, readonly [number, number]>> = {
  'uint8': [62, 1], 'uint8x2': [50, 2], 'uint8x4': [30, 4], 'sint8': [64, 1], 'sint8x2': [52, 2], 'sint8x4': [32, 4],
  'unorm8': [61, 1], 'unorm8x2': [49, 2], 'unorm8x4': [28, 4], 'snorm8': [63, 1], 'snorm8x2': [51, 2], 'snorm8x4': [31, 4],
  'uint16': [57, 2], 'uint16x2': [36, 4], 'uint16x4': [12, 8], 'sint16': [59, 2], 'sint16x2': [38, 4], 'sint16x4': [14, 8],
  'unorm16': [56, 2], 'unorm16x2': [35, 4], 'unorm16x4': [11, 8], 'snorm16': [58, 2], 'snorm16x2': [37, 4], 'snorm16x4': [13, 8],
  'float16': [54, 2], 'float16x2': [34, 4], 'float16x4': [10, 8],
  'float32': [41, 4], 'float32x2': [16, 8], 'float32x3': [6, 12], 'float32x4': [2, 16],
  'uint32': [42, 4], 'uint32x2': [17, 8], 'uint32x3': [7, 12], 'uint32x4': [3, 16],
  'sint32': [43, 4], 'sint32x2': [18, 8], 'sint32x3': [8, 12], 'sint32x4': [4, 16],
  'unorm10-10-10-2': [24, 4], 'unorm8x4-bgra': [87, 4]
}
