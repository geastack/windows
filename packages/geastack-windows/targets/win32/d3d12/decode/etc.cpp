// ETC1, ETC2 and EAC block decoding, written against the Khronos Data Format
// Specification 1.3 (sections "ETC1" and "ETC2/EAC"). compressed-test.mjs
// checks every texel bit-exactly against independent reference decoders.
#include "decode.h"
#include <algorithm>

namespace gea_decode {
namespace {

const int etcModifiers[8][4] = {{2, 8, -2, -8},     {5, 17, -5, -17},   {9, 29, -9, -29},
                                {13, 42, -13, -42}, {18, 60, -18, -60}, {24, 80, -24, -80},
                                {33, 106, -33, -106}, {47, 183, -47, -183}};
const int etcDistances[8] = {3, 6, 11, 16, 23, 32, 41, 64};
const int eacModifiers[16][8] = {
    {-3, -6, -9, -15, 2, 5, 8, 14}, {-3, -7, -10, -13, 2, 6, 9, 12}, {-2, -5, -8, -13, 1, 4, 7, 12},
    {-2, -4, -6, -13, 1, 3, 5, 12}, {-3, -6, -8, -12, 2, 5, 7, 11}, {-3, -7, -9, -11, 2, 6, 8, 10},
    {-4, -7, -8, -11, 3, 6, 7, 10}, {-3, -5, -8, -11, 2, 4, 7, 10}, {-2, -6, -8, -10, 1, 5, 7, 9},
    {-2, -5, -8, -10, 1, 4, 7, 9},  {-2, -4, -8, -10, 1, 3, 7, 9},  {-2, -5, -7, -10, 1, 4, 6, 9},
    {-3, -4, -7, -10, 2, 3, 6, 9},  {-1, -2, -3, -10, 0, 1, 2, 9},  {-4, -6, -8, -9, 3, 5, 7, 8},
    {-3, -5, -7, -9, 2, 4, 6, 8}};

uint64_t bigEndian(const uint8_t* p) {
    uint64_t v = 0;
    for (int i = 0; i < 8; i++) v = v << 8 | p[i];
    return v;
}
uint8_t clamp255(int v) { return uint8_t(std::clamp(v, 0, 255)); }
int signed3(uint32_t v) { return v & 4 ? int(v) - 8 : int(v); }
int extend4(uint32_t v) { return int(v << 4 | v); }
int extend5(uint32_t v) { return int(v << 3 | v >> 2); }
int extend6(uint32_t v) { return int(v << 2 | v >> 4); }
int extend7(uint32_t v) { return int(v << 1 | v >> 6); }

struct Rgb {
    int r, g, b;
};
void store(uint8_t* texel, int r, int g, int b, int a = 255) {
    texel[0] = clamp255(r);
    texel[1] = clamp255(g);
    texel[2] = clamp255(b);
    texel[3] = uint8_t(a);
}

} // namespace

// Texels are addressed column-major in the index bits: pixel (x, y) uses
// bit x*4+y of the LSB (bits 15..0) and MSB (bits 31..16) planes.
void decodeEtc2Rgb(const uint8_t* block, bool punchthrough, uint8_t rgba[64]) {
    const uint64_t bits = bigEndian(block);
    const uint32_t hi = uint32_t(bits >> 32), lo = uint32_t(bits);
    const bool diff = (hi >> 1) & 1, flip = hi & 1;
    // In the punch-through format, the differential bit is the opaque flag
    // and individual mode does not exist.
    const bool opaque = !punchthrough || diff;
    const auto index = [lo](int x, int y) {
        const int i = x * 4 + y;
        return int((lo >> (16 + i) & 1) << 1 | (lo >> i & 1));
    };
    const auto transparent = [&](int idx) { return !opaque && idx == 2; };
    auto subblocks = [&](Rgb c1, Rgb c2) {
        const uint32_t table1 = hi >> 5 & 7, table2 = hi >> 2 & 7;
        for (int y = 0; y < 4; y++)
            for (int x = 0; x < 4; x++) {
                const bool second = flip ? y >= 2 : x >= 2;
                const Rgb c = second ? c2 : c1;
                const int idx = index(x, y);
                uint8_t* texel = rgba + (y * 4 + x) * 4;
                if (transparent(idx)) {
                    store(texel, 0, 0, 0, 0);
                    continue;
                }
                // Non-opaque punch-through blocks drop the small modifier.
                const int m = !opaque && (idx & 1) == 0 ? 0 : etcModifiers[second ? table2 : table1][idx];
                store(texel, c.r + m, c.g + m, c.b + m);
            }
    };
    if (!punchthrough && !diff) {
        subblocks({extend4(hi >> 28 & 15), extend4(hi >> 20 & 15), extend4(hi >> 12 & 15)},
                  {extend4(hi >> 24 & 15), extend4(hi >> 16 & 15), extend4(hi >> 8 & 15)});
        return;
    }
    const int r = hi >> 27 & 31, g = hi >> 19 & 31, b = hi >> 11 & 31;
    const int r2 = r + signed3(hi >> 24 & 7), g2 = g + signed3(hi >> 16 & 7), b2 = b + signed3(hi >> 8 & 7);
    const uint32_t s0 = hi >> 24 & 255, s1 = hi >> 16 & 255, s2 = hi >> 8 & 255, s3 = hi & 255;
    if (r2 < 0 || r2 > 31) {
        // T mode
        const Rgb c1{extend4((s0 & 0x18) >> 1 | (s0 & 3)), extend4(s1 >> 4), extend4(s1 & 15)};
        const Rgb c2{extend4(s2 >> 4), extend4(s2 & 15), extend4(s3 >> 4)};
        const int d = etcDistances[(s3 >> 1 & 6) | (s3 & 1)];
        const Rgb paint[4] = {c1, {c2.r + d, c2.g + d, c2.b + d}, c2, {c2.r - d, c2.g - d, c2.b - d}};
        for (int y = 0; y < 4; y++)
            for (int x = 0; x < 4; x++) {
                const int idx = index(x, y);
                const Rgb& c = paint[idx];
                transparent(idx) ? store(rgba + (y * 4 + x) * 4, 0, 0, 0, 0)
                                 : store(rgba + (y * 4 + x) * 4, c.r, c.g, c.b);
            }
        return;
    }
    if (g2 < 0 || g2 > 31) {
        // H mode. The third distance bit is the ordering of the base colors.
        const uint32_t r1 = s0 >> 3 & 15, g1 = (s0 & 7) << 1 | (s1 >> 4 & 1),
                       b1 = (s1 & 8) | (s1 & 3) << 1 | s2 >> 7;
        const uint32_t rr = s2 >> 3 & 15, gg = (s2 & 7) << 1 | s3 >> 7, bb = s3 >> 3 & 15;
        int distance = int((s3 & 4) | (s3 & 1) << 1);
        if ((r1 << 8 | g1 << 4 | b1) >= (rr << 8 | gg << 4 | bb)) distance |= 1;
        const int d = etcDistances[distance];
        const Rgb c1{extend4(r1), extend4(g1), extend4(b1)}, c2{extend4(rr), extend4(gg), extend4(bb)};
        const Rgb paint[4] = {{c1.r + d, c1.g + d, c1.b + d},
                              {c1.r - d, c1.g - d, c1.b - d},
                              {c2.r + d, c2.g + d, c2.b + d},
                              {c2.r - d, c2.g - d, c2.b - d}};
        for (int y = 0; y < 4; y++)
            for (int x = 0; x < 4; x++) {
                const int idx = index(x, y);
                const Rgb& c = paint[idx];
                transparent(idx) ? store(rgba + (y * 4 + x) * 4, 0, 0, 0, 0)
                                 : store(rgba + (y * 4 + x) * 4, c.r, c.g, c.b);
            }
        return;
    }
    if (b2 < 0 || b2 > 31) {
        // Planar mode is always opaque.
        const uint32_t s4 = lo >> 24, s5 = lo >> 16 & 255, s6 = lo >> 8 & 255, s7 = lo & 255;
        const int ro = extend6(s0 >> 1 & 0x3f), go = extend7((s0 & 1) << 6 | (s1 >> 1 & 0x3f)),
                  bo = extend6((s1 & 1) << 5 | (s2 & 0x18) | (s2 & 3) << 1 | s3 >> 7);
        const int rh = extend6((s3 >> 1 & 0x3e) | (s3 & 1)), gh = extend7(s4 >> 1 & 0x7f),
                  bh = extend6((s4 & 1) << 5 | (s5 >> 3 & 0x1f));
        const int rv = extend6((s5 & 7) << 3 | (s6 >> 5 & 7)), gv = extend7((s6 & 0x1f) << 2 | (s7 >> 6 & 3)),
                  bv = extend6(s7 & 0x3f);
        for (int y = 0; y < 4; y++)
            for (int x = 0; x < 4; x++)
                store(rgba + (y * 4 + x) * 4, (x * (rh - ro) + y * (rv - ro) + 4 * ro + 2) >> 2,
                      (x * (gh - go) + y * (gv - go) + 4 * go + 2) >> 2,
                      (x * (bh - bo) + y * (bv - bo) + 4 * bo + 2) >> 2);
        return;
    }
    subblocks({extend5(r), extend5(g), extend5(b)}, {extend5(r2), extend5(g2), extend5(b2)});
}

void decodeEacAlpha(const uint8_t* block, uint8_t rgba[64]) {
    const uint64_t bits = bigEndian(block);
    const int base = int(bits >> 56), multiplier = int(bits >> 52 & 15);
    const int* table = eacModifiers[bits >> 48 & 15];
    for (int i = 0; i < 16; i++) {
        const int x = i / 4, y = i % 4;
        rgba[(y * 4 + x) * 4 + 3] = clamp255(base + table[bits >> (45 - 3 * i) & 7] * multiplier);
    }
}

// 11-bit EAC values are widened to 16 bits by bit replication, as the
// specification recommends for implementations with more precision.
void decodeEac11(const uint8_t* block, bool isSigned, uint16_t* out, uint32_t stride) {
    const uint64_t bits = bigEndian(block);
    const int multiplier = int(bits >> 52 & 15);
    const int* table = eacModifiers[bits >> 48 & 15];
    for (int i = 0; i < 16; i++) {
        const int x = i / 4, y = i % 4;
        const int m = table[bits >> (45 - 3 * i) & 7];
        const int scaled = multiplier ? m * multiplier * 8 : m;
        uint16_t value;
        if (isSigned) {
            // -128 is decoded as -127 so the range stays symmetric.
            const int base = std::max(-127, int(int8_t(bits >> 56)));
            const int v = std::clamp(base * 8 + scaled, -1023, 1023);
            const int magnitude = v < 0 ? -v : v;
            const int wide = magnitude << 5 | magnitude >> 5;
            value = uint16_t(int16_t(v < 0 ? -wide : wide));
        } else {
            const int v = std::clamp(int(bits >> 56) * 8 + 4 + scaled, 0, 2047);
            value = uint16_t(v << 5 | v >> 6);
        }
        out[(y * 4 + x) * stride] = value;
    }
}

} // namespace gea_decode
