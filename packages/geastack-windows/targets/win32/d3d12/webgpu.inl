// Included inside Renderer. The WebGPU front end (webgpu.mts) runs on the
// same device, queue, frame slots, upload pages and present path as the
// WebGL2 context. Objects are addressed by caller-allocated ids. Encoders
// are recorded in JS as one word stream and replayed by webgpu-replay.inl
// into the shared command list with per-subresource state tracking.
enum WgKind : int { WgBufferKind = 1, WgTextureKind, WgViewKind, WgSamplerKind, WgModuleKind, WgGroupLayoutKind,
    WgPipelineLayoutKind, WgGroupKind, WgRenderKind, WgComputeKind, WgQueryKind, WgAccelKind };
// Bind group layout entry kinds, mirrored by webgpu-device.mts.
enum WgEntryKind : UINT { WgUniform = 1, WgStorage, WgReadOnlyStorage, WgSampler, WgComparisonSampler, WgTexture,
    WgStorageTexture, WgReadOnlyStorageTexture, WgAccelerationStructure };
// Space for the first_vertex/first_instance/num_workgroups root constants.
static constexpr UINT wgSpecialSpace = 254;
static constexpr D3D12_RESOURCE_STATES wgShaderRead =
    D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE | D3D12_RESOURCE_STATE_NON_PIXEL_SHADER_RESOURCE;

// CPU-only descriptor pool that grows by chunks, one heap each, with
// first-fit free ranges per chunk. A range never spans chunks, so a bind
// group's descriptors copy to the visible heap with one call. An index is
// chunk * chunkSize + offset. Ranges are recycled at release at once: only
// replay reads these heaps (into the per-frame visible heap), never the GPU.
struct WgPool {
    struct Chunk {
        Heap heap;
        std::vector<std::pair<UINT, UINT>> free;
    };
    const char* name = "";
    ID3D12Device* owner = nullptr;
    D3D12_DESCRIPTOR_HEAP_TYPE type{};
    UINT chunkSize = 0, maxChunks = 0;
    std::vector<Chunk> chunks;
    UINT64 used = 0, peak = 0;
    void create(ID3D12Device* device, D3D12_DESCRIPTOR_HEAP_TYPE heapType, UINT size, UINT limit, const char* label) {
        owner = device;
        type = heapType;
        chunkSize = size;
        maxChunks = limit;
        name = label;
        chunks.clear();
        used = peak = 0;
    }
    UINT64 capacity() const { return UINT64(chunkSize) * maxChunks; }
    static UINT takeIn(Chunk& c, UINT count) {
        for (auto it = c.free.begin(); it != c.free.end(); ++it) {
            if (it->second < count) continue;
            const UINT base = it->first;
            it->first += count;
            it->second -= count;
            if (!it->second) c.free.erase(it);
            return base;
        }
        return UINT_MAX;
    }
    UINT take(UINT count) {
        if (!count) return UINT_MAX;
        if (count > chunkSize)
            throw Error(std::string("WebGPU ") + name + " descriptors: one object needs " + std::to_string(count) +
                ", more than the pool's chunk of " + std::to_string(chunkSize));
        for (size_t i = 0; i < chunks.size(); ++i) {
            const UINT at = takeIn(chunks[i], count);
            if (at != UINT_MAX) return taken(UINT(i), at, count);
        }
        if (chunks.size() >= maxChunks)
            throw Error(std::string("WebGPU ") + name + " descriptor pool exhausted: " + std::to_string(used) +
                " of its limit of " + std::to_string(capacity()) + " live descriptors are in use");
        Chunk c;
        c.heap.create(owner, type, chunkSize);
        c.free = {{0, chunkSize}};
        chunks.push_back(std::move(c));
        return taken(UINT(chunks.size() - 1), takeIn(chunks.back(), count), count);
    }
    UINT taken(UINT chunk, UINT at, UINT count) {
        used += count;
        peak = std::max(peak, used);
        return chunk * chunkSize + at;
    }
    void give(UINT base, UINT count) {
        if (base == UINT_MAX || !count) return;
        auto& list = chunks.at(base / chunkSize).free;
        base %= chunkSize;
        used -= count;
        auto it = std::lower_bound(list.begin(), list.end(), std::make_pair(base, 0u));
        it = list.insert(it, {base, count});
        if (it + 1 != list.end() && it->first + it->second == (it + 1)->first) {
            it->second += (it + 1)->second;
            list.erase(it + 1);
        }
        if (it != list.begin() && (it - 1)->first + (it - 1)->second == it->first) {
            (it - 1)->second += it->second;
            list.erase(it);
        }
    }
    D3D12_CPU_DESCRIPTOR_HANDLE cpu(UINT index) const { return chunks[index / chunkSize].heap.cpu(index % chunkSize); }
};
// Samplers are shared by descriptor: three creates one GPUSampler per
// texture, but a scene has a handful of distinct samplers.
struct WgSamplerSlot { UINT slot = UINT_MAX, refs = 0; };
struct WgSlotsHash {
    size_t operator()(const std::vector<UINT>& v) const {
        size_t h = v.size();
        for (UINT x : v) h = h * 1000003u ^ x;
        return h;
    }
};
struct WgBuffer {
    Resource res;
    UINT64 size = 0;
    UINT usage = 0;
    BYTE* mapped = nullptr;
    D3D12_RESOURCE_STATES state = D3D12_RESOURCE_STATE_COMMON;
    bool fixed = false;
    // Placed in a pooled heap (wgPlace): pool index, chunk, first block, blocks.
    int pool = -1;
    UINT chunk = 0, first = 0, blocks = 0;
};
struct WgImage {
    Resource res;
    DXGI_FORMAT format = DXGI_FORMAT_UNKNOWN;
    UINT dimension = 2, width = 1, height = 1, depth = 1, levels = 1, samples = 1, usage = 0, planes = 1;
    std::vector<D3D12_RESOURCE_STATES> states;
    // Placed in a pooled heap (wgPlaceTexture): pool, chunk, first block, blocks; pool -1: committed.
    int pool = -1;
    UINT chunk = 0, first = 0, blocks = 0;
    UINT layers() const { return dimension == 3 ? 1 : depth; }
    UINT sub(UINT mip, UINT layer, UINT plane) const { return mip + layer * levels + plane * levels * layers(); }
};
struct WgView {
    int texture = 0;
    DXGI_FORMAT format = DXGI_FORMAT_UNKNOWN, rtvFormat = DXGI_FORMAT_UNKNOWN, dsvFormat = DXGI_FORMAT_UNKNOWN,
        uavFormat = DXGI_FORMAT_UNKNOWN;
    UINT dimension = 1, baseMip = 0, mips = 1, baseLayer = 0, layers = 1, aspect = 0;
    UINT srv = UINT_MAX, uav = UINT_MAX, rtv = UINT_MAX, dsv[4]{UINT_MAX, UINT_MAX, UINT_MAX, UINT_MAX};
};
struct WgEntry {
    UINT binding = 0, visibility = 0, kind = 0, dynamic = 0, dimension = 0, multisampled = 0;
};
struct WgGroupLayout {
    std::vector<WgEntry> entries;
    UINT views = 0, samplers = 0, dynamics = 0;
};
struct WgPipelineLayout {
    ComPtr<ID3D12RootSignature> root;
    ShaderCache::Digest rootDigest{};
    std::vector<int> groups;
    int viewParam[4]{-1, -1, -1, -1}, samplerParam[4]{-1, -1, -1, -1}, dynamicParam[4]{-1, -1, -1, -1};
    UINT special = 0;
};
struct WgUse {
    int buffer = 0, view = 0;
    D3D12_RESOURCE_STATES state{};
};
struct WgGroup {
    int layout = 0;
    UINT views = UINT_MAX, viewCount = 0, samplerCount = 0;
    std::vector<WgUse> uses;
    std::vector<std::pair<Address, UINT>> dynamic;  // base address, kind
    UINT64 serial = UINT64_MAX;
    UINT viewBase = 0, samplerBase = 0;
    // The shared sampler slots in binding order: groups with equal lists
    // share one visible sampler table per command list.
    std::vector<UINT> samplerSlots;
};
struct WgModule {
    std::string source;
    int kind = 0;
    std::unordered_map<std::string, ComPtr<ID3DBlob>> code;
};
struct WgRender {
    ComPtr<ID3D12PipelineState> pso;
    int layout = 0;
    D3D_PRIMITIVE_TOPOLOGY topology = D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST;
    UINT strides[8]{}, buffers = 0;
    std::vector<int> autoGroups;
};
struct WgCompute {
    ComPtr<ID3D12PipelineState> pso;
    int layout = 0;
    std::vector<int> autoGroups;
};
struct WgQuery {
    ComPtr<ID3D12QueryHeap> heap;
    UINT type = 0, count = 0;
};
// A pipeline being made: everything read from the JS-thread maps is copied
// in, so a worker thread can compile and create it while JS goes on.
struct WgJob {
    bool render = true;
    WgRender r;
    WgCompute c;
    D3D12_GRAPHICS_PIPELINE_STATE_DESC graphics{};
    std::vector<D3D12_INPUT_ELEMENT_DESC> elements;
    ComPtr<ID3D12RootSignature> root;
    ShaderCache::Digest rootDigest{};
    struct Stage {
        std::string source, entry;
        int kind = 0;
        const char* profile = "";
        ComPtr<ID3DBlob> code;
    } stages[2];
    UINT stageCount = 0;
    std::atomic<int> state{0};  // 0 waiting or compiling, 1 created, -1 failed (error)
    std::atomic<bool> cancelled{false};
    std::string error;
};
// Buffers up to 4 MiB are placed resources in pooled 64 MiB heaps, one pool
// per heap type: CreateCommittedResource costs ~0.3 ms a call here, a placed
// resource a few microseconds. Freed blocks return once the GPU has passed
// the fence of the list that last could use them. Declared before wgBuffers
// so the heaps outlive the buffers in them.
struct WgBufferPool {
    static constexpr UINT64 block = 64 * 1024, chunkBytes = 64ull << 20, largest = 4ull << 20;
    static constexpr UINT blocks = UINT(chunkBytes / block);
    struct Chunk {
        ComPtr<ID3D12Heap> heap;
        std::vector<BYTE> used, dirty;
        UINT free = blocks;
    };
    std::vector<Chunk> chunks;
};
struct WgPendingFree { UINT64 fence; int pool; UINT chunk, first, blocks; };
WgBufferPool wgBufferPools[3];
std::vector<WgPendingFree> wgPendingFrees;
// Textures up to 16 MiB (single-sampled) are placed resources in pooled
// 128 MiB heaps: pool 1 holds render-target and depth-stencil textures,
// pool 0 the rest (resource heap tier 1 needs the two apart). A small
// committed texture costs about 0.2 ms to create here, a placed one about
// 20 us. Larger textures stay committed: their cost grows with their size
// (mapping the memory), wherever the heap is made, and 512 MiB heaps made
// on a thread during a 4K-image load slowed the main thread's allocations
// and stalled the queue on paging (measured; README). The next heaps of a
// pool are made ahead on a thread (up to two). Memory: a pool holds its
// heaps while any block is used, plus the spares; a heap left empty is
// released while another remains. States: placed
// render targets start in RENDER_TARGET / DEPTH_WRITE, cleared to zero at
// creation (placed targets must be initialized by a clear); other placed
// textures start in COMMON as committed ones do, and blocks reused from a
// freed texture are zero-filled by copies first (WebGPU textures start zeroed).
struct WgTexturePool {
    static constexpr UINT64 block = 64 * 1024, chunkBytes = 128ull << 20, largest = 16ull << 20;
    static constexpr UINT blocks = UINT(chunkBytes / block);
    struct Chunk {
        ComPtr<ID3D12Heap> heap;
        std::vector<BYTE> used, dirty;
        UINT free = blocks;
    };
    std::vector<Chunk> chunks;
    // Heaps made ahead by `maker`, which keeps `ahead` of them while it runs.
    std::mutex lock;
    std::condition_variable ready;
    std::vector<ComPtr<ID3D12Heap>> spares;
    std::thread maker;
    bool making = false;
    UINT ahead = 1;
    UINT64 placed = 0, heapsMade = 0, heapsReleased = 0;
};
WgTexturePool wgTexturePools[2];
// GEA_D3D12_TEXTURES=committed: every texture committed (for comparisons).
bool wgPlacedTextures = true;
std::vector<WgPendingFree> wgTextureFrees;
UINT64 wgCommittedTextures = 0, wgZeroFills = 0, wgTargetClears = 0;
Resource wgZeroBuffer;
std::unordered_map<int, WgBuffer> wgBuffers;
std::unordered_map<int, WgImage> wgTextures;
std::unordered_map<int, WgView> wgViews;
std::unordered_map<int, UINT> wgSamplers;
std::unordered_map<int, std::vector<UINT>> wgSamplerKeys;
std::unordered_map<std::vector<UINT>, WgSamplerSlot, WgSlotsHash> wgSamplerShared;
std::unordered_map<std::vector<UINT>, UINT, WgSlotsHash> wgSamplerTables;
std::unordered_map<int, WgModule> wgModules;
std::unordered_map<int, WgGroupLayout> wgGroupLayouts;
std::unordered_map<int, WgPipelineLayout> wgPipelineLayouts;
std::unordered_map<int, WgGroup> wgGroups;
std::unordered_map<int, WgRender> wgRenders;
std::unordered_map<int, WgCompute> wgComputes;
std::unordered_map<int, WgQuery> wgQueries;
// createRenderPipelineAsync / createComputePipelineAsync: jobs by pipeline
// id (JS thread only) and the worker threads that run them.
std::unordered_map<int, std::shared_ptr<WgJob>> wgJobs;
struct WgWorkers {
    std::mutex lock;
    std::condition_variable wake;
    std::deque<std::shared_ptr<WgJob>> queue;
    std::vector<std::thread> threads;
    bool stop = false;
} wgWork;
// DXIL already made in this process, by the digest of its compile input.
std::mutex wgDxilLock;
std::unordered_map<std::string, ComPtr<ID3DBlob>> wgDxilMemo;
WgPool wgViewHeap, wgSamplerHeap, wgRtvHeap, wgDsvHeap;
UINT64 wgListSerial = 0;
int wgNextInternal = -1;
bool wgReady = false;
// Shader model pipelines compile for: 65, 62 or 60, the highest the device runs.
UINT wgModel = 60;
std::string wgMessage;

