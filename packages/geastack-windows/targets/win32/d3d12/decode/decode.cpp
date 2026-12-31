// Format table and image-level decoding. ASTC uses ARM's reference decoder
// (astc-encoder, decompress-only build) and PVRTC uses Imagination's
// reference decompressor from the PowerVR SDK. Both are fetched at pinned
// revisions by decoder-build.mjs.
#include "decode.h"
#include <dxgiformat.h>
#include <algorithm>
#include <map>
#include <mutex>
#include <stdexcept>
#include <string>
#include <tuple>
#include <vector>
#include "astcenc.h"
#include "PVRTDecompress.h"

namespace gea_decode {
namespace {

constexpr uint32_t u8 = 0x1401, i16 = 0x1402, u16 = 0x1403, f16 = 0x140b;

Format etc(uint32_t internal, Codec codec, uint32_t bytes, DXGI_FORMAT dxgi, uint32_t channels, uint32_t type,
           bool opaque, bool srgb) {
    Format f;
    f.internal = internal;
    f.codec = codec;
    f.blockBytes = bytes;
    f.dxgi = dxgi;
    f.channels = channels;
    f.type = type;
    f.texelBytes = channels * (type == u8 ? 1 : 2);
    f.opaque = opaque;
    f.srgb = srgb;
    return f;
}

// ASTC block footprints in WebGL enum order.
const uint8_t astcBlocks[14][2] = {{4, 4},  {5, 4},  {5, 5},  {6, 5},   {6, 6},   {8, 5},   {8, 6},
                                   {8, 8},  {10, 5}, {10, 6}, {10, 8}, {10, 10}, {12, 10}, {12, 12}};

[[noreturn]] void fail(const std::string& message) { throw std::runtime_error(message); }

// One decompress-only context per profile and footprint, allocated on first
// use. Contexts are single-threaded, so decoding holds the table lock.
std::mutex astcLock;
std::map<std::tuple<int, uint32_t, uint32_t>, astcenc_context*> astcContexts;

void decodeAstc(const Format& f, const uint8_t* src, uint64_t size, uint32_t w, uint32_t h, uint8_t* dst) {
    // Linear formats use the HDR profile, which decodes LDR blocks exactly as
    // the LDR profile does (decode_fp16) and also accepts HDR endpoints.
    // sRGB formats decode to UNORM8, which the specification requires.
    const auto profile = f.srgb ? ASTCENC_PRF_LDR_SRGB : ASTCENC_PRF_HDR;
    std::lock_guard<std::mutex> lock(astcLock);
    auto& context = astcContexts[{int(profile), f.blockW, f.blockH}];
    if (!context) {
        astcenc_config config{};
        auto status = astcenc_config_init(profile, f.blockW, f.blockH, 1, ASTCENC_PRE_FASTEST,
                                          ASTCENC_FLG_DECOMPRESS_ONLY, &config);
        if (status == ASTCENC_SUCCESS) status = astcenc_context_alloc(&config, 1, &context, nullptr);
        if (status != ASTCENC_SUCCESS) {
            context = nullptr;
            fail(std::string("ASTC decoder: ") + astcenc_get_error_string(status));
        }
    }
    void* slices[] = {dst};
    astcenc_image image{w, h, 1, f.srgb ? ASTCENC_TYPE_U8 : ASTCENC_TYPE_F16, slices};
    const astcenc_swizzle swizzle{ASTCENC_SWZ_R, ASTCENC_SWZ_G, ASTCENC_SWZ_B, ASTCENC_SWZ_A};
    auto status = astcenc_decompress_image(context, src, size_t(size), &image, &swizzle, 0);
    astcenc_decompress_reset(context);
    if (status != ASTCENC_SUCCESS) fail(std::string("ASTC decoder: ") + astcenc_get_error_string(status));
}

void decodePvrtc(const Format& f, const uint8_t* src, uint32_t w, uint32_t h, uint8_t* dst) {
    // The reference decompressor reads 32-bit words in place.
    const auto bytes = imageBytes(f, w, h);
    std::vector<uint32_t> words(size_t((bytes + 3) / 4));
    std::copy(src, src + bytes, reinterpret_cast<uint8_t*>(words.data()));
    pvr::PVRTDecompressPVRTC(words.data(), f.blockW == 8 ? 1u : 0u, w, h, dst);
    if (f.opaque)
        for (uint64_t i = 3; i < uint64_t(w) * h * 4; i += 4) dst[i] = 255;
}

} // namespace

bool lookup(uint32_t internal, Format& f) {
    switch (internal) {
        case 0x9270: f = etc(internal, Codec::EacR, 8, DXGI_FORMAT_R16_UNORM, 1, u16, false, false); return true;
        case 0x9271: f = etc(internal, Codec::EacSignedR, 8, DXGI_FORMAT_R16_SNORM, 1, i16, false, false); return true;
        case 0x9272: f = etc(internal, Codec::EacRg, 16, DXGI_FORMAT_R16G16_UNORM, 2, u16, false, false); return true;
        case 0x9273:
            f = etc(internal, Codec::EacSignedRg, 16, DXGI_FORMAT_R16G16_SNORM, 2, i16, false, false);
            return true;
        case 0x8d64: // ETC1 is a subset of ETC2 RGB.
        case 0x9274: f = etc(internal, Codec::Etc2Rgb, 8, DXGI_FORMAT_R8G8B8A8_UNORM, 4, u8, true, false); return true;
        case 0x9275:
            f = etc(internal, Codec::Etc2Rgb, 8, DXGI_FORMAT_R8G8B8A8_UNORM_SRGB, 4, u8, true, true);
            return true;
        case 0x9276:
            f = etc(internal, Codec::Etc2Punch, 8, DXGI_FORMAT_R8G8B8A8_UNORM, 4, u8, false, false);
            return true;
        case 0x9277:
            f = etc(internal, Codec::Etc2Punch, 8, DXGI_FORMAT_R8G8B8A8_UNORM_SRGB, 4, u8, false, true);
            return true;
        case 0x9278:
            f = etc(internal, Codec::Etc2Rgba, 16, DXGI_FORMAT_R8G8B8A8_UNORM, 4, u8, false, false);
            return true;
        case 0x9279:
            f = etc(internal, Codec::Etc2Rgba, 16, DXGI_FORMAT_R8G8B8A8_UNORM_SRGB, 4, u8, false, true);
            return true;
        case 0x8c00: // RGB 4bpp
        case 0x8c01: // RGB 2bpp
        case 0x8c02: // RGBA 4bpp
        case 0x8c03: // RGBA 2bpp
        {
            const bool twoBit = internal & 1, rgb = internal < 0x8c02;
            f = etc(internal, Codec::Pvrtc, 8, DXGI_FORMAT_R8G8B8A8_UNORM, 4, u8, rgb, false);
            f.blockW = twoBit ? 8 : 4;
            f.wholeLevel = f.powerOfTwo = true;
            return true;
        }
    }
    const bool srgb = internal >= 0x93d0 && internal <= 0x93dd;
    if (srgb || (internal >= 0x93b0 && internal <= 0x93bd)) {
        const auto& block = astcBlocks[internal - (srgb ? 0x93d0 : 0x93b0)];
        f = srgb ? etc(internal, Codec::Astc, 16, DXGI_FORMAT_R8G8B8A8_UNORM_SRGB, 4, u8, false, true)
                 : etc(internal, Codec::Astc, 16, DXGI_FORMAT_R16G16B16A16_FLOAT, 4, f16, false, false);
        f.blockW = block[0];
        f.blockH = block[1];
        f.volume = true;
        return true;
    }
    return false;
}

uint64_t imageBytes(const Format& f, uint32_t w, uint32_t h) {
    if (f.codec == Codec::Pvrtc) {
        // WEBGL_compressed_texture_pvrtc: 4bpp pads to 8×8, 2bpp to 16×8.
        const uint64_t bits = f.blockW == 8 ? 2 : 4;
        return (uint64_t(std::max(w, f.blockW == 8 ? 16u : 8u)) * std::max(h, 8u) * bits + 7) / 8;
    }
    return uint64_t((w + f.blockW - 1) / f.blockW) * ((h + f.blockH - 1) / f.blockH) * f.blockBytes;
}

void decodeImage(const Format& f, const uint8_t* src, uint64_t size, uint32_t w, uint32_t h, uint8_t* dst) {
    if (!w || !h || size != imageBytes(f, w, h)) fail("Compressed image size mismatch");
    if (f.codec == Codec::Astc) return decodeAstc(f, src, size, w, h, dst);
    if (f.codec == Codec::Pvrtc) {
        if ((w & (w - 1)) || (h & (h - 1))) fail("PVRTC images must have power-of-two dimensions");
        return decodePvrtc(f, src, w, h, dst);
    }
    const uint32_t columns = (w + 3) / 4, rows = (h + 3) / 4;
    uint8_t rgba[64];
    uint16_t channels[32];
    for (uint32_t by = 0; by < rows; by++)
        for (uint32_t bx = 0; bx < columns; bx++, src += f.blockBytes) {
            const uint8_t* texels = rgba;
            switch (f.codec) {
                case Codec::Etc2Rgb: decodeEtc2Rgb(src, false, rgba); break;
                case Codec::Etc2Punch: decodeEtc2Rgb(src, true, rgba); break;
                case Codec::Etc2Rgba:
                    decodeEtc2Rgb(src + 8, false, rgba);
                    decodeEacAlpha(src, rgba);
                    break;
                case Codec::EacR:
                case Codec::EacSignedR: decodeEac11(src, f.codec == Codec::EacSignedR, channels, 1); break;
                case Codec::EacRg:
                case Codec::EacSignedRg: {
                    const bool isSigned = f.codec == Codec::EacSignedRg;
                    decodeEac11(src, isSigned, channels, 2);
                    decodeEac11(src + 8, isSigned, channels + 1, 2);
                    break;
                }
                default: fail("Unsupported compressed codec");
            }
            if (f.type != u8) texels = reinterpret_cast<const uint8_t*>(channels);
            // Copy the block, cropping texels beyond the image edge.
            const uint32_t cw = std::min(4u, w - bx * 4), ch = std::min(4u, h - by * 4);
            for (uint32_t y = 0; y < ch; y++)
                std::copy_n(texels + y * 4 * f.texelBytes, cw * f.texelBytes,
                            dst + (uint64_t(by * 4 + y) * w + bx * 4) * f.texelBytes);
        }
}

} // namespace gea_decode
