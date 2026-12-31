/// <reference lib="dom" />

// Compressed texture extensions that the native backend decodes on the CPU
// at upload time (decode/decode.cpp). Sampling, sub-image updates, mip levels,
// arrays and cube maps behave as for natively sampled block formats.

// Linear ASTC decodes to RGBA16F with ARM's reference decoder in the HDR
// profile, so both LDR and HDR blocks decode as the specification requires.
// getSupportedProfiles lives on the prototype, so it is not enumerable and
// COMPRESSED_TEXTURE_FORMATS stays numeric.
class AstcExtension implements WEBGL_compressed_texture_astc {
  readonly COMPRESSED_RGBA_ASTC_4x4_KHR = 0x93b0
  readonly COMPRESSED_SRGB8_ALPHA8_ASTC_4x4_KHR = 0x93d0
  readonly COMPRESSED_RGBA_ASTC_5x4_KHR = 0x93b1
  readonly COMPRESSED_SRGB8_ALPHA8_ASTC_5x4_KHR = 0x93d1
  readonly COMPRESSED_RGBA_ASTC_5x5_KHR = 0x93b2
  readonly COMPRESSED_SRGB8_ALPHA8_ASTC_5x5_KHR = 0x93d2
  readonly COMPRESSED_RGBA_ASTC_6x5_KHR = 0x93b3
  readonly COMPRESSED_SRGB8_ALPHA8_ASTC_6x5_KHR = 0x93d3
  readonly COMPRESSED_RGBA_ASTC_6x6_KHR = 0x93b4
  readonly COMPRESSED_SRGB8_ALPHA8_ASTC_6x6_KHR = 0x93d4
  readonly COMPRESSED_RGBA_ASTC_8x5_KHR = 0x93b5
  readonly COMPRESSED_SRGB8_ALPHA8_ASTC_8x5_KHR = 0x93d5
  readonly COMPRESSED_RGBA_ASTC_8x6_KHR = 0x93b6
  readonly COMPRESSED_SRGB8_ALPHA8_ASTC_8x6_KHR = 0x93d6
  readonly COMPRESSED_RGBA_ASTC_8x8_KHR = 0x93b7
  readonly COMPRESSED_SRGB8_ALPHA8_ASTC_8x8_KHR = 0x93d7
  readonly COMPRESSED_RGBA_ASTC_10x5_KHR = 0x93b8
  readonly COMPRESSED_SRGB8_ALPHA8_ASTC_10x5_KHR = 0x93d8
  readonly COMPRESSED_RGBA_ASTC_10x6_KHR = 0x93b9
  readonly COMPRESSED_SRGB8_ALPHA8_ASTC_10x6_KHR = 0x93d9
  readonly COMPRESSED_RGBA_ASTC_10x8_KHR = 0x93ba
  readonly COMPRESSED_SRGB8_ALPHA8_ASTC_10x8_KHR = 0x93da
  readonly COMPRESSED_RGBA_ASTC_10x10_KHR = 0x93bb
  readonly COMPRESSED_SRGB8_ALPHA8_ASTC_10x10_KHR = 0x93db
  readonly COMPRESSED_RGBA_ASTC_12x10_KHR = 0x93bc
  readonly COMPRESSED_SRGB8_ALPHA8_ASTC_12x10_KHR = 0x93dc
  readonly COMPRESSED_RGBA_ASTC_12x12_KHR = 0x93bd
  readonly COMPRESSED_SRGB8_ALPHA8_ASTC_12x12_KHR = 0x93dd
  getSupportedProfiles(): string[] { return ['ldr', 'hdr'] }
}

export const decodedExtensions = {
  WEBGL_compressed_texture_etc: {
    COMPRESSED_R11_EAC: 0x9270, COMPRESSED_SIGNED_R11_EAC: 0x9271,
    COMPRESSED_RG11_EAC: 0x9272, COMPRESSED_SIGNED_RG11_EAC: 0x9273,
    COMPRESSED_RGB8_ETC2: 0x9274, COMPRESSED_SRGB8_ETC2: 0x9275,
    COMPRESSED_RGB8_PUNCHTHROUGH_ALPHA1_ETC2: 0x9276, COMPRESSED_SRGB8_PUNCHTHROUGH_ALPHA1_ETC2: 0x9277,
    COMPRESSED_RGBA8_ETC2_EAC: 0x9278, COMPRESSED_SRGB8_ALPHA8_ETC2_EAC: 0x9279
  },
  WEBGL_compressed_texture_etc1: {COMPRESSED_RGB_ETC1_WEBGL: 0x8d64},
  WEBGL_compressed_texture_astc: new AstcExtension(),
  WEBGL_compressed_texture_pvrtc: {
    COMPRESSED_RGB_PVRTC_4BPPV1_IMG: 0x8c00, COMPRESSED_RGB_PVRTC_2BPPV1_IMG: 0x8c01,
    COMPRESSED_RGBA_PVRTC_4BPPV1_IMG: 0x8c02, COMPRESSED_RGBA_PVRTC_2BPPV1_IMG: 0x8c03
  }
} as const