// resetList() calls this: every visible-heap copy belongs to one list.
void wgListBegin() {
    ++wgListSerial;
    wgSamplerTables.clear();
}
void wgAttach() {
    if (wgReady) return;
    // Chunk size x chunk limit: CBV/SRV/UAV 65536 x 256 (16M), samplers 2048 x 1024
    // (2M bind-group sampler copies; distinct samplers are shared), RTV and
    // DSV 4096 x 256 (1M each). Chunks are CPU-only heaps made on demand.
    wgViewHeap.create(device.Get(), D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV, 65536, 256, "CBV/SRV/UAV");
    wgSamplerHeap.create(device.Get(), D3D12_DESCRIPTOR_HEAP_TYPE_SAMPLER, 2048, 1024, "sampler");
    wgRtvHeap.create(device.Get(), D3D12_DESCRIPTOR_HEAP_TYPE_RTV, 4096, 256, "render target view");
    wgDsvHeap.create(device.Get(), D3D12_DESCRIPTOR_HEAP_TYPE_DSV, 4096, 256, "depth stencil view");
    D3D12_FEATURE_DATA_SHADER_MODEL model{D3D_SHADER_MODEL_6_6};
    if (FAILED(device->CheckFeatureSupport(D3D12_FEATURE_SHADER_MODEL, &model, sizeof(model)))) model.HighestShaderModel = D3D_SHADER_MODEL_6_0;
    wgModel = model.HighestShaderModel >= D3D_SHADER_MODEL_6_5 ? 65 : model.HighestShaderModel >= D3D_SHADER_MODEL_6_2 ? 62 : 60;
    wgReady = true;
    copyWorkers.start();
    wchar_t mode[16]{};
    GetEnvironmentVariableW(L"GEA_D3D12_TEXTURES", mode, 16);
    wgPlacedTextures = std::wstring(mode) != L"committed";
    // Each texture pool's first heap is made on a thread now, so the first createTexture does not make it.
    if (wgPlacedTextures)
        for (int pool = 0; pool < 2; ++pool) wgMakeHeapsAhead(pool);
    // Upload pages for the start-up image copies, made and touched off the
    // thread while the app loads: one for a 4096x4096 RGBA8 image, four for 2048x2048.
    if (!uploadWarm.joinable()) {
        uploadWarm = std::thread([this] {
            try {
                for (UINT64 capacity : {64 * MiB, 16 * MiB, 16 * MiB, 16 * MiB, 16 * MiB}) {
                    auto page = uploadPage(device.Get(), capacity);
                    std::memset(page.ptr, 0, size_t(capacity));
                    uploadPool.created++;
                    uploadPool.give(std::move(page));
                }
            } catch (...) {} // Pages are then made on demand.
        });
    }
}
template<class T> static T& wgFind(std::unordered_map<int, T>& map, int id, const char* what) {
    auto it = map.find(id);
    if (it == map.end()) throw Error(std::string("Unknown WebGPU ") + what + " " + std::to_string(id));
    return it->second;
}
static bool wgReadState(D3D12_RESOURCE_STATES s) {
    constexpr auto writes = D3D12_RESOURCE_STATE_UNORDERED_ACCESS | D3D12_RESOURCE_STATE_RENDER_TARGET |
        D3D12_RESOURCE_STATE_DEPTH_WRITE | D3D12_RESOURCE_STATE_COPY_DEST | D3D12_RESOURCE_STATE_RESOLVE_DEST |
        D3D12_RESOURCE_STATE_STREAM_OUT;
    return s != D3D12_RESOURCE_STATE_COMMON && !(s & writes);
}
static D3D12_RESOURCE_STATES wgMerge(D3D12_RESOURCE_STATES current, D3D12_RESOURCE_STATES want) {
    return wgReadState(current) && wgReadState(want) ? current | want : want;
}
void wgUse(WgBuffer& b, D3D12_RESOURCE_STATES want) {
    if (b.fixed || (wgReadState(b.state) && (b.state & want) == want)) return;
    want = wgMerge(b.state, want);
    if (b.state == want) return;
    barrier(b.res.Get(), b.state, want);
    b.state = want;
}
std::vector<D3D12_RESOURCE_BARRIER> wgBarriers;
void wgUse(WgImage& t, UINT mip, UINT mips, UINT layer, UINT layers, UINT planes, D3D12_RESOURCE_STATES want) {
    for (UINT p = 0; p < t.planes; ++p) {
        if (!(planes & (1u << p))) continue;
        for (UINT l = layer; l < layer + layers; ++l)
            for (UINT m = mip; m < mip + mips; ++m) {
                const UINT index = t.sub(m, l, p);
                auto& state = t.states.at(index);
                if (state == want || (wgReadState(state) && (state & want) == want)) continue;
                const auto next = wgMerge(state, want);
                D3D12_RESOURCE_BARRIER b{};
                b.Transition = {t.res.Get(), index, state, next};
                wgBarriers.push_back(b);
                state = next;
            }
    }
    if (!wgBarriers.empty()) {
        cmd->ResourceBarrier(UINT(wgBarriers.size()), wgBarriers.data());
        wgBarriers.clear();
    }
}
UINT wgPlanes(const WgView& v) const {
    const auto& t = wgTextures.at(v.texture);
    if (t.planes == 1) return 1;
    return v.aspect == 1 ? 2 : v.aspect == 2 ? 1 : 3;
}
void wgUse(const WgView& v, D3D12_RESOURCE_STATES want) {
    auto& t = wgFind(wgTextures, v.texture, "texture");
    const bool volume = t.dimension == 3;
    wgUse(t, v.baseMip, v.mips, volume ? 0 : v.baseLayer, volume ? 1 : v.layers, wgPlanes(v), want);
}

