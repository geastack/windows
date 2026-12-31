// Pixel storage. The client uses WebGL numeric enums and a byte stride rounded
// to PACK/UNPACK_ALIGNMENT. GPU images use typed DXGI views. In particular,
// three-channel images generally have four channels on the device.
enum : UINT {
    Tex2D = 0x0de1,
    Tex3D = 0x806f,
    TexArray = 0x8c1a,
    TexCube = 0x8513,
    Renderbuffer = 0x8d41,
    FBO = 0x8d40,
    DrawFBO = 0x8ca9,
    ReadFBO = 0x8ca8,
    Color0 = 0x8ce0,
    Depth = 0x8d00,
    Stencil = 0x8d20,
    DepthStencil = 0x821a,
    ColorBit = 0x4000,
    DepthBit = 0x100,
    StencilBit = 0x400,
    I8 = 0x1400,
    U8 = 0x1401,
    I16 = 0x1402,
    U16 = 0x1403,
    I32 = 0x1404,
    U32 = 0x1405,
    F32 = 0x1406,
    F16 = 0x140b,
    Packed4444 = 0x8033,
    Packed5551 = 0x8034,
    Packed565 = 0x8363,
    Packed2101010 = 0x8368,
    Packed111110 = 0x8c3b,
    Packed9995 = 0x8c3e,
    Packed248 = 0x84fa,
    Packed328 = 0x8dad
};
struct Pixel {
    UINT count, type;
    bool integer = false;
    UINT bytes() const {
        switch (type) {
            case U8:
            case I8: return count;
            case U16:
            case F16:
            case I16: return count * 2;
            case I32:
            case U32:
            case F32: return count * 4;
            case Packed4444:
            case Packed5551:
            case Packed565: return 2;
            case Packed2101010:
            case Packed111110:
            case Packed9995:
            case Packed248: return 4;
            case Packed328: return 8;
            default: throw Error("Unsupported WebGL transfer type");
        }
    }
};
struct ImageFormat {
    DXGI_FORMAT view;
    Pixel pixels;
    DXGI_FORMAT resource = DXGI_FORMAT_UNKNOWN, depth = DXGI_FORMAT_UNKNOWN;
    bool stencil = false;
    UINT blockBytes = 0;
    bool opaque = false;
    UINT decode = 0; // Compressed WebGL format decoded on the CPU (texture-decode.inl)
    bool isDepth() const { return depth != DXGI_FORMAT_UNKNOWN; }
};
static Pixel clientFormat(UINT format, UINT type) {
    switch (format) {
        case 0x1902:
        case 0x1903:
        case 0x1906:
        case 0x1909: return {1, type};
        case 0x190a:
        case 0x8227: return {2, type};
        case 0x1907: return {3, type};
        case 0x1908: return {4, type};
        case 0x8d94: return {1, type, true};
        case 0x8228: return {2, type, true};
        case 0x8d98: return {3, type, true};
        case 0x8d99: return {4, type, true};
        case 0x84f9: return {2, type};
        default: throw Error("Unsupported WebGL transfer format");
    }
}
static ImageFormat imageFormat(UINT format) {
    switch (format) {
        // S3TC, RGTC and BPTC share their source bit layout with the DXGI BC
        // family. BC1 RGB explicitly discards its optional one-bit alpha.
        case 0x83f0:
        case 0x83f1: return {DXGI_FORMAT_BC1_UNORM, {}, {}, {}, false, 8, format == 0x83f0};
        case 0x83f2: return {DXGI_FORMAT_BC2_UNORM, {}, {}, {}, false, 16};
        case 0x83f3: return {DXGI_FORMAT_BC3_UNORM, {}, {}, {}, false, 16};
        case 0x8c4c:
        case 0x8c4d: return {DXGI_FORMAT_BC1_UNORM_SRGB, {}, {}, {}, false, 8, format == 0x8c4c};
        case 0x8c4e: return {DXGI_FORMAT_BC2_UNORM_SRGB, {}, {}, {}, false, 16};
        case 0x8c4f: return {DXGI_FORMAT_BC3_UNORM_SRGB, {}, {}, {}, false, 16};
        case 0x8dbb: return {DXGI_FORMAT_BC4_UNORM, {}, {}, {}, false, 8};
        case 0x8dbc: return {DXGI_FORMAT_BC4_SNORM, {}, {}, {}, false, 8};
        case 0x8dbd: return {DXGI_FORMAT_BC5_UNORM, {}, {}, {}, false, 16};
        case 0x8dbe: return {DXGI_FORMAT_BC5_SNORM, {}, {}, {}, false, 16};
        case 0x8e8c: return {DXGI_FORMAT_BC7_UNORM, {}, {}, {}, false, 16};
        case 0x8e8d: return {DXGI_FORMAT_BC7_UNORM_SRGB, {}, {}, {}, false, 16};
        case 0x8e8e: return {DXGI_FORMAT_BC6H_SF16, {}, {}, {}, false, 16};
        case 0x8e8f: return {DXGI_FORMAT_BC6H_UF16, {}, {}, {}, false, 16};
        case 0x1906:
        case 0x1909:
        case 0x1903:
        case 0x8229: return {DXGI_FORMAT_R8_UNORM, {1, U8}};
        case 0x190a:
        case 0x8227:
        case 0x822b: return {DXGI_FORMAT_R8G8_UNORM, {2, U8}};
        case 0x1907:
        case 0x1908:
        case 0x8051:
        case 0x8058:
        case 0x8056:
        case 0x8057:
        case 0x8d62: return {DXGI_FORMAT_R8G8B8A8_UNORM, {4, U8}};
        case 0x8c41:
        case 0x8c43: return {DXGI_FORMAT_R8G8B8A8_UNORM_SRGB, {4, U8}};
        case 0x8f94: return {DXGI_FORMAT_R8_SNORM, {1, I8}};
        case 0x8f95: return {DXGI_FORMAT_R8G8_SNORM, {2, I8}};
        case 0x8f96:
        case 0x8f97: return {DXGI_FORMAT_R8G8B8A8_SNORM, {4, I8}};
        case 0x822a: return {DXGI_FORMAT_R16_UNORM, {1, U16}};
        case 0x822c: return {DXGI_FORMAT_R16G16_UNORM, {2, U16}};
        case 0x8054:
        case 0x805b: return {DXGI_FORMAT_R16G16B16A16_UNORM, {4, U16}};
        case 0x8f98: return {DXGI_FORMAT_R16_SNORM, {1, I16}};
        case 0x8f99: return {DXGI_FORMAT_R16G16_SNORM, {2, I16}};
        case 0x8f9a:
        case 0x8f9b: return {DXGI_FORMAT_R16G16B16A16_SNORM, {4, I16}};
        case 0x822d: return {DXGI_FORMAT_R16_FLOAT, {1, F16}};
        case 0x822f: return {DXGI_FORMAT_R16G16_FLOAT, {2, F16}};
        case 0x881b:
        case 0x881a: return {DXGI_FORMAT_R16G16B16A16_FLOAT, {4, F16}};
        case 0x822e: return {DXGI_FORMAT_R32_FLOAT, {1, F32}};
        case 0x8230: return {DXGI_FORMAT_R32G32_FLOAT, {2, F32}};
        case 0x8815:
        case 0x8814: return {DXGI_FORMAT_R32G32B32A32_FLOAT, {4, F32}};
        case 0x8231: return {DXGI_FORMAT_R8_SINT, {1, I8, true}};
        case 0x8232: return {DXGI_FORMAT_R8_UINT, {1, U8, true}};
        case 0x8233: return {DXGI_FORMAT_R16_SINT, {1, I16, true}};
        case 0x8234: return {DXGI_FORMAT_R16_UINT, {1, U16, true}};
        case 0x8235: return {DXGI_FORMAT_R32_SINT, {1, I32, true}};
        case 0x8236: return {DXGI_FORMAT_R32_UINT, {1, U32, true}};
        case 0x8237: return {DXGI_FORMAT_R8G8_SINT, {2, I8, true}};
        case 0x8238: return {DXGI_FORMAT_R8G8_UINT, {2, U8, true}};
        case 0x8239: return {DXGI_FORMAT_R16G16_SINT, {2, I16, true}};
        case 0x823a: return {DXGI_FORMAT_R16G16_UINT, {2, U16, true}};
        case 0x823b: return {DXGI_FORMAT_R32G32_SINT, {2, I32, true}};
        case 0x823c: return {DXGI_FORMAT_R32G32_UINT, {2, U32, true}};
        case 0x8d8f:
        case 0x8d8e: return {DXGI_FORMAT_R8G8B8A8_SINT, {4, I8, true}};
        case 0x8d7d:
        case 0x8d7c: return {DXGI_FORMAT_R8G8B8A8_UINT, {4, U8, true}};
        case 0x8d89:
        case 0x8d88: return {DXGI_FORMAT_R16G16B16A16_SINT, {4, I16, true}};
        case 0x8d77:
        case 0x8d76: return {DXGI_FORMAT_R16G16B16A16_UINT, {4, U16, true}};
        case 0x8d83:
        case 0x8d82: return {DXGI_FORMAT_R32G32B32A32_SINT, {4, I32, true}};
        case 0x8d71:
        case 0x8d70: return {DXGI_FORMAT_R32G32B32A32_UINT, {4, U32, true}};
        case 0x8059: return {DXGI_FORMAT_R10G10B10A2_UNORM, {4, Packed2101010}};
        case 0x906f: return {DXGI_FORMAT_R10G10B10A2_UINT, {4, Packed2101010, true}};
        case 0x8c3a: return {DXGI_FORMAT_R11G11B10_FLOAT, {3, Packed111110}};
        case 0x8c3d: return {DXGI_FORMAT_R9G9B9E5_SHAREDEXP, {3, Packed9995}};
        case 0x81a5:
            return {DXGI_FORMAT_R16_UNORM, {1, U16}, DXGI_FORMAT_R16_TYPELESS, DXGI_FORMAT_D16_UNORM};
        case 0x1902:
        case 0x81a6:
        case 0x8cac:
            return {DXGI_FORMAT_R32_FLOAT, {1, F32}, DXGI_FORMAT_R32_TYPELESS, DXGI_FORMAT_D32_FLOAT};
        case 0x84f9:
        case 0x88f0:
        case 0x8d48:
            return {DXGI_FORMAT_R24_UNORM_X8_TYPELESS,
                    {2, Packed248},
                    DXGI_FORMAT_R24G8_TYPELESS,
                    DXGI_FORMAT_D24_UNORM_S8_UINT,
                    true};
        case 0x8cad:
            return {DXGI_FORMAT_R32_FLOAT_X8X24_TYPELESS,
                    {2, Packed328},
                    DXGI_FORMAT_R32G8X24_TYPELESS,
                    DXGI_FORMAT_D32_FLOAT_S8X24_UINT,
                    true};
        default:
            if (auto decoded = decodedImageFormat(format); decoded.decode) return decoded;
            throw Error("Unsupported WebGL texture internal format " + std::to_string(format));
    }
}
template <class T> static T readComponent(const BYTE* p) {
    T v;
    std::memcpy(&v, p, sizeof v);
    return v;
}
template <class T> static void storeComponent(BYTE* p, T v) {
    std::memcpy(p, &v, sizeof v);
}
template <class T> static double normalized(const BYTE* p, bool integer) {
    double value = readComponent<T>(p);
    return integer ? value : std::max(-1., value / std::numeric_limits<T>::max());
}
template <class T> static void storeNormalized(BYTE* p, double value, bool integer) {
    const double limit = std::numeric_limits<T>::max();
    storeComponent<T>(p, static_cast<T>(std::clamp(std::round(integer ? value : value * limit),
                                                   double(std::numeric_limits<T>::lowest()), limit)));
}
static void convertRow(BYTE* dst, const Pixel& out, const BYTE* src, const Pixel& in, UINT count) {
    using namespace DirectX::PackedVector;
    const UINT inBytes = in.bytes(), outBytes = out.bytes();
    if (in.type == out.type && in.count == out.count && in.integer == out.integer) {
        std::memcpy(dst, src, UINT64(count) * outBytes);
        return;
    }
    for (UINT x = 0; x < count; x++, src += inBytes, dst += outBytes) {
        double v[4] = {0, 0, 0, 1};
        if (in.type == Packed565 || in.type == Packed4444 || in.type == Packed5551) {
            auto word = readComponent<uint16_t>(src);
            if (in.type == Packed565) {
                v[0] = (word >> 11) / 31.;
                v[1] = ((word >> 5) & 63) / 63.;
                v[2] = (word & 31) / 31.;
            }
            if (in.type == Packed5551) {
                v[0] = (word >> 11) / 31.;
                v[1] = ((word >> 6) & 31) / 31.;
                v[2] = ((word >> 1) & 31) / 31.;
                v[3] = word & 1;
            }
            if (in.type == Packed4444)
                for (int c = 0; c < 4; c++)
                    v[c] = ((word >> (12 - c * 4)) & 15) / 15.;
        } else if (in.type == Packed2101010) {
            auto word = readComponent<uint32_t>(src);
            for (int c = 0; c < 4; c++) {
                auto mask = c == 3 ? 3 : 1023;
                v[c] = double((word >> (c * 10)) & mask) / (in.integer ? 1 : mask);
            }
        } else if (in.type == Packed111110 || in.type == Packed9995) {
            auto word = readComponent<uint32_t>(src);
            const XMFLOAT3PK a(word);
            const XMFLOAT3SE b(word);
            DirectX::XMFLOAT3 value;
            DirectX::XMStoreFloat3(&value, in.type == Packed111110 ? XMLoadFloat3PK(&a) : XMLoadFloat3SE(&b));
            v[0] = value.x;
            v[1] = value.y;
            v[2] = value.z;
        } else
            for (UINT c = 0; c < in.count; c++) {
                const BYTE* p = src + c * (inBytes / in.count);
                switch (in.type) {
                    case I8: v[c] = normalized<int8_t>(p, in.integer); break;
                    case U8: v[c] = normalized<uint8_t>(p, in.integer); break;
                    case I16: v[c] = normalized<int16_t>(p, in.integer); break;
                    case U16: v[c] = normalized<uint16_t>(p, in.integer); break;
                    case I32: v[c] = normalized<int32_t>(p, in.integer); break;
                    case U32: v[c] = normalized<uint32_t>(p, in.integer); break;
                    case F32: v[c] = readComponent<float>(p); break;
                    case F16: v[c] = XMConvertHalfToFloat(readComponent<uint16_t>(p)); break;
                    default: throw Error("Unsupported packed pixel conversion");
                }
            }
        if (out.type == Packed111110 || out.type == Packed9995) {
            if (out.type == Packed111110)
                storeComponent(dst, XMFLOAT3PK(float(v[0]), float(v[1]), float(v[2])).v);
            else
                storeComponent(dst, XMFLOAT3SE(float(v[0]), float(v[1]), float(v[2])).v);
        } else if (out.type == Packed2101010) {
            UINT word = 0;
            for (int c = 0; c < 4; c++) {
                const double mask = c == 3 ? 3 : 1023;
                word |= UINT(std::clamp(std::round(v[c] * (out.integer ? 1 : mask)), 0., mask)) << (c * 10);
            }
            storeComponent(dst, word);
        } else
            for (UINT c = 0; c < out.count; c++) {
                BYTE* p = dst + c * (outBytes / out.count);
                switch (out.type) {
                    case I8: storeNormalized<int8_t>(p, v[c], out.integer); break;
                    case U8: storeNormalized<uint8_t>(p, v[c], out.integer); break;
                    case I16: storeNormalized<int16_t>(p, v[c], out.integer); break;
                    case U16: storeNormalized<uint16_t>(p, v[c], out.integer); break;
                    case I32: storeNormalized<int32_t>(p, v[c], out.integer); break;
                    case U32: storeNormalized<uint32_t>(p, v[c], out.integer); break;
                    case F32: storeComponent(p, float(v[c])); break;
                    case F16: storeComponent(p, XMConvertFloatToHalf(float(v[c]))); break;
                    default: throw Error("Unsupported readback conversion");
                }
            }
    }
}
static UINT pixelPitch(UINT pixels, const Pixel& format, UINT alignment) {
    require(alignment == 1 || alignment == 2 || alignment == 4 || alignment == 8, "Invalid row alignment");
    const UINT64 stride = UINT64(pixels) * format.bytes() + alignment - 1;
    require(stride <= UINT_MAX, "Invalid pixel stride");
    return UINT(stride) & ~(alignment - 1);
}
