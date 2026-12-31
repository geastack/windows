// WebGL2 transform feedback on D3D12 stream output, plus GPU-side buffer
// copies and readback. Included inside Renderer.
//
// GL semantics map directly: beginTransformFeedback resets each binding's
// write position, every draw appends after the previous one (D3D12's
// BufferFilledSize counter), pause keeps the position and a draw outside the
// active state never writes. Strips and fans are captured as independent
// primitives in both APIs. RASTERIZER_DISCARD selects a pipeline without a
// rasterized stream and drops all other draws.
struct Feedback {
    struct Slot {
        int buffer = 0;
        UINT64 offset = 0, size = 0;
    };
    bool active = false, paused = false, discard = false;
    UINT mode = 0, count = 0;
    Slot slots[D3D12_SO_BUFFER_SLOT_COUNT]{};
    Resource counters;
    Resource readback;
    UINT64 readbackSize = 0;
} feedback;
static constexpr UINT64 counterStride = 256;
static constexpr auto streamOut = D3D12_RESOURCE_STATE_STREAM_OUT;

// "s0,s1|SEMANTIC,index,start,count,slot;..." built by feedback.mjs from the
// linked HLSL output signature. Names stay alive in the Program.
void programFeedback(int id, const char* layout) {
    auto& p = programs.at(id);
    p.so.clear();
    p.soNames.clear();
    std::fill(std::begin(p.soStrides), std::end(p.soStrides), 0u);
    p.soBuffers = 0;
    if (!layout || !*layout) return;
    const std::string text(layout);
    const auto bar = text.find('|');
    require(bar != std::string::npos, "Malformed stream output layout");
    {
        size_t at = 0;
        while (at < bar) {
            const auto end = std::min(text.find(',', at), bar);
            require(p.soBuffers < D3D12_SO_BUFFER_SLOT_COUNT, "Too many transform feedback buffers");
            p.soStrides[p.soBuffers++] = static_cast<UINT>(std::stoul(text.substr(at, end - at)));
            at = end + 1;
        }
    }
    struct Entry { std::string name; UINT index, start, count, slot; };
    std::vector<Entry> entries;
    size_t at = bar + 1;
    while (at < text.size()) {
        auto end = text.find(';', at);
        if (end == std::string::npos) end = text.size();
        const auto item = text.substr(at, end - at);
        at = end + 1;
        if (item.empty()) continue;
        UINT values[4]{};
        const auto first = item.find(',');
        require(first != std::string::npos, "Malformed stream output entry");
        size_t pos = first + 1;
        for (auto& v : values) {
            const auto next = item.find(',', pos);
            v = static_cast<UINT>(std::stoul(item.substr(pos, next == std::string::npos ? std::string::npos : next - pos)));
            pos = next == std::string::npos ? item.size() : next + 1;
        }
        entries.push_back({item.substr(0, first), values[0], values[1], values[2], values[3]});
    }
    require(entries.size() <= D3D12_SO_STREAM_COUNT * D3D12_SO_OUTPUT_COMPONENT_COUNT,
            "Too many transform feedback components");
    p.soNames.reserve(entries.size());
    for (auto& e : entries) p.soNames.push_back(e.name);
    for (size_t i = 0; i < entries.size(); ++i) {
        const auto& e = entries[i];
        // A null semantic declares a gap, as for gl_SkipComponents.
        p.so.push_back({0, e.name == "-" ? nullptr : p.soNames[i].c_str(), e.index,
            static_cast<BYTE>(e.start), static_cast<BYTE>(e.count), static_cast<BYTE>(e.slot)});
    }
}

void prepareCounters() {
    if (feedback.counters) return;
    feedback.counters = buffer(device.Get(), counterStride * D3D12_SO_BUFFER_SLOT_COUNT,
        D3D12_HEAP_TYPE_DEFAULT, streamOut);
}