void wgCreateBuffer(int id, double bytes, UINT usage, bool mappedAtCreation) {
    require(id > 0 && bytes >= 0 && bytes <= double(1ull << 40), "Invalid WebGPU buffer");
    wgRelease(WgBufferKind, id);
    WgBuffer b;
    b.size = UINT64(bytes);
    b.usage = usage;
    // Room for whole 256-byte CBV views and 4-byte raw views at any offset.
    const UINT64 padded = std::max<UINT64>(256, (b.size + 255) & ~255ull);
    D3D12_HEAP_TYPE heap = D3D12_HEAP_TYPE_DEFAULT;
    if (usage & 0x0001) heap = D3D12_HEAP_TYPE_READBACK;        // MAP_READ
    else if (usage & 0x0002) heap = D3D12_HEAP_TYPE_UPLOAD;     // MAP_WRITE
    const auto flags = heap == D3D12_HEAP_TYPE_DEFAULT && (usage & 0x0080) ?
        D3D12_RESOURCE_FLAG_ALLOW_UNORDERED_ACCESS : D3D12_RESOURCE_FLAG_NONE;
    b.state = heap == D3D12_HEAP_TYPE_READBACK ? destination :
        heap == D3D12_HEAP_TYPE_UPLOAD ? D3D12_RESOURCE_STATE_GENERIC_READ : D3D12_RESOURCE_STATE_COMMON;
    b.fixed = heap != D3D12_HEAP_TYPE_DEFAULT;
    bool dirty = false;
    if (!wgPlace(b, padded, heap, flags, dirty)) b.res = buffer(device.Get(), padded, heap, b.state, flags);
    if (b.fixed) {
        void* data = nullptr;
        D3D12_RANGE none{};
        check(b.res->Map(0, heap == D3D12_HEAP_TYPE_READBACK ? nullptr : &none, &data), "Map WebGPU buffer");
        b.mapped = static_cast<BYTE*>(data);
    }
    // WebGPU buffers start zeroed: a fresh heap is, reused blocks are cleared.
    if (dirty) {
        if (b.mapped) std::memset(b.mapped, 0, size_t(padded));
        else {
            open();
            if (!wgZeroBuffer) wgZeroBuffer = buffer(device.Get(), WgBufferPool::largest, D3D12_HEAP_TYPE_DEFAULT, D3D12_RESOURCE_STATE_COMMON);
            wgUse(b, destination);
            cmd->CopyBufferRegion(b.res.Get(), 0, wgZeroBuffer.Get(), 0, padded);
        }
    }
    (void)mappedAtCreation;
    wgBuffers.emplace(id, std::move(b));
}
void wgCollectFrees() {
    if (wgPendingFrees.empty()) return;
    const UINT64 done = fence->GetCompletedValue();
    const auto kept = std::remove_if(wgPendingFrees.begin(), wgPendingFrees.end(), [&](const WgPendingFree& f) {
        if (f.fence > done) return false;
        auto& chunk = wgBufferPools[f.pool].chunks[f.chunk];
        std::fill_n(chunk.used.begin() + f.first, f.blocks, BYTE(0));
        chunk.free += f.blocks;
        return true;
    });
    wgPendingFrees.erase(kept, wgPendingFrees.end());
}
// A placed buffer from the pool for its heap type; false: make it committed.
bool wgPlace(WgBuffer& b, UINT64 bytes, D3D12_HEAP_TYPE heap, D3D12_RESOURCE_FLAGS flags, bool& dirty) {
    if (bytes > WgBufferPool::largest) return false;
    const int pool = heap == D3D12_HEAP_TYPE_UPLOAD ? 1 : heap == D3D12_HEAP_TYPE_READBACK ? 2 : 0;
    auto& p = wgBufferPools[pool];
    const UINT count = UINT((bytes + WgBufferPool::block - 1) / WgBufferPool::block);
    wgCollectFrees();
    for (UINT c = 0; c <= p.chunks.size(); ++c) {
        if (c == p.chunks.size()) {
            D3D12_HEAP_DESC desc{};
            desc.SizeInBytes = WgBufferPool::chunkBytes;
            desc.Properties.Type = heap;
            desc.Properties.CreationNodeMask = desc.Properties.VisibleNodeMask = 1;
            desc.Alignment = D3D12_DEFAULT_RESOURCE_PLACEMENT_ALIGNMENT;
            desc.Flags = D3D12_HEAP_FLAG_ALLOW_ONLY_BUFFERS;
            WgBufferPool::Chunk chunk;
            if (FAILED(device->CreateHeap(&desc, IID_PPV_ARGS(&chunk.heap)))) return false;
            chunk.used.assign(WgBufferPool::blocks, 0);
            chunk.dirty.assign(WgBufferPool::blocks, 0);
            p.chunks.push_back(std::move(chunk));
        }
        auto& k = p.chunks[c];
        if (k.free < count) continue;
        UINT run = 0, first = 0;
        for (UINT i = 0; i < WgBufferPool::blocks && run < count; ++i) {
            if (k.used[i]) { run = 0; continue; }
            if (!run) first = i;
            ++run;
        }
        if (run < count) continue;
        D3D12_RESOURCE_DESC desc{};
        desc.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
        desc.Width = bytes;
        desc.Height = desc.DepthOrArraySize = desc.MipLevels = 1;
        desc.SampleDesc.Count = 1;
        desc.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
        desc.Flags = flags;
        if (FAILED(device->CreatePlacedResource(k.heap.Get(), UINT64(first) * WgBufferPool::block, &desc, b.state,
                nullptr, IID_PPV_ARGS(&b.res)))) return false;
        dirty = std::find(k.dirty.begin() + first, k.dirty.begin() + first + count, BYTE(1)) != k.dirty.begin() + first + count;
        std::fill_n(k.used.begin() + first, count, BYTE(1));
        std::fill_n(k.dirty.begin() + first, count, BYTE(1));
        k.free -= count;
        b.pool = pool;
        b.chunk = c;
        b.first = first;
        b.blocks = count;
        return true;
    }
    return false;
}
void wgWriteBuffer(int id, double offset, const BYTE* data, double bytes) {
    auto& b = wgFind(wgBuffers, id, "buffer");
    require(offset >= 0 && bytes >= 0 && UINT64(offset) + UINT64(bytes) <= b.size, "writeBuffer range outside buffer");
    if (!bytes) return;
    if (b.mapped && b.state == D3D12_RESOURCE_STATE_GENERIC_READ) {
        // Upload heap: the caller has waited for every reader before mapping.
        std::memcpy(b.mapped + UINT64(offset), data, size_t(bytes));
        return;
    }
    require(!b.fixed, "writeBuffer target cannot be a mappable readback buffer");
    auto slice = stage(UINT64(bytes), 4);
    std::memcpy(slice.data, data, size_t(bytes));
    wgUse(b, destination);
    cmd->CopyBufferRegion(b.res.Get(), UINT64(offset), slice.resource, slice.offset, UINT64(bytes));
}

