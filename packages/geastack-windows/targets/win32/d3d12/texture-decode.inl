// Included inside Renderer from texture.inl. ETC1, ETC2/EAC, ASTC and PVRTC
// cannot be sampled by D3D12 desktop GPUs. Storage uses the uncompressed
// format of the decoded texels (see decode/decode.cpp), and each block upload
// is decoded on the CPU and copied through the ordinary pixel path.
static ImageFormat decodedImageFormat(UINT internal) {
    gea_decode::Format f;
    if (!gea_decode::lookup(internal, f)) return {};
    ImageFormat format{DXGI_FORMAT(f.dxgi), {f.channels, f.type}};
    format.opaque = f.opaque;
    format.decode = internal;
    return format;
}
void decodedUpload(Image& im, UINT level, UINT x, UINT y, UINT z, UINT w, UINT h, UINT d, UINT size,
                   const BYTE* src) {
    gea_decode::Format f;
    require(gea_decode::lookup(im.format.decode, f), "Unknown decoded texture format");
    require(im.target != Renderbuffer && (im.target != Tex3D || f.volume),
            "This compressed format requires a 2D, array, or cube texture");
    require(src && w && h && d && im.contains(level, z) && d <= im.d(level) - z && w <= im.w(level) &&
                h <= im.h(level) && x <= im.w(level) - w && y <= im.h(level) - h,
            "Invalid compressed image extent");
    if (f.wholeLevel)
        require(!x && !y && w == im.w(level) && h == im.h(level), "PVRTC updates must replace the whole level");
    else
        require(!(x % f.blockW) && !(y % f.blockH) && (!(w % f.blockW) || x + w == im.w(level)) &&
                    (!(h % f.blockH) || y + h == im.h(level)),
                "Invalid compressed image block alignment");
    const UINT64 bytes = gea_decode::imageBytes(f, w, h);
    require(size == bytes * d, "Compressed image size mismatch");
    const UINT client = f.channels == 1 ? 0x1903 : f.channels == 2 ? 0x8227 : 0x1908; // RED, RG, RGBA
    std::vector<BYTE> texels(SIZE_T(w) * h * f.texelBytes);
    for (UINT slice = 0; slice < d; slice++, src += bytes) {
        gea_decode::decodeImage(f, src, bytes, w, h, texels.data());
        uploadPixels(im, level, x, y, z + slice, w, h, 1, client, f.type, 1, texels.data());
    }
}