// Slots hold (buffer id, byte offset, byte size); a zero size binds the
// rest of the buffer, as bindBufferBase does.
void beginFeedback(UINT mode, const UINT* slots, UINT count) {
    require(!feedback.active, "Transform feedback is already active");
    require(count >= 1 && count <= D3D12_SO_BUFFER_SLOT_COUNT, "Invalid transform feedback binding count");
    open();
    finishBufferUpdates();
    prepareCounters();
    feedback.active = true;
    feedback.paused = false;
    feedback.mode = mode;
    feedback.count = count;
    for (auto& binding : feedback.slots) binding = {};
    for (UINT i = 0; i < count; ++i) {
        auto& binding = feedback.slots[i];
        binding.buffer = static_cast<int>(slots[i * 3]);
        if (!binding.buffer) continue;
        auto& b = buffers.at(binding.buffer);
        require(b.resource != nullptr, "Transform feedback buffer has no storage");
        binding.offset = slots[i * 3 + 1];
        binding.size = slots[i * 3 + 2] ? slots[i * 3 + 2] : b.size - std::min<UINT64>(b.size, binding.offset);
        require(binding.offset % 4 == 0 && binding.offset + binding.size <= b.size,
                "Transform feedback range outside buffer");
        barrier(b.resource.Get(), vertexRead, streamOut);
    }
    // Every binding restarts at its offset.
    auto zero = active->streaming.reserve(device.Get(), counterStride * D3D12_SO_BUFFER_SLOT_COUNT);
    std::memset(zero.data, 0, counterStride * D3D12_SO_BUFFER_SLOT_COUNT);
    barrier(feedback.counters.Get(), streamOut, destination);
    cmd->CopyBufferRegion(feedback.counters.Get(), 0, zero.resource, zero.offset,
                          counterStride * D3D12_SO_BUFFER_SLOT_COUNT);
    barrier(feedback.counters.Get(), destination, streamOut);
}
void pauseFeedback(bool paused) {
    require(feedback.active, "Transform feedback is not active");
    feedback.paused = paused;
}
void endFeedback() {
    require(feedback.active, "Transform feedback is not active");
    open();
    cmd->SOSetTargets(0, 0, nullptr);
    for (UINT i = 0; i < feedback.count; ++i) {
        const auto id = feedback.slots[i].buffer;
        if (!id) continue;
        auto& b = buffers.at(id);
        barrier(b.resource.Get(), streamOut, vertexRead);
        // Widened vertex layouts of a captured buffer are stale.
        for (auto& pair : b.converted) pair.second.dirty = true;
    }
    feedback.active = feedback.paused = false;
    feedback.count = 0;
}
// 0 when a draw neither streams nor rasterizes, otherwise the pipeline's
// stream output mode: 1 rasterize only, 2 stream and rasterize, 3 stream only.
UINT feedbackMode(const Program& p) const {
    const bool streaming = feedback.active && !feedback.paused;
    if (!streaming) return feedback.discard ? 0 : 1;
    require(!p.so.empty(), "Program has no transform feedback varyings");
    return feedback.discard ? 3 : 2;
}
void bindFeedbackTargets(const Program& p) {
    D3D12_STREAM_OUTPUT_BUFFER_VIEW views[D3D12_SO_BUFFER_SLOT_COUNT]{};
    require(p.soBuffers <= feedback.count, "Missing transform feedback buffer binding");
    for (UINT i = 0; i < p.soBuffers; ++i) {
        const auto& binding = feedback.slots[i];
        require(binding.buffer != 0, "Missing transform feedback buffer binding");
        auto& b = buffers.at(binding.buffer);
        views[i] = {b.resource->GetGPUVirtualAddress() + binding.offset, binding.size,
                    feedback.counters->GetGPUVirtualAddress() + i * counterStride};
    }
    cmd->SOSetTargets(0, p.soBuffers, views);
}

// GPU copy between buffers (copyBufferSubData). Overlapping ranges are
// invalid in GL; the same buffer still needs an intermediate copy because a
// D3D12 resource cannot be both copy source and destination.
void copyBuffer(int srcId, UINT64 srcOffset, int dstId, UINT64 dstOffset, UINT64 size) {
    if (!size) return;
    auto& src = buffers.at(srcId);
    auto& dst = buffers.at(dstId);
    require(srcOffset + size <= src.size && dstOffset + size <= dst.size, "Buffer copy outside allocation");
    open();
    finishBufferUpdates();
    constexpr auto source = D3D12_RESOURCE_STATE_COPY_SOURCE;
    if (srcId == dstId) {
        auto temp = buffer(device.Get(), size, D3D12_HEAP_TYPE_DEFAULT, destination);
        barrier(src.resource.Get(), vertexRead, source);
        cmd->CopyBufferRegion(temp.Get(), 0, src.resource.Get(), srcOffset, size);
        barrier(temp.Get(), destination, source);
        barrier(src.resource.Get(), source, destination);
        cmd->CopyBufferRegion(src.resource.Get(), dstOffset, temp.Get(), 0, size);
        barrier(src.resource.Get(), destination, vertexRead);
        active->retired.push_back(std::move(temp));
    } else {
        barrier(src.resource.Get(), vertexRead, source);
        barrier(dst.resource.Get(), vertexRead, destination);
        cmd->CopyBufferRegion(dst.resource.Get(), dstOffset, src.resource.Get(), srcOffset, size);
        barrier(src.resource.Get(), source, vertexRead);
        barrier(dst.resource.Get(), destination, vertexRead);
    }
    for (auto& pair : dst.converted) pair.second.dirty = true;
}

// Synchronous readback (getBufferSubData). The copy is ordered after all
// queued writes, including stream output and earlier buffer copies.
void readBuffer(int id, UINT64 offset, UINT64 size, BYTE* out) {
    if (!size) return;
    require(out != nullptr, "Missing buffer readback destination");
    auto& b = buffers.at(id);
    require(offset + size <= b.size, "Buffer readback outside allocation");
    for (UINT i = 0; feedback.active && i < feedback.count; ++i)
        require(feedback.slots[i].buffer != id, "Buffer is bound for active transform feedback");
    open();
    finishBufferUpdates();
    if (feedback.readbackSize < size) {
        retire(feedback.readback);
        feedback.readbackSize = std::max<UINT64>(size, 64 * 1024);
        feedback.readback = buffer(device.Get(), feedback.readbackSize, D3D12_HEAP_TYPE_READBACK, destination);
    }
    constexpr auto source = D3D12_RESOURCE_STATE_COPY_SOURCE;
    barrier(b.resource.Get(), vertexRead, source);
    cmd->CopyBufferRegion(feedback.readback.Get(), 0, b.resource.Get(), offset, size);
    barrier(b.resource.Get(), source, vertexRead);
    counters.reads++;
    wait();
    D3D12_RANGE range{0, SIZE_T(size)};
    void* data = nullptr;
    check(feedback.readback->Map(0, &range, &data), "Map buffer readback");
    std::memcpy(out, data, size);
    D3D12_RANGE none{};
    feedback.readback->Unmap(0, &none);
}