ComPtr<ID3D12Heap> wgMakeTextureHeap(int pool) {
    D3D12_HEAP_DESC desc{};
    desc.SizeInBytes = WgTexturePool::chunkBytes;
    desc.Properties.Type = D3D12_HEAP_TYPE_DEFAULT;
    desc.Properties.CreationNodeMask = desc.Properties.VisibleNodeMask = 1;
    desc.Alignment = D3D12_DEFAULT_RESOURCE_PLACEMENT_ALIGNMENT;
    desc.Flags = pool ? D3D12_HEAP_FLAG_ALLOW_ONLY_RT_DS_TEXTURES : D3D12_HEAP_FLAG_ALLOW_ONLY_NON_RT_DS_TEXTURES;
    ComPtr<ID3D12Heap> heap;
    if (FAILED(device->CreateHeap(&desc, IID_PPV_ARGS(&heap)))) heap.Reset();
    return heap;
}
// Starts the pool's maker thread, which makes heaps until `ahead` are spare.
void wgMakeHeapsAhead(int pool) {
    auto& p = wgTexturePools[pool];
    {
        std::lock_guard hold(p.lock);
        if (p.making || p.spares.size() >= p.ahead) return;
        p.making = true;
    }
    if (p.maker.joinable()) p.maker.join();
    p.maker = std::thread([this, pool] {
        auto& q = wgTexturePools[pool];
        for (;;) {
            {
                std::lock_guard hold(q.lock);
                if (q.spares.size() >= q.ahead) break;
            }
            auto heap = wgMakeTextureHeap(pool);
            std::lock_guard hold(q.lock);
            if (!heap) break;
            q.spares.push_back(std::move(heap));
            q.ready.notify_all();
        }
        std::lock_guard hold(q.lock);
        q.making = false;
        q.ready.notify_all();
    });
}
// A heap for a pool: one made ahead (waiting for the maker when it is on
// one), else one made now. Each heap a pool grows by asks for one more
// ahead, up to two, since a load that has grown the pool keeps growing it.
ComPtr<ID3D12Heap> wgTakeTextureHeap(int pool) {
    auto& p = wgTexturePools[pool];
    ComPtr<ID3D12Heap> heap;
    {
        GEA_STEP("native.textureHeapWait")
        std::unique_lock hold(p.lock);
        p.ready.wait(hold, [&] { return !p.spares.empty() || !p.making; });
        if (!p.spares.empty()) {
            heap = std::move(p.spares.back());
            p.spares.pop_back();
        }
        p.ahead = std::min(2u, p.ahead + 1);
    }
    if (!heap) {
        GEA_STEP("native.textureHeap")
        heap = wgMakeTextureHeap(pool);
    }
    if (!heap) return heap;
    p.heapsMade++;
    wgMakeHeapsAhead(pool);
    return heap;
}
void wgStopHeapMakers() {
    for (auto& p : wgTexturePools) {
        {
            std::lock_guard hold(p.lock);
            p.ahead = 0;
        }
        if (p.maker.joinable()) p.maker.join();
        p.spares.clear();
    }
}
void wgCollectTextureFrees() {
    if (wgTextureFrees.empty()) return;
    const UINT64 done = fence->GetCompletedValue();
    const auto kept = std::remove_if(wgTextureFrees.begin(), wgTextureFrees.end(), [&](const WgPendingFree& f) {
        if (f.fence > done) return false;
        auto& p = wgTexturePools[f.pool];
        auto& chunk = p.chunks[f.chunk];
        std::fill_n(chunk.used.begin() + f.first, f.blocks, BYTE(0));
        chunk.free += f.blocks;
        if (chunk.free == WgTexturePool::blocks) {
            // An empty heap goes back to the system while the pool keeps another.
            size_t heaps = 0;
            for (const auto& c : p.chunks) heaps += c.heap ? 1 : 0;
            if (heaps > 1) {
                chunk.heap.Reset();
                std::fill(chunk.dirty.begin(), chunk.dirty.end(), BYTE(0));
                p.heapsReleased++;
            }
        }
        return true;
    });
    wgTextureFrees.erase(kept, wgTextureFrees.end());
}
// A placed texture from the pool; false: make it committed.
bool wgPlaceTexture(WgImage& t, const D3D12_RESOURCE_DESC& desc, int pool, D3D12_RESOURCE_STATES state, bool& dirty) {
    const auto info = device->GetResourceAllocationInfo(0, 1, &desc);
    if (info.SizeInBytes == UINT64_MAX || info.SizeInBytes > WgTexturePool::largest ||
        info.Alignment > WgTexturePool::block) return false;
    auto& p = wgTexturePools[pool];
    const UINT count = UINT((info.SizeInBytes + WgTexturePool::block - 1) / WgTexturePool::block);
    wgCollectTextureFrees();
    auto fit = [&](WgTexturePool::Chunk& k, UINT& first) {
        if (!k.heap || k.free < count) return false;
        UINT run = 0;
        for (UINT i = 0; i < WgTexturePool::blocks && run < count; ++i) {
            if (k.used[i]) {
                run = 0;
                continue;
            }
            if (!run) first = i;
            ++run;
        }
        return run == count;
    };
    UINT c = 0, first = 0;
    while (c < p.chunks.size() && !fit(p.chunks[c], first)) ++c;
    if (c == p.chunks.size()) {
        // No room: a released slot gets a heap again, else a new chunk.
        c = 0;
        while (c < p.chunks.size() && p.chunks[c].heap) ++c;
        auto heap = wgTakeTextureHeap(pool);
        if (!heap) return false;
        if (c == p.chunks.size()) p.chunks.emplace_back();
        auto& k = p.chunks[c];
        k.heap = std::move(heap);
        k.used.assign(WgTexturePool::blocks, 0);
        k.dirty.assign(WgTexturePool::blocks, 0);
        k.free = WgTexturePool::blocks;
        first = 0;
    }
    auto& k = p.chunks[c];
    if (FAILED(device->CreatePlacedResource(k.heap.Get(), UINT64(first) * WgTexturePool::block, &desc, state, nullptr,
            IID_PPV_ARGS(&t.res)))) return false;
    dirty = std::find(k.dirty.begin() + first, k.dirty.begin() + first + count, BYTE(1)) != k.dirty.begin() + first + count;
    std::fill_n(k.used.begin() + first, count, BYTE(1));
    std::fill_n(k.dirty.begin() + first, count, BYTE(1));
    k.free -= count;
    t.pool = pool;
    t.chunk = c;
    t.first = first;
    t.blocks = count;
    p.placed++;
    return true;
}
// A placed render target or depth texture: every subresource cleared to zero.
void wgClearTarget(WgImage& t, bool depth) {
    open();
    auto& heap = depth ? wgDsvHeap : wgRtvHeap;
    const UINT at = heap.take(1);
    const auto handle = heap.cpu(at);
    const float zero[4]{};
    for (UINT m = 0; m < t.levels; ++m) {
        const UINT slices = t.dimension == 3 ? 1 : t.layers();
        for (UINT l = 0; l < slices; ++l) {
            if (depth) {
                D3D12_DEPTH_STENCIL_VIEW_DESC v{};
                v.Format = t.format;
                v.ViewDimension = D3D12_DSV_DIMENSION_TEXTURE2DARRAY;
                v.Texture2DArray = {m, l, 1};
                device->CreateDepthStencilView(t.res.Get(), &v, handle);
                cmd->ClearDepthStencilView(handle, D3D12_CLEAR_FLAG_DEPTH | (t.planes == 2 ? D3D12_CLEAR_FLAG_STENCIL : D3D12_CLEAR_FLAGS(0)),
                    0.0f, 0, 0, nullptr);
            } else {
                D3D12_RENDER_TARGET_VIEW_DESC v{};
                v.Format = t.format;
                if (t.dimension == 3) {
                    v.ViewDimension = D3D12_RTV_DIMENSION_TEXTURE3D;
                    v.Texture3D = {m, 0, UINT(-1)};
                } else {
                    v.ViewDimension = D3D12_RTV_DIMENSION_TEXTURE2DARRAY;
                    v.Texture2DArray = {m, l, 1, 0};
                }
                device->CreateRenderTargetView(t.res.Get(), &v, handle);
                cmd->ClearRenderTargetView(handle, zero, 0, nullptr);
            }
        }
    }
    heap.give(at, 1);
    wgTargetClears++;
}
// A placed texture on blocks a freed texture used: zero bytes copied into
// every subresource, in bands of the 4 MiB zero buffer.
void wgZeroTexture(WgImage& t) {
    open();
    if (!wgZeroBuffer) wgZeroBuffer = buffer(device.Get(), WgBufferPool::largest, D3D12_HEAP_TYPE_DEFAULT, D3D12_RESOURCE_STATE_COMMON);
    const auto desc = t.res->GetDesc();
    const UINT subs = t.levels * t.layers();
    std::vector<D3D12_PLACED_SUBRESOURCE_FOOTPRINT> f(subs);
    std::vector<UINT> rows(subs);
    device->GetCopyableFootprints(&desc, 0, subs, 0, f.data(), rows.data(), nullptr, nullptr);
    const bool compressed = (desc.Format >= DXGI_FORMAT_BC1_TYPELESS && desc.Format <= DXGI_FORMAT_BC5_SNORM) ||
        (desc.Format >= DXGI_FORMAT_BC6H_TYPELESS && desc.Format <= DXGI_FORMAT_BC7_UNORM_SRGB);
    const UINT blockH = compressed ? 4 : 1;
    wgUse(t, 0, t.levels, 0, t.layers(), 1, destination);
    for (UINT s = 0; s < subs; ++s) {
        const auto& fp = f[s].Footprint;
        const UINT band = std::max(1u, UINT(WgBufferPool::largest / fp.RowPitch));
        for (UINT z = 0; z < fp.Depth; ++z)
            for (UINT y = 0; y < rows[s]; y += band) {
                const UINT n = std::min(band, rows[s] - y);
                D3D12_TEXTURE_COPY_LOCATION src{wgZeroBuffer.Get(), D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT};
                src.PlacedFootprint = {0, {fp.Format, fp.Width, std::min(n * blockH, fp.Height - y * blockH), 1, fp.RowPitch}};
                D3D12_TEXTURE_COPY_LOCATION dst{t.res.Get(), D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX};
                dst.SubresourceIndex = s;
                cmd->CopyTextureRegion(&dst, 0, y * blockH, z, &src, nullptr);
            }
    }
    wgZeroFills++;
}
// Staging for queue uploads. A list holding 96 MiB of staging is closed and a
// new context opened, instead of the synchronous flush stage() does: the list
// may still be waiting for its row copies, and the thread goes on.
Slice wgStage(UINT64 size) {
    open();
    if (active->staging.bytes >= 96 * MiB) {
        finishList();
        open();
    }
    return active->staging.reserve(device.Get(), size, D3D12_TEXTURE_DATA_PLACEMENT_ALIGNMENT);
}
// u32 [dimension, format, resourceFormat, width, height, depthOrLayers, mips, samples, usage, planes]
void wgCreateTexture(int id, const UINT* d) {
    require(id && d, "Invalid WebGPU texture");
    wgRelease(WgTextureKind, id);
    WgImage t;
    t.dimension = d[0];
    t.format = DXGI_FORMAT(d[1]);
    const auto resourceFormat = DXGI_FORMAT(d[2] ? d[2] : d[1]);
    t.width = d[3];
    t.height = d[4];
    t.depth = d[5];
    t.levels = d[6];
    t.samples = d[7];
    t.usage = d[8];
    t.planes = d[9] == 3 ? 2 : 1;
    require(t.width && t.height && t.depth && t.levels && t.samples, "Invalid WebGPU texture size");
    D3D12_RESOURCE_DESC desc{};
    desc.Dimension = t.dimension == 1 ? D3D12_RESOURCE_DIMENSION_TEXTURE1D :
        t.dimension == 3 ? D3D12_RESOURCE_DIMENSION_TEXTURE3D : D3D12_RESOURCE_DIMENSION_TEXTURE2D;
    desc.Width = t.width;
    desc.Height = t.height;
    desc.DepthOrArraySize = UINT16(t.depth);
    desc.MipLevels = UINT16(t.levels);
    desc.Format = resourceFormat;
    desc.SampleDesc.Count = t.samples;
    const bool depth = d[9] != 0;
    if (t.usage & 0x10) desc.Flags |= depth ? D3D12_RESOURCE_FLAG_ALLOW_DEPTH_STENCIL : D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET;
    if (t.usage & 0x08) desc.Flags |= D3D12_RESOURCE_FLAG_ALLOW_UNORDERED_ACCESS;
    const bool target = (t.usage & 0x10) != 0;
    const auto initial = !target ? D3D12_RESOURCE_STATE_COMMON : depth ? D3D12_RESOURCE_STATE_DEPTH_WRITE : renderable;
    bool dirty = false;
    // Depth formats copy whole subresources only, so a non-target depth texture stays committed (no banded zero fill).
    const bool placed = wgPlacedTextures && t.samples == 1 && (target || !depth) && wgPlaceTexture(t, desc, target ? 1 : 0, initial, dirty);
    if (!placed) {
        t.res = allocate(device.Get(), D3D12_HEAP_TYPE_DEFAULT, desc, D3D12_RESOURCE_STATE_COMMON);
        wgCommittedTextures++;
    }
    t.states.assign(size_t(t.levels) * t.layers() * t.planes, placed ? initial : D3D12_RESOURCE_STATE_COMMON);
    if (placed && target) wgClearTarget(t, depth);
    else if (placed && dirty) wgZeroTexture(t);
    wgTextures.emplace(id, std::move(t));
}
// u32 [texture, format, dimension, baseMip, mips, baseLayer, layers, aspect, rtvFormat, dsvFormat, uavFormat]
// dimension: 1 1d, 2 2d, 3 2d-array, 4 cube, 5 cube-array, 6 3d
void wgCreateView(int id, int texture, const UINT* d) {
    require(id && d, "Invalid WebGPU texture view");
    wgRelease(WgViewKind, id);
    auto& t = wgFind(wgTextures, texture, "texture");
    WgView v;
    v.texture = texture;
    v.format = DXGI_FORMAT(d[0]);
    v.dimension = d[1];
    v.baseMip = d[2];
    v.mips = d[3];
    v.baseLayer = d[4];
    v.layers = d[5];
    v.aspect = d[6];
    v.rtvFormat = DXGI_FORMAT(d[7]);
    v.dsvFormat = DXGI_FORMAT(d[8]);
    v.uavFormat = DXGI_FORMAT(d[9]);
    require(v.baseMip + v.mips <= t.levels && v.mips, "Texture view mip range outside texture");
    const bool ms = t.samples > 1;
    if ((t.usage & 0x04) && v.format) {
        D3D12_SHADER_RESOURCE_VIEW_DESC s{};
        s.Format = v.format;
        s.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
        if (v.aspect == 1 && t.planes == 2) {
            s.Shader4ComponentMapping = D3D12_ENCODE_SHADER_4_COMPONENT_MAPPING(1, 1, 1, 1);
        }
        const UINT plane = v.aspect == 1 && t.planes == 2 ? 1 : 0;
        switch (v.dimension) {
            case 1:
                s.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE1D;
                s.Texture1D = {v.baseMip, v.mips, 0};
                break;
            case 2:
                if (ms) {
                    s.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2DMS;
                } else if (t.depth > 1 || v.baseLayer) {
                    s.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2DARRAY;
                    s.Texture2DArray = {v.baseMip, v.mips, v.baseLayer, 1, plane, 0};
                } else {
                    s.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2D;
                    s.Texture2D = {v.baseMip, v.mips, plane, 0};
                }
                break;
            case 3:
                if (ms) {
                    s.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2DMSARRAY;
                    s.Texture2DMSArray = {v.baseLayer, v.layers};
                } else {
                    s.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2DARRAY;
                    s.Texture2DArray = {v.baseMip, v.mips, v.baseLayer, v.layers, plane, 0};
                }
                break;
            case 4:
                if (v.baseLayer) {
                    s.ViewDimension = D3D12_SRV_DIMENSION_TEXTURECUBEARRAY;
                    s.TextureCubeArray = {v.baseMip, v.mips, v.baseLayer, 1, 0};
                } else {
                    s.ViewDimension = D3D12_SRV_DIMENSION_TEXTURECUBE;
                    s.TextureCube = {v.baseMip, v.mips, 0};
                }
                break;
            case 5:
                s.ViewDimension = D3D12_SRV_DIMENSION_TEXTURECUBEARRAY;
                s.TextureCubeArray = {v.baseMip, v.mips, v.baseLayer, v.layers / 6, 0};
                break;
            case 6:
                s.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE3D;
                s.Texture3D = {v.baseMip, v.mips, 0};
                break;
            default: throw Error("Invalid texture view dimension");
        }
        v.srv = wgViewHeap.take(1);
        device->CreateShaderResourceView(t.res.Get(), &s, wgViewHeap.cpu(v.srv));
    }
    if ((t.usage & 0x08) && v.uavFormat) {
        D3D12_UNORDERED_ACCESS_VIEW_DESC u{};
        u.Format = v.uavFormat;
        switch (v.dimension) {
            case 1: u.ViewDimension = D3D12_UAV_DIMENSION_TEXTURE1D; u.Texture1D = {v.baseMip}; break;
            case 2:
                if (t.depth > 1 || v.baseLayer) {
                    u.ViewDimension = D3D12_UAV_DIMENSION_TEXTURE2DARRAY;
                    u.Texture2DArray = {v.baseMip, v.baseLayer, 1, 0};
                } else {
                    u.ViewDimension = D3D12_UAV_DIMENSION_TEXTURE2D;
                    u.Texture2D = {v.baseMip, 0};
                }
                break;
            case 6:
                u.ViewDimension = D3D12_UAV_DIMENSION_TEXTURE3D;
                u.Texture3D = {v.baseMip, 0, UINT(-1)};
                break;
            default:
                u.ViewDimension = D3D12_UAV_DIMENSION_TEXTURE2DARRAY;
                u.Texture2DArray = {v.baseMip, v.baseLayer, v.layers, 0};
        }
        v.uav = wgViewHeap.take(1);
        device->CreateUnorderedAccessView(t.res.Get(), nullptr, &u, wgViewHeap.cpu(v.uav));
    }
    if ((t.usage & 0x10) && v.rtvFormat) {
        D3D12_RENDER_TARGET_VIEW_DESC r{};
        r.Format = v.rtvFormat;
        if (t.dimension == 3) {
            r.ViewDimension = D3D12_RTV_DIMENSION_TEXTURE3D;
            r.Texture3D = {v.baseMip, v.baseLayer, v.layers};
        } else if (ms) {
            r.ViewDimension = D3D12_RTV_DIMENSION_TEXTURE2DMSARRAY;
            r.Texture2DMSArray = {v.baseLayer, v.layers};
        } else {
            r.ViewDimension = D3D12_RTV_DIMENSION_TEXTURE2DARRAY;
            r.Texture2DArray = {v.baseMip, v.baseLayer, v.layers, 0};
        }
        v.rtv = wgRtvHeap.take(1);
        device->CreateRenderTargetView(t.res.Get(), &r, wgRtvHeap.cpu(v.rtv));
    }
    if ((t.usage & 0x10) && v.dsvFormat) {
        // Four variants: writable, depth read-only, stencil read-only, both.
        for (UINT flags = 0; flags < 4; ++flags) {
            D3D12_DEPTH_STENCIL_VIEW_DESC s{};
            s.Format = v.dsvFormat;
            s.Flags = D3D12_DSV_FLAGS(flags);
            if (ms) {
                s.ViewDimension = D3D12_DSV_DIMENSION_TEXTURE2DMSARRAY;
                s.Texture2DMSArray = {v.baseLayer, v.layers};
            } else {
                s.ViewDimension = D3D12_DSV_DIMENSION_TEXTURE2DARRAY;
                s.Texture2DArray = {v.baseMip, v.baseLayer, v.layers};
            }
            if (t.planes == 1 && (flags & D3D12_DSV_FLAG_READ_ONLY_STENCIL)) s.Flags &= ~D3D12_DSV_FLAG_READ_ONLY_STENCIL;
            v.dsv[flags] = wgDsvHeap.take(1);
            device->CreateDepthStencilView(t.res.Get(), &s, wgDsvHeap.cpu(v.dsv[flags]));
        }
    }
    wgViews.emplace(id, v);
}
// u32 [addressU, addressV, addressW, mag, min, mipmap, compare, anisotropy, lodMinBits, lodMaxBits]
void wgCreateSampler(int id, const UINT* d) {
    wgRelease(WgSamplerKind, id);
    D3D12_SAMPLER_DESC s{};
    const D3D12_TEXTURE_ADDRESS_MODE modes[]{D3D12_TEXTURE_ADDRESS_MODE_CLAMP, D3D12_TEXTURE_ADDRESS_MODE_WRAP,
        D3D12_TEXTURE_ADDRESS_MODE_MIRROR};
    s.AddressU = modes[d[0] % 3];
    s.AddressV = modes[d[1] % 3];
    s.AddressW = modes[d[2] % 3];
    const UINT bits = (d[5] ? 1 : 0) | (d[3] ? 4 : 0) | (d[4] ? 16 : 0);
    s.MaxAnisotropy = std::clamp(d[7], 1u, 16u);
    s.Filter = D3D12_FILTER((s.MaxAnisotropy > 1 ? 0x55 : bits) | (d[6] ? 0x80 : 0));
    s.ComparisonFunc = d[6] ? D3D12_COMPARISON_FUNC(d[6]) : D3D12_COMPARISON_FUNC_NEVER;
    std::memcpy(&s.MinLOD, d + 8, 4);
    std::memcpy(&s.MaxLOD, d + 9, 4);
    std::vector<UINT> key(d, d + 10);
    auto& shared = wgSamplerShared[key];
    if (shared.slot == UINT_MAX) {
        try {
            shared.slot = wgSamplerHeap.take(1);
        } catch (...) {
            wgSamplerShared.erase(key);
            throw;
        }
        device->CreateSampler(&s, wgSamplerHeap.cpu(shared.slot));
    }
    ++shared.refs;
    wgSamplers.emplace(id, shared.slot);
    wgSamplerKeys.emplace(id, std::move(key));
}

