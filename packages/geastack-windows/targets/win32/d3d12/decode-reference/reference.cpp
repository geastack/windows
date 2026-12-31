// Test-only oracle library for compressed-test.mjs. It links independent
// reference decoders (detex for ETC1/ETC2/EAC, the PowerVR SDK for PVRTC
// and ETC1) next to the backend's own ETC decoder so blocks can be compared
// bit-exactly on the CPU. It is never part of the shipped backend.
#include <cstdint>
#include <cstring>
#include "../decode/decode.h"
#include "PVRTDecompress.h"
#include "detex.h"

#define EXPORT extern "C" __declspec(dllexport)

// Kinds: 0 ETC1, 1 ETC2 RGB, 2 ETC2 punch-through, 3 ETC2 RGBA EAC,
// 4 EAC R11, 5 EAC signed R11, 6 EAC RG11, 7 EAC signed RG11.
// Each block writes 64 bytes: 4×4 RGBA8, 16 uint16 or 16×2 uint16.
static uint32_t blockBytes(int kind) { return kind == 3 || kind >= 6 ? 16 : 8; }

EXPORT int refEtcBlocks(int kind, const uint8_t* src, int count, uint8_t* out, uint8_t* ok) {
    int good = 0;
    for (int i = 0; i < count; i++, src += blockBytes(kind), out += 64) {
        std::memset(out, 0, 64);
        const uint32_t mask = DETEX_MODE_MASK_ALL;
        bool r = false;
        switch (kind) {
            case 0: r = detexDecompressBlockETC1(src, mask, 0, out); break;
            case 1: r = detexDecompressBlockETC2(src, mask, 0, out); break;
            case 2: r = detexDecompressBlockETC2_PUNCHTHROUGH(src, mask, 0, out); break;
            case 3: r = detexDecompressBlockETC2_EAC(src, mask, 0, out); break;
            case 4: r = detexDecompressBlockEAC_R11(src, mask, 0, out); break;
            case 5: r = detexDecompressBlockEAC_SIGNED_R11(src, mask, 0, out); break;
            case 6: r = detexDecompressBlockEAC_RG11(src, mask, 0, out); break;
            case 7: r = detexDecompressBlockEAC_SIGNED_RG11(src, mask, 0, out); break;
        }
        ok[i] = r ? 1 : 0;
        good += r;
    }
    return good;
}

EXPORT int ownEtcBlocks(int kind, const uint8_t* src, int count, uint8_t* out) {
    for (int i = 0; i < count; i++, src += blockBytes(kind), out += 64) {
        std::memset(out, 0, 64);
        auto* channels = reinterpret_cast<uint16_t*>(out);
        switch (kind) {
            case 0:
            case 1: gea_decode::decodeEtc2Rgb(src, false, out); break;
            case 2: gea_decode::decodeEtc2Rgb(src, true, out); break;
            case 3:
                gea_decode::decodeEtc2Rgb(src + 8, false, out);
                gea_decode::decodeEacAlpha(src, out);
                break;
            case 4:
            case 5: gea_decode::decodeEac11(src, kind == 5, channels, 1); break;
            case 6:
            case 7:
                gea_decode::decodeEac11(src, kind == 7, channels, 2);
                gea_decode::decodeEac11(src + 8, kind == 7, channels + 1, 2);
                break;
        }
    }
    return count;
}

EXPORT uint32_t refPvrtc(const void* src, uint32_t twoBit, uint32_t w, uint32_t h, uint8_t* out) {
    return pvr::PVRTDecompressPVRTC(src, twoBit, w, h, out);
}

EXPORT uint32_t refEtc1Image(const void* src, uint32_t w, uint32_t h, uint8_t* out) {
    return pvr::PVRTDecompressETC(src, w, h, out, 0);
}
