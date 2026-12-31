// Readback lifetimes are independent of both a framebuffer attachment and
// the client's ArrayBuffer. Queue only native memory. Copy into the current
// client storage once getBufferSubData (or another CPU consumer) needs it.
struct PendingRead {
    Resource storage;
    Pixel input{}, output{};
    UINT width = 0, height = 0, stride = 0, offset = 0;
    UINT skipX = 0, skipY = 0, cropW = 0, cropH = 0, pitch = 0;
    UINT64 ready = 0;
    UINT64 lastByte() const {
        return UINT64(offset) + UINT64(height - 1) * stride + UINT64(width) * output.bytes();
    }
};
std::unordered_map<UINT, std::vector<PendingRead>> pendingReads;

PendingRead beginRead(int x, int y, UINT w, UINT h, UINT format, UINT type, UINT stride, UINT offset) {
    require(w && h && w <= INT_MAX && h <= INT_MAX, "Invalid framebuffer read extent");
    const auto src = readColor();
    require(src.image.renderable && !src.image.format.isDepth(), "Missing readable color attachment");
    require(src.image.samples == 1, "Resolve multisampling before reading pixels");
    PendingRead read;
    read.input = src.image.format.pixels;
    read.output = clientFormat(format, type);
    read.width = w;
    read.height = h;
    read.stride = stride;
    read.offset = offset;
    require(UINT64(w) * read.output.bytes() <= stride, "Invalid framebuffer readback stride");

    // WebGL leaves out-of-bounds pixels zeroed. Only submit an in-bounds
    // D3D copy, retaining the original client row stride.
    const int left = std::max(0, x), top = std::max(0, y);
    const auto right = std::min<int64_t>(src.w, int64_t(x) + w);
    const auto bottom = std::min<int64_t>(src.h, int64_t(y) + h);
    if (right <= left || bottom <= top) return read;
    read.skipX = UINT(left - x);
    read.skipY = UINT(top - y);
    read.cropW = UINT(right - left);
    read.cropH = UINT(bottom - top);
    read.pitch = (read.cropW * read.input.bytes() + 255) & ~255u;
    const SIZE_T size = SIZE_T(read.pitch) * read.cropH;
    read.storage = buffer(device.Get(), size, D3D12_HEAP_TYPE_READBACK, destination);
    open();
    auto source = subresource(src.image, src.sub);
    auto dest =
        linearLocation(read.storage.Get(), 0, src.image.format.view, read.cropW, read.cropH, 1, read.pitch);
    transition(src.image, src.sub, D3D12_RESOURCE_STATE_COPY_SOURCE);
    D3D12_BOX box{UINT(left), UINT(top), src.z, UINT(right), UINT(bottom), src.z + 1};
    cmd->CopyTextureRegion(&dest, 0, 0, 0, &source, &box);
    read.ready = completed + 1;
    return read;
}

void finishRead(const PendingRead& read, BYTE* dst, UINT64 bytes) {
    require(dst && read.lastByte() <= bytes, "Insufficient framebuffer readback storage");
    dst += read.offset;
    const auto size = read.output.bytes();
    if (read.cropW != read.width || read.cropH != read.height) {
        for (UINT row = 0; row < read.height; row++)
            std::memset(dst + UINT64(row) * read.stride, 0, SIZE_T(read.width) * size);
        if (!read.storage) return;
        dst += UINT64(read.skipY) * read.stride + UINT64(read.skipX) * size;
    }
    // A client may access its pack buffer without issuing a fence. Submit
    // in that case, and never wait on later work for an already queued read.
    if (read.ready > completed) finishList();
    counters.reads++;
    waitFor(read.ready);
    D3D12_RANGE range{0, SIZE_T(read.pitch) * read.cropH};
    void* data = nullptr;
    check(read.storage->Map(0, &range, &data), "Map framebuffer data");
    struct Unmap {
        ID3D12Resource* resource;
        ~Unmap() {
            D3D12_RANGE none{};
            resource->Unmap(0, &none);
        }
    } unmap{read.storage.Get()};
    for (UINT row = 0; row < read.cropH; row++)
        convertRow(dst + UINT64(row) * read.stride, read.output,
                   static_cast<BYTE*>(data) + UINT64(row) * read.pitch, read.input, read.cropW);
}
void readPixels(int x, int y, UINT w, UINT h, UINT format, UINT type, UINT alignment, BYTE* dst) {
    if (!w || !h) return;
    const UINT stride = pixelPitch(w, clientFormat(format, type), alignment);
    require(dst, "Missing framebuffer destination");
    auto read = beginRead(x, y, w, h, format, type, stride, 0);
    finishRead(read, dst, UINT64(stride) * h);
}
void queueRead(UINT id, int x, int y, UINT w, UINT h, UINT format, UINT type, UINT stride, UINT offset) {
    require(id, "Missing pixel pack buffer");
    auto& readQueue = pendingReads[id];
    auto read = beginRead(x, y, w, h, format, type, stride, offset);
    // Keep an extra reference until the issuing list completes, so deleting
    // or reallocating a pack buffer can immediately forget its queued reads.
    if (read.storage) active->retired.push_back(read.storage);
    // A streaming application may repeatedly overwrite the same pack buffer
    // before ever reading it. Keep only the writes that can still contribute.
    readQueue.erase(std::remove_if(readQueue.begin(), readQueue.end(),
                                   [&](const auto& old) {
                                       return read.offset == old.offset && read.stride == old.stride &&
                                              read.height >= old.height &&
                                              read.width * read.output.bytes() >=
                                                  old.width * old.output.bytes();
                                   }),
                    readQueue.end());
    readQueue.push_back(std::move(read));
}
void resolveRead(UINT id, UINT bytes, BYTE* dst) {
    auto it = pendingReads.find(id);
    if (it == pendingReads.end()) return;
    for (const auto& read : it->second)
        finishRead(read, dst, bytes);
    pendingReads.erase(it);
}