// HLSL is compiled per entry point and stage. WGSL arrives as HLSL from
// the WGSL front end; the private hint path supplies HLSL directly.
// Thread-safe: async pipelines compile on workers with their own DXC.
ComPtr<ID3DBlob> wgDxc(IDxcCompiler3* dxc, const std::string& source, int kind, const std::string& entry,
                       const char* profile) {
    DxcBuffer input{source.data(), source.size(), DXC_CP_UTF8};
    const std::wstring wideProfile(profile, profile + std::strlen(profile)), wideEntry(entry.begin(), entry.end());
    // naga writes HLSL 2018 (vector && / || in its ray query guards); hints are HLSL 2021.
    std::vector<LPCWSTR> args{L"-T", wideProfile.c_str(), L"-HV", kind == 2 ? L"2018" : L"2021", L"-O3", L"-Wno-parentheses-equality",
        L"-Wno-conversion"};
    // WGSL f16 is HLSL half: real 16-bit types from shader model 6.2.
    if (kind == 2 && wgModel >= 62) args.push_back(L"-enable-16bit-types");
    // An empty entry compiles the module as a library: a syntax and type check.
    if (!entry.empty()) {
        args.push_back(L"-E");
        args.push_back(wideEntry.c_str());
    }
    ComPtr<IDxcResult> result;
    check(dxc->Compile(&input, args.data(), UINT(args.size()), nullptr, IID_PPV_ARGS(&result)), "DXC compile");
    HRESULT status;
    check(result->GetStatus(&status), "DXC status");
    if (FAILED(status)) {
        ComPtr<IDxcBlobUtf8> errors;
        if (SUCCEEDED(result->GetOutput(DXC_OUT_ERRORS, IID_PPV_ARGS(&errors), nullptr)) && errors &&
            errors->GetStringLength())
            throw Error(entry.empty() ? std::string(errors->GetStringPointer()) :
                std::string("Shader entry point ") + entry + ": " + errors->GetStringPointer());
        check(status, "DXC HLSL compilation");
    }
    ComPtr<IDxcBlob> object;
    check(result->GetOutput(DXC_OUT_OBJECT, IID_PPV_ARGS(&object), nullptr), "Read DXIL");
    ComPtr<ID3DBlob> blob;
    check(D3DCreateBlob(object->GetBufferSize(), &blob), "Allocate DXIL");
    std::memcpy(blob->GetBufferPointer(), object->GetBufferPointer(), object->GetBufferSize());
    return blob;
}
// DXIL by content: this process's earlier results, then the disk cache
// (the key covers the HLSL, entry, profile, module kind, shader model and
// the DXC build), then DXC.
ComPtr<ID3DBlob> wgDxil(IDxcCompiler3* dxc, const std::string& source, int kind, const std::string& entry,
                        const char* profile) {
    std::string input = std::to_string(kind) + '|' + std::to_string(wgModel) + '|' + profile + '|' + entry + '|';
    input += source;
    ShaderCache::Digest digest{};
    require(ShaderCache::digest(input.data(), input.size(), digest), "Hash a shader");
    const std::string memo(reinterpret_cast<const char*>(digest.data()), digest.size());
    {
        std::lock_guard lock(wgDxilLock);
        auto it = wgDxilMemo.find(memo);
        if (it != wgDxilMemo.end()) return it->second;
    }
    ShaderCache::Digest key{};
    const bool keyed = cache.blobKey("wgdxil", input, key);
    ComPtr<ID3DBlob> blob;
    if (keyed) {
        const auto start = ShaderCache::nowUs();
        blob = cache.loadBlob(key, "wgdxil");
        if (blob && (blob->GetBufferSize() < 4 || std::memcmp(blob->GetBufferPointer(), "DXBC", 4))) {
            ++cache.stats.corrupt;
            blob.Reset();
        }
        if (blob) {
            ++cache.stats.dxilHits;
            cache.stats.loadUs += ShaderCache::nowUs() - start;
        }
    }
    if (!blob) {
        const auto start = ShaderCache::nowUs();
        blob = wgDxc(dxc, source, kind, entry, profile);
        cache.stats.compileUs += ShaderCache::nowUs() - start;
        ++cache.stats.dxilMisses;
        if (keyed) cache.saveBlob(key, "wgdxil", blob->GetBufferPointer(), blob->GetBufferSize());
    }
    std::lock_guard lock(wgDxilLock);
    if (wgDxilMemo.size() >= 4096) wgDxilMemo.clear();
    return wgDxilMemo.emplace(memo, blob).first->second;
}
ComPtr<ID3DBlob> wgCompile(WgModule& m, const std::string& entry, const char* profile) {
    const std::string key = entry + '|' + profile;
    auto it = m.code.find(key);
    if (it != m.code.end()) return it->second;
    require(toolchain.compiler != nullptr, "WebGPU shaders need DXC (dxcompiler.dll and dxil.dll beside gea-d3d12.dll)");
    auto blob = wgDxil(toolchain.compiler.Get(), m.source, m.kind, entry, profile);
    m.code.emplace(key, blob);
    return blob;
}
void wgCreateModule(int id, const char* source, int kind) {
    require(id > 0 && source, "Invalid shader module");
    // 1: HLSL hint, checked now as a library. 2: HLSL from the WGSL front end, already validated.
    require(kind == 1 || kind == 2, "Shader modules arrive as HLSL: from gea-wgsl.dll or the gea hlsl hint");
    wgRelease(WgModuleKind, id);
    WgModule m;
    m.source = source;
    m.kind = kind;
    if (kind == 1) wgCompile(m, "", rayCommands ? "lib_6_5" : "lib_6_3");
    wgModules.emplace(id, std::move(m));
}

