// Handles are assigned by the WebGL context. Only immediately consumed
// upload and readback pointers cross the ABI.
EXPORT int dxStorage(int id, UINT target, UINT levels, UINT internal, UINT w, UINT h, UINT d, UINT samples) {
    return invoke([&] {
        require(id > 0, "Invalid storage ID");
        api().textureStorage(id, target, levels, internal, w, h, d, samples);
    });
}
EXPORT int dxPixels(int id, UINT level, UINT x, UINT y, UINT z, UINT w, UINT h, UINT d, UINT format,
                    UINT type, UINT alignment, const BYTE* src) {
    return invoke([&] { api().pixels(id, level, x, y, z, w, h, d, format, type, alignment, src); });
}
EXPORT int dxTexParameter(int id, UINT pname, float value) {
    return invoke([&] { api().texParameter(id, pname, value); });
}
EXPORT int dxCompressed(int id, UINT level, UINT x, UINT y, UINT z, UINT w, UINT h, UINT d, UINT size,
                        const BYTE* src) {
    return invoke([&] { api().compressed(id, level, x, y, z, w, h, d, size, src); });
}
EXPORT int dxGenerateMipmaps(int id) {
    return invoke([&] { api().generateMipmaps(id); });
}
EXPORT int dxDeleteTexture(int id) {
    return invoke([&] { api().deleteTexture(id); });
}
EXPORT int dxBindFramebuffer(UINT target, int id) {
    return invoke([&] { api().bindFramebuffer(target, id); });
}
EXPORT int dxAttach(UINT target, UINT attachment, int id, UINT level, UINT layer) {
    return invoke([&] { api().attach(target, attachment, id, level, layer); });
}
EXPORT int dxDrawBuffers(UINT n, const UINT* list) {
    return invoke([&] { api().drawBuffers(n, list); });
}
EXPORT int dxReadBuffer(UINT source) {
    return invoke([&] { api().readBuffer(source); });
}
EXPORT int dxDeleteFramebuffer(int id) {
    return invoke([&] { api().deleteFramebuffer(id); });
}
EXPORT UINT dxCheckFramebuffer(UINT target) {
    UINT status = 0;
    invoke([&] { status = api().checkFramebuffer(target); });
    return status;
}
EXPORT UINT dxSamples(UINT format) {
    UINT count = 0;
    invoke([&] { count = api().maxSamples(format); });
    return count;
}
EXPORT int dxClear(UINT mask, float r, float g, float b, float a, float depth, UINT stencil, int index, int x,
                   int y, int w, int h) {
    float rgba[] = {r, g, b, a};
    return invoke([&] { api().clearFramebuffer(mask, rgba, depth, stencil, index, x, y, w, h); });
}
EXPORT int dxClearMasked(UINT mask, const UINT* rgba, UINT type, float depth, UINT stencil, int index, int x,
                         int y, int w, int h, UINT channels, UINT stencilMask) {
    return invoke([&] {
        api().clearFramebuffer(mask, rgba, depth, stencil, index, x, y, w, h, type, channels, stencilMask);
    });
}
EXPORT int dxBlit(int sx0, int sy0, int sx1, int sy1, int dx0, int dy0, int dx1, int dy1, UINT mask,
                  UINT filter) {
    return invoke([&] { api().blit(sx0, sy0, sx1, sy1, dx0, dy0, dx1, dy1, mask, filter); });
}
EXPORT int dxBlitScissor(int sx0, int sy0, int sx1, int sy1, int dx0, int dy0, int dx1, int dy1, UINT mask,
                         UINT filter, int x, int y, int w, int h) {
    return invoke([&] {
        require(w >= 0 && h >= 0, "Negative blit scissor dimensions");
        const D3D12_RECT rect{x, y, LONG(std::min<int64_t>(INT_MAX, int64_t(x) + w)),
                              LONG(std::min<int64_t>(INT_MAX, int64_t(y) + h))};
        api().blit(sx0, sy0, sx1, sy1, dx0, dy0, dx1, dy1, mask, filter, &rect);
    });
}
EXPORT int dxCopyTexture(int id, UINT level, int x, int y, UINT z, int sx, int sy, UINT w, UINT h) {
    return invoke([&] { api().copyTexture(id, level, x, y, z, sx, sy, w, h); });
}
EXPORT int dxReadPixels(int x, int y, UINT w, UINT h, UINT format, UINT type, UINT alignment, BYTE* dst) {
    return invoke([&] { api().readPixels(x, y, w, h, format, type, alignment, dst); });
}
EXPORT int dxQueueRead(UINT id, int x, int y, UINT w, UINT h, UINT format, UINT type, UINT stride,
                       UINT offset) {
    return invoke([&] { api().queueRead(id, x, y, w, h, format, type, stride, offset); });
}
EXPORT int dxResolveRead(UINT id, UINT bytes, BYTE* dst) {
    return invoke([&] { api().resolveRead(id, bytes, dst); });
}
EXPORT int dxDropRead(UINT id) {
    return invoke([&] { api().pendingReads.erase(id); });
}
