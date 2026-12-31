// CPU decoding for compressed texture formats that Direct3D 12 desktop GPUs
// cannot sample (ETC1, ETC2/EAC, ASTC and PVRTC). Images are expanded at
// upload time into an uncompressed DXGI format, as ANGLE does on Direct3D.
#pragma once
#include <cstddef>
#include <cstdint>

namespace gea_decode {

enum class Codec : uint8_t { Etc2Rgb, Etc2Punch, Etc2Rgba, EacR, EacSignedR, EacRg, EacSignedRg, Astc, Pvrtc };

struct Format {
    uint32_t internal = 0;          // WebGL internal format enum
    Codec codec = Codec::Etc2Rgb;
    uint32_t blockW = 4, blockH = 4, blockBytes = 8;
    uint32_t dxgi = 0;              // DXGI_FORMAT of decoded texels
    uint32_t channels = 4, type = 0; // WebGL transfer components and type of decoded texels
    uint32_t texelBytes = 4;
    bool opaque = false;            // Sample alpha as 1 (RGB formats)
    bool srgb = false;
    bool volume = false;            // TEXTURE_3D allowed (ASTC sliced 3D)
    bool wholeLevel = false;        // Updates must replace the whole level (PVRTC)
    bool powerOfTwo = false;        // Level dimensions must be powers of two (PVRTC)
};

// Returns false for formats this module does not decode.
bool lookup(uint32_t internal, Format& format);

// Compressed byte size of one w×h image (one array layer, cube face or 3D slice).
uint64_t imageBytes(const Format& format, uint32_t w, uint32_t h);

// Decodes one w×h image into tightly packed texels of format.texelBytes each.
// The source must hold exactly imageBytes(format, w, h). Throws std::runtime_error.
void decodeImage(const Format& format, const uint8_t* src, uint64_t size, uint32_t w, uint32_t h, uint8_t* dst);

// Single-block entry points shared with the test reference comparison. ETC
// outputs are 4×4 row-major texels: RGBA8, or one/two uint16 (EAC).
void decodeEtc2Rgb(const uint8_t* block, bool punchthrough, uint8_t rgba[64]);
void decodeEacAlpha(const uint8_t* block, uint8_t rgba[64]);
void decodeEac11(const uint8_t* block, bool isSigned, uint16_t* out, uint32_t stride);

} // namespace gea_decode