// u32 per entry [binding, visibility, kind, dynamic, dimension, multisampled]
void wgCreateGroupLayout(int id, const UINT* d, int count) {
    wgRelease(WgGroupLayoutKind, id);
    WgGroupLayout l;
    for (int i = 0; i < count; ++i) {
        const UINT* e = d + i * 6;
        WgEntry entry{e[0], e[1], e[2], e[3], e[4], e[5]};
        require(entry.kind >= WgUniform && entry.kind <= WgAccelerationStructure, "Invalid bind group layout entry");
        if (entry.dynamic) {
            require(entry.kind <= WgReadOnlyStorage, "Only buffers can have dynamic offsets");
            l.dynamics++;
        } else if (entry.kind == WgSampler || entry.kind == WgComparisonSampler) l.samplers++;
        else l.views++;
        l.entries.push_back(entry);
    }
    std::sort(l.entries.begin(), l.entries.end(), [](const WgEntry& a, const WgEntry& b) { return a.binding < b.binding; });
    for (size_t i = 1; i < l.entries.size(); ++i)
        require(l.entries[i].binding != l.entries[i - 1].binding, "Duplicate binding in bind group layout");
    wgGroupLayouts.emplace(id, std::move(l));
}
static D3D12_DESCRIPTOR_RANGE_TYPE wgRange(UINT kind) {
    switch (kind) {
        case WgUniform: return D3D12_DESCRIPTOR_RANGE_TYPE_CBV;
        // naga declares every storage texture as an RWTexture, read-only ones too.
        case WgStorage: case WgStorageTexture: case WgReadOnlyStorageTexture: return D3D12_DESCRIPTOR_RANGE_TYPE_UAV;
        case WgSampler: case WgComparisonSampler: return D3D12_DESCRIPTOR_RANGE_TYPE_SAMPLER;
        default: return D3D12_DESCRIPTOR_RANGE_TYPE_SRV;
    }
}
// Per group: a CBV/SRV/UAV table, a sampler table and one root descriptor
// per dynamic-offset buffer; then three special root constants.
void wgCreatePipelineLayout(int id, const int* groups, int count) {
    require(count >= 0 && count <= 4, "At most four bind groups");
    wgRelease(WgPipelineLayoutKind, id);
    WgPipelineLayout p;
    std::vector<D3D12_ROOT_PARAMETER> params;
    std::vector<std::vector<D3D12_DESCRIPTOR_RANGE>> ranges(size_t(count) * 2);
    for (int g = 0; g < count; ++g) {
        p.groups.push_back(groups[g]);
        if (!groups[g]) continue;
        const auto& l = wgFind(wgGroupLayouts, groups[g], "bind group layout");
        UINT views = 0, samplers = 0;
        auto& viewRanges = ranges[g * 2];
        auto& samplerRanges = ranges[g * 2 + 1];
        for (const auto& e : l.entries) {
            if (e.dynamic) continue;
            const auto type = wgRange(e.kind);
            const bool sampler = type == D3D12_DESCRIPTOR_RANGE_TYPE_SAMPLER;
            (sampler ? samplerRanges : viewRanges).push_back({type, 1, e.binding, UINT(g), sampler ? samplers++ : views++});
        }
        if (views) {
            p.viewParam[g] = int(params.size());
            D3D12_ROOT_PARAMETER param{};
            param.ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
            param.DescriptorTable = {UINT(viewRanges.size()), viewRanges.data()};
            params.push_back(param);
        }
        if (samplers) {
            p.samplerParam[g] = int(params.size());
            D3D12_ROOT_PARAMETER param{};
            param.ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
            param.DescriptorTable = {UINT(samplerRanges.size()), samplerRanges.data()};
            params.push_back(param);
        }
        if (l.dynamics) p.dynamicParam[g] = int(params.size());
        for (const auto& e : l.entries) {
            if (!e.dynamic) continue;
            D3D12_ROOT_PARAMETER param{};
            param.ParameterType = e.kind == WgUniform ? D3D12_ROOT_PARAMETER_TYPE_CBV :
                e.kind == WgStorage ? D3D12_ROOT_PARAMETER_TYPE_UAV : D3D12_ROOT_PARAMETER_TYPE_SRV;
            param.Descriptor = {e.binding, UINT(g)};
            params.push_back(param);
        }
    }
    p.special = UINT(params.size());
    D3D12_ROOT_PARAMETER special{};
    special.ParameterType = D3D12_ROOT_PARAMETER_TYPE_32BIT_CONSTANTS;
    special.Constants = {0, wgSpecialSpace, 3};
    params.push_back(special);
    D3D12_ROOT_SIGNATURE_DESC desc{UINT(params.size()), params.data(), 0, nullptr,
        D3D12_ROOT_SIGNATURE_FLAG_ALLOW_INPUT_ASSEMBLER_INPUT_LAYOUT};
    ComPtr<ID3DBlob> blob, errors;
    const HRESULT result = D3D12SerializeRootSignature(&desc, D3D_ROOT_SIGNATURE_VERSION_1, &blob, &errors);
    if (FAILED(result) && errors) throw Error(static_cast<const char*>(errors->GetBufferPointer()));
    check(result, "Serialize WebGPU root signature");
    check(device->CreateRootSignature(0, blob->GetBufferPointer(), blob->GetBufferSize(), IID_PPV_ARGS(&p.root)),
        "CreateRootSignature");
    ShaderCache::digest(blob->GetBufferPointer(), blob->GetBufferSize(), p.rootDigest);
    wgPipelineLayouts.emplace(id, std::move(p));
}
// u32 per entry [binding, resource, offsetLo, offsetHi, sizeLo, sizeHi]; size ~0 = rest of buffer.
#include "webgpu-ray.inl"
void wgCreateGroup(int id, int layout, const UINT* d, int count) {
    wgRelease(WgGroupKind, id);
    const auto& l = wgFind(wgGroupLayouts, layout, "bind group layout");
    require(size_t(count) == l.entries.size(), "Bind group entry count does not match its layout");
    WgGroup g;
    g.layout = layout;
    g.viewCount = l.views;
    g.samplerCount = l.samplers;
    // Views are copied into the group's own range; samplers are not: the
    // group lists the shared sampler slots, copied to the visible heap once
    // per distinct list and command list.
    g.views = wgViewHeap.take(l.views);
    UINT view = 0;
    try {
    for (const auto& e : l.entries) {
        const UINT* r = nullptr;
        for (int i = 0; i < count; ++i) if (d[i * 6] == e.binding) r = d + i * 6;
        require(r != nullptr, "Bind group is missing a binding of its layout");
        const int resource = int(r[1]);
        const UINT64 offset = r[2] | (UINT64(r[3]) << 32), requested = r[4] | (UINT64(r[5]) << 32);
        switch (e.kind) {
            case WgUniform: case WgStorage: case WgReadOnlyStorage: {
                auto& b = wgFind(wgBuffers, resource, "buffer");
                const UINT64 size = requested == UINT64(-1) || requested == 0xffffffffull ? b.size - offset : requested;
                require(offset + size <= b.size, "Bind group buffer range outside buffer");
                const auto state = e.kind == WgUniform ? D3D12_RESOURCE_STATE_VERTEX_AND_CONSTANT_BUFFER :
                    e.kind == WgStorage ? D3D12_RESOURCE_STATE_UNORDERED_ACCESS : wgShaderRead;
                g.uses.push_back({resource, 0, state});
                const auto address = b.res->GetGPUVirtualAddress() + offset;
                if (e.dynamic) {
                    g.dynamic.push_back({address, e.kind});
                    break;
                }
                const auto dst = wgViewHeap.cpu(g.views + view++);
                if (e.kind == WgUniform) {
                    const D3D12_CONSTANT_BUFFER_VIEW_DESC c{address, UINT((std::min<UINT64>(size, 65536) + 255) & ~255ull)};
                    device->CreateConstantBufferView(&c, dst);
                } else {
                    require(offset % 4 == 0, "Storage buffer offsets must be 4-byte aligned");
                    const UINT elements = UINT((size + 3) / 4);
                    if (e.kind == WgStorage) {
                        D3D12_UNORDERED_ACCESS_VIEW_DESC u{};
                        u.Format = DXGI_FORMAT_R32_TYPELESS;
                        u.ViewDimension = D3D12_UAV_DIMENSION_BUFFER;
                        u.Buffer = {offset / 4, elements, 0, 0, D3D12_BUFFER_UAV_FLAG_RAW};
                        device->CreateUnorderedAccessView(b.res.Get(), nullptr, &u, dst);
                    } else {
                        D3D12_SHADER_RESOURCE_VIEW_DESC s{};
                        s.Format = DXGI_FORMAT_R32_TYPELESS;
                        s.ViewDimension = D3D12_SRV_DIMENSION_BUFFER;
                        s.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
                        s.Buffer = {offset / 4, elements, 0, D3D12_BUFFER_SRV_FLAG_RAW};
                        device->CreateShaderResourceView(b.res.Get(), &s, dst);
                    }
                }
                break;
            }
            case WgSampler: case WgComparisonSampler: {
                g.samplerSlots.push_back(wgFind(wgSamplers, resource, "sampler"));
                break;
            }
            case WgTexture: case WgReadOnlyStorageTexture: case WgStorageTexture: {
                const auto& v = wgFind(wgViews, resource, "texture view");
                const bool write = e.kind == WgStorageTexture;
                const UINT source = write || e.kind == WgReadOnlyStorageTexture ? v.uav : v.srv;
                require(source != UINT_MAX, write ? "Storage texture view needs STORAGE_BINDING usage" :
                    "Sampled texture view needs TEXTURE_BINDING usage");
                device->CopyDescriptorsSimple(1, wgViewHeap.cpu(g.views + view++), wgViewHeap.cpu(source),
                    D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV);
                g.uses.push_back({0, resource, write || e.kind == WgReadOnlyStorageTexture ?
                    D3D12_RESOURCE_STATE_UNORDERED_ACCESS : wgShaderRead});
                break;
            }
            case WgAccelerationStructure:
                wgAccelView(resource, wgViewHeap.cpu(g.views + view++));
                break;
            default:
                throw Error("Invalid bind group entry kind");
        }
    }
    } catch (...) {
        // An invalid entry: the ranges go back to the pools.
        wgViewHeap.give(g.views, g.viewCount);
        throw;
    }
    wgGroups.emplace(id, std::move(g));
}

static D3D12_BLEND wgBlend(UINT f) {
    // zero one src one-minus-src src-alpha one-minus-src-alpha dst one-minus-dst
    // dst-alpha one-minus-dst-alpha src-alpha-saturated constant one-minus-constant
    // src1 one-minus-src1 src1-alpha one-minus-src1-alpha
    static const D3D12_BLEND table[]{D3D12_BLEND_ZERO, D3D12_BLEND_ONE, D3D12_BLEND_SRC_COLOR, D3D12_BLEND_INV_SRC_COLOR,
        D3D12_BLEND_SRC_ALPHA, D3D12_BLEND_INV_SRC_ALPHA, D3D12_BLEND_DEST_COLOR, D3D12_BLEND_INV_DEST_COLOR,
        D3D12_BLEND_DEST_ALPHA, D3D12_BLEND_INV_DEST_ALPHA, D3D12_BLEND_SRC_ALPHA_SAT, D3D12_BLEND_BLEND_FACTOR,
        D3D12_BLEND_INV_BLEND_FACTOR, D3D12_BLEND_SRC1_COLOR, D3D12_BLEND_INV_SRC1_COLOR, D3D12_BLEND_SRC1_ALPHA,
        D3D12_BLEND_INV_SRC1_ALPHA};
    require(f < _countof(table), "Invalid blend factor");
    return table[f];
}
static D3D12_BLEND wgAlphaBlend(UINT f) {
    // Alpha blend factors cannot name colour sources in D3D12.
    switch (wgBlend(f)) {
        case D3D12_BLEND_SRC_COLOR: return D3D12_BLEND_SRC_ALPHA;
        case D3D12_BLEND_INV_SRC_COLOR: return D3D12_BLEND_INV_SRC_ALPHA;
        case D3D12_BLEND_DEST_COLOR: return D3D12_BLEND_DEST_ALPHA;
        case D3D12_BLEND_INV_DEST_COLOR: return D3D12_BLEND_INV_DEST_ALPHA;
        case D3D12_BLEND_SRC1_COLOR: return D3D12_BLEND_SRC1_ALPHA;
        case D3D12_BLEND_INV_SRC1_COLOR: return D3D12_BLEND_INV_SRC1_ALPHA;
        default: return wgBlend(f);
    }
}
static D3D12_STENCIL_OP wgStencil(UINT op) {
    // keep zero replace invert increment-clamp decrement-clamp increment-wrap decrement-wrap
    static const D3D12_STENCIL_OP table[]{D3D12_STENCIL_OP_KEEP, D3D12_STENCIL_OP_ZERO, D3D12_STENCIL_OP_REPLACE,
        D3D12_STENCIL_OP_INVERT, D3D12_STENCIL_OP_INCR_SAT, D3D12_STENCIL_OP_DECR_SAT, D3D12_STENCIL_OP_INCR,
        D3D12_STENCIL_OP_DECR};
    require(op < _countof(table), "Invalid stencil operation");
    return table[op];
}
const char* wgProfile(char stage) const {
    const UINT model = wgModel;
    switch (stage) {
        case 'v': return model == 65 ? "vs_6_5" : model == 62 ? "vs_6_2" : "vs_6_0";
        case 'p': return model == 65 ? "ps_6_5" : model == 62 ? "ps_6_2" : "ps_6_0";
        default: return model == 65 ? "cs_6_5" : model == 62 ? "cs_6_2" : "cs_6_0";
    }
}
// Words: see webgpu-device.mts renderPipelineWords().
std::shared_ptr<WgJob> wgPrepareRender(const UINT* w, int count, const char* entries) {
    // The fixed part: 8 primitive + 16 depth-stencil + 3 multisample words, the colour target count and the vertex
    // buffer count (29 words for a pipeline with neither); the targets and buffers are checked as they are read.
    require(w && count >= 29 && entries, "Invalid render pipeline descriptor");
    const char* split = std::strchr(entries, '\n');
    require(split != nullptr, "Invalid render pipeline entry points");
    const std::string vsEntry(entries, split), fsEntry(split + 1);
    auto job = std::make_shared<WgJob>();
    WgRender& r = job->r;
    r.layout = int(w[0]);
    auto& layout = wgFind(wgPipelineLayouts, r.layout, "pipeline layout");
    job->root = layout.root;
    job->rootDigest = layout.rootDigest;
    wgStage(*job, int(w[1]), vsEntry, 'v');
    if (w[2]) wgStage(*job, int(w[2]), fsEntry, 'p');
    auto& desc = job->graphics;
    static const D3D_PRIMITIVE_TOPOLOGY topologies[]{D3D_PRIMITIVE_TOPOLOGY_POINTLIST, D3D_PRIMITIVE_TOPOLOGY_LINELIST,
        D3D_PRIMITIVE_TOPOLOGY_LINESTRIP, D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST, D3D_PRIMITIVE_TOPOLOGY_TRIANGLESTRIP};
    require(w[3] < 5, "Invalid primitive topology");
    r.topology = topologies[w[3]];
    desc.PrimitiveTopologyType = w[3] == 0 ? D3D12_PRIMITIVE_TOPOLOGY_TYPE_POINT :
        w[3] < 3 ? D3D12_PRIMITIVE_TOPOLOGY_TYPE_LINE : D3D12_PRIMITIVE_TOPOLOGY_TYPE_TRIANGLE;
    desc.IBStripCutValue = w[4] == 16 ? D3D12_INDEX_BUFFER_STRIP_CUT_VALUE_0xFFFF :
        w[4] == 32 ? D3D12_INDEX_BUFFER_STRIP_CUT_VALUE_0xFFFFFFFF : D3D12_INDEX_BUFFER_STRIP_CUT_VALUE_DISABLED;
    auto& raster = desc.RasterizerState;
    raster.FillMode = D3D12_FILL_MODE_SOLID;
    raster.CullMode = D3D12_CULL_MODE(w[6] + 1);
    raster.FrontCounterClockwise = w[5] == 0;
    raster.DepthClipEnable = w[7] ? FALSE : TRUE;
    raster.DepthBias = INT(w[19]);
    std::memcpy(&raster.SlopeScaledDepthBias, w + 20, 4);
    std::memcpy(&raster.DepthBiasClamp, w + 21, 4);
    desc.DSVFormat = DXGI_FORMAT(w[8]);
    auto& ds = desc.DepthStencilState;
    if (w[8]) {
        ds.DepthEnable = w[9] || w[10] != D3D12_COMPARISON_FUNC_ALWAYS;
        ds.DepthWriteMask = w[9] ? D3D12_DEPTH_WRITE_MASK_ALL : D3D12_DEPTH_WRITE_MASK_ZERO;
        ds.DepthFunc = D3D12_COMPARISON_FUNC(w[10]);
        auto face = [&](const UINT* f, D3D12_DEPTH_STENCILOP_DESC& o) {
            o.StencilFunc = D3D12_COMPARISON_FUNC(f[0]);
            o.StencilFailOp = wgStencil(f[1]);
            o.StencilDepthFailOp = wgStencil(f[2]);
            o.StencilPassOp = wgStencil(f[3]);
        };
        face(w + 11, ds.FrontFace);
        face(w + 15, ds.BackFace);
        ds.StencilReadMask = UINT8(w[22]);
        ds.StencilWriteMask = UINT8(w[23]);
        auto trivial = [](const D3D12_DEPTH_STENCILOP_DESC& o) {
            return o.StencilFunc == D3D12_COMPARISON_FUNC_ALWAYS && o.StencilFailOp == D3D12_STENCIL_OP_KEEP &&
                o.StencilDepthFailOp == D3D12_STENCIL_OP_KEEP && o.StencilPassOp == D3D12_STENCIL_OP_KEEP;
        };
        ds.StencilEnable = !(trivial(ds.FrontFace) && trivial(ds.BackFace));
    }
    desc.SampleDesc.Count = w[24];
    desc.SampleMask = w[25];
    desc.BlendState.AlphaToCoverageEnable = w[26] != 0;
    desc.BlendState.IndependentBlendEnable = TRUE;
    UINT at = 27;
    desc.NumRenderTargets = w[at++];
    require(desc.NumRenderTargets <= 8, "At most eight colour targets");
    for (UINT i = 0; i < desc.NumRenderTargets; ++i, at += 9) {
        desc.RTVFormats[i] = DXGI_FORMAT(w[at]);
        auto& b = desc.BlendState.RenderTarget[i];
        b.BlendEnable = w[at + 1] != 0;
        b.BlendOp = D3D12_BLEND_OP(w[at + 2] + 1);
        b.SrcBlend = wgBlend(w[at + 3]);
        b.DestBlend = wgBlend(w[at + 4]);
        b.BlendOpAlpha = D3D12_BLEND_OP(w[at + 5] + 1);
        b.SrcBlendAlpha = wgAlphaBlend(w[at + 6]);
        b.DestBlendAlpha = wgAlphaBlend(w[at + 7]);
        b.RenderTargetWriteMask = UINT8(w[at + 8]);
        if (b.BlendOp == D3D12_BLEND_OP_MIN || b.BlendOp == D3D12_BLEND_OP_MAX)
            b.SrcBlend = b.DestBlend = D3D12_BLEND_ONE;
        if (b.BlendOpAlpha == D3D12_BLEND_OP_MIN || b.BlendOpAlpha == D3D12_BLEND_OP_MAX)
            b.SrcBlendAlpha = b.DestBlendAlpha = D3D12_BLEND_ONE;
        if (!desc.RTVFormats[i]) b.RenderTargetWriteMask = 0;
    }
    auto& elements = job->elements;
    r.buffers = w[at++];
    require(r.buffers <= 8, "At most eight vertex buffers");
    for (UINT i = 0; i < r.buffers; ++i) {
        r.strides[i] = w[at];
        const bool instance = w[at + 1] != 0;
        const UINT attributes = w[at + 2];
        at += 3;
        for (UINT a = 0; a < attributes; ++a, at += 3)
            elements.push_back({"LOC", w[at + 2], DXGI_FORMAT(w[at]), i, w[at + 1],
                instance ? D3D12_INPUT_CLASSIFICATION_PER_INSTANCE_DATA : D3D12_INPUT_CLASSIFICATION_PER_VERTEX_DATA,
                instance ? 1u : 0u});
    }
    require(int(at) <= count, "Truncated render pipeline descriptor");
    return job;
}
void wgCreateRender(int id, const UINT* w, int count, const char* entries, bool async = false) {
    wgRelease(WgRenderKind, id);
    wgStart(id, wgPrepareRender(w, count, entries), async);
}
void wgCreateCompute(int id, int layout, int module, const char* entry, bool async = false) {
    wgRelease(WgComputeKind, id);
    auto job = std::make_shared<WgJob>();
    job->render = false;
    job->c.layout = layout;
    auto& l = wgFind(wgPipelineLayouts, layout, "pipeline layout");
    job->root = l.root;
    job->rootDigest = l.rootDigest;
    wgStage(*job, module, entry, 'c');
    wgStart(id, std::move(job), async);
}
// The module's source, or its DXIL when this module already compiled the entry.
void wgStage(WgJob& job, int module, const std::string& entry, char stage) {
    auto& m = wgFind(wgModules, module, "shader module");
    auto& s = job.stages[job.stageCount++];
    s.entry = entry;
    s.kind = m.kind;
    s.profile = wgProfile(stage);
    auto it = m.code.find(entry + '|' + s.profile);
    if (it != m.code.end()) s.code = it->second;
    else s.source = m.source;
}
// Compile and create: on the JS thread for createXPipeline, on a worker for the async forms.
void wgRun(WgJob& j, IDxcCompiler3* dxc) {
    for (UINT i = 0; i < j.stageCount; ++i) {
        auto& s = j.stages[i];
        if (!s.code) s.code = wgDxil(dxc, s.source, s.kind, s.entry, s.profile);
    }
    auto bytecode = [](const ComPtr<ID3DBlob>& b) { return D3D12_SHADER_BYTECODE{b->GetBufferPointer(), b->GetBufferSize()}; };
    if (j.render) {
        auto& d = j.graphics;
        d.pRootSignature = j.root.Get();
        d.VS = bytecode(j.stages[0].code);
        if (j.stageCount > 1) d.PS = bytecode(j.stages[1].code);
        d.InputLayout = {j.elements.data(), UINT(j.elements.size())};
        check(cache.graphics(device.Get(), d, j.rootDigest, j.r.pso), "CreateGraphicsPipelineState");
    } else {
        D3D12_COMPUTE_PIPELINE_STATE_DESC d{};
        d.pRootSignature = j.root.Get();
        d.CS = bytecode(j.stages[0].code);
        check(cache.compute(device.Get(), d, j.rootDigest, j.c.pso), "CreateComputePipelineState");
    }
}
void wgFinish(int id, WgJob& j) {
    if (j.render) wgRenders.emplace(id, std::move(j.r));
    else wgComputes.emplace(id, std::move(j.c));
}
void wgStart(int id, std::shared_ptr<WgJob> job, bool async) {
    require(toolchain.compiler != nullptr, "WebGPU shaders need DXC (dxcompiler.dll and dxil.dll beside gea-d3d12.dll)");
    if (!async) {
        wgRun(*job, toolchain.compiler.Get());
        wgFinish(id, *job);
        return;
    }
    if (wgWork.threads.empty()) {
        // One worker per core but the JS thread's, at most eight.
        const UINT count = std::clamp(std::thread::hardware_concurrency(), 2u, 9u) - 1;
        for (UINT i = 0; i < count; ++i) wgWork.threads.emplace_back([this] { wgWorker(); });
    }
    wgJobs[id] = job;
    {
        std::lock_guard lock(wgWork.lock);
        wgWork.queue.push_back(std::move(job));
    }
    wgWork.wake.notify_one();
}
void wgWorker() {
    // DXC compiler objects are not shared between threads.
    ComPtr<IDxcCompiler3> dxc;
    if (toolchain.dxc) {
        const auto address = GetProcAddress(toolchain.dxc, "DxcCreateInstance");
        DxcCreateInstanceProc create = nullptr;
        std::memcpy(&create, &address, sizeof(create));
        if (create) create(CLSID_DxcCompiler, IID_PPV_ARGS(&dxc));
    }
    for (;;) {
        std::shared_ptr<WgJob> job;
        {
            std::unique_lock lock(wgWork.lock);
            wgWork.wake.wait(lock, [&] { return wgWork.stop || !wgWork.queue.empty(); });
            // Stopping drains the queue first: what was asked for compiles and reaches the cache.
            if (wgWork.queue.empty()) return;
            job = std::move(wgWork.queue.front());
            wgWork.queue.pop_front();
        }
        if (job->cancelled) continue;
        try {
            require(dxc != nullptr, "A pipeline worker could not create a DXC compiler");
            wgRun(*job, dxc.Get());
            job->state = 1;
        } catch (const std::exception& e) {
            job->error = e.what();
            job->state = -1;
        } catch (...) {
            job->error = "Unknown pipeline compile error";
            job->state = -1;
        }
    }
}
// 0 while compiling; 1 once the pipeline exists; throws the compile error.
int wgPoll(int id) {
    auto it = wgJobs.find(id);
    require(it != wgJobs.end(), "No pipeline is being created under this id");
    const int state = it->second->state;
    if (!state) return 0;
    auto job = std::move(it->second);
    wgJobs.erase(it);
    if (state < 0) throw Error(job->error);
    wgFinish(id, *job);
    return 1;
}
void wgCancel(int id) {
    auto it = wgJobs.find(id);
    if (it == wgJobs.end()) return;
    it->second->cancelled = true;
    wgJobs.erase(it);
}
void wgStopWorkers() {
    {
        std::lock_guard lock(wgWork.lock);
        wgWork.stop = true;
    }
    wgWork.wake.notify_all();
    for (auto& t : wgWork.threads) if (t.joinable()) t.join();
    wgWork.threads.clear();
}
void wgCreateQuerySet(int id, int type, int count) {
    wgRelease(WgQueryKind, id);
    require(count > 0 && count <= 4096, "Invalid query set size");
    WgQuery q;
    q.type = UINT(type);
    q.count = UINT(count);
    D3D12_QUERY_HEAP_DESC desc{type ? D3D12_QUERY_HEAP_TYPE_TIMESTAMP : D3D12_QUERY_HEAP_TYPE_OCCLUSION, UINT(count), 0};
    check(device->CreateQueryHeap(&desc, IID_PPV_ARGS(&q.heap)), "CreateQueryHeap");
    wgQueries.emplace(id, std::move(q));
}
void wgRelease(int kind, int id) {
    switch (kind) {
        case WgBufferKind: {
            auto it = wgBuffers.find(id);
            if (it == wgBuffers.end()) return;
            auto& b = it->second;
            // The block may be in use by the list being recorded: free it after that list's fence.
            if (b.pool >= 0) wgPendingFrees.push_back({completed + 1, b.pool, b.chunk, b.first, b.blocks});
            retire(b.res);
            wgBuffers.erase(it);
            return;
        }
        case WgTextureKind: {
            auto it = wgTextures.find(id);
            if (it == wgTextures.end()) return;
            auto& t = it->second;
            // Its blocks may be read by the list being recorded: free them after that list's fence.
            if (t.pool >= 0) wgTextureFrees.push_back({completed + 1, t.pool, t.chunk, t.first, t.blocks});
            retire(t.res);
            wgTextures.erase(it);
            return;
        }
        case WgViewKind: {
            auto it = wgViews.find(id);
            if (it == wgViews.end()) return;
            // CPU-only descriptors: visible copies already made stay valid.
            wgViewHeap.give(it->second.srv, 1);
            wgViewHeap.give(it->second.uav, 1);
            wgRtvHeap.give(it->second.rtv, 1);
            for (auto at : it->second.dsv) wgDsvHeap.give(at, 1);
            wgViews.erase(it);
            return;
        }
        case WgSamplerKind: {
            auto it = wgSamplers.find(id);
            if (it == wgSamplers.end()) return;
            auto key = wgSamplerKeys.find(id);
            auto shared = wgSamplerShared.find(key->second);
            if (--shared->second.refs == 0) {
                wgSamplerHeap.give(shared->second.slot, 1);
                wgSamplerShared.erase(shared);
                // The slot may be reused by another sampler in this list.
                wgSamplerTables.clear();
            }
            wgSamplerKeys.erase(key);
            wgSamplers.erase(it);
            return;
        }
        case WgModuleKind: wgModules.erase(id); return;
        case WgGroupLayoutKind: wgGroupLayouts.erase(id); return;
        case WgPipelineLayoutKind: wgPipelineLayouts.erase(id); return;
        case WgGroupKind: {
            auto it = wgGroups.find(id);
            if (it == wgGroups.end()) return;
            wgViewHeap.give(it->second.views, it->second.viewCount);
            wgGroups.erase(it);
            return;
        }
        case WgRenderKind: {
            wgCancel(id);
            auto it = wgRenders.find(id);
            if (it == wgRenders.end()) return;
            open();
            active->retiredPipelines.push_back(std::move(it->second.pso));
            wgRenders.erase(it);
            return;
        }
        case WgComputeKind: {
            wgCancel(id);
            auto it = wgComputes.find(id);
            if (it == wgComputes.end()) return;
            open();
            active->retiredPipelines.push_back(std::move(it->second.pso));
            wgComputes.erase(it);
            return;
        }
        case WgQueryKind: wgQueries.erase(id); return;
        case WgAccelKind: wgReleaseAccel(id); return;
        default: throw Error("Unknown WebGPU object kind");
    }
}
#include "webgpu-replay.inl"
#include "webgpu-dlss.inl"
