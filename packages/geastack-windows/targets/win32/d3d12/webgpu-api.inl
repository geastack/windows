// WebGPU exports. Signatures: webgpuSignatures in native-abi.mts.
EXPORT int wgAttach() { if (GetEnvironmentVariableW(L"GEA_D3D12_ENTRY_STATS", nullptr, 0)) entryStats = true; return invoke([]{ api().wgAttach(); }); }
EXPORT const char* wgError() { return errorMessage; }
EXPORT const char* wgInfo() {
    static std::string text;
    if (!renderer) return "";
    auto& r = *renderer;
    D3D12_FEATURE_DATA_D3D12_OPTIONS options{};
    r.device->CheckFeatureSupport(D3D12_FEATURE_D3D12_OPTIONS, &options, sizeof(options));
    D3D12_FEATURE_DATA_SHADER_MODEL model{D3D_SHADER_MODEL_6_6};
    r.device->CheckFeatureSupport(D3D12_FEATURE_SHADER_MODEL, &model, sizeof(model));
    D3D12_FEATURE_DATA_D3D12_OPTIONS1 waves{};
    r.device->CheckFeatureSupport(D3D12_FEATURE_D3D12_OPTIONS1, &waves, sizeof(waves));
    D3D12_FEATURE_DATA_D3D12_OPTIONS4 options4{};
    r.device->CheckFeatureSupport(D3D12_FEATURE_D3D12_OPTIONS4, &options4, sizeof(options4));
    auto support = [&](DXGI_FORMAT format, UINT one, UINT two) {
        D3D12_FEATURE_DATA_FORMAT_SUPPORT s{format};
        if (FAILED(r.device->CheckFeatureSupport(D3D12_FEATURE_FORMAT_SUPPORT, &s, sizeof(s)))) return false;
        return (s.Support1 & one) == one && (s.Support2 & two) == two;
    };
    // texture-formats-tier1: snorm colour targets (blendable, 4x MSAA) and
    // the extra storage formats, written and read through typed UAVs.
    const UINT target = D3D12_FORMAT_SUPPORT1_RENDER_TARGET | D3D12_FORMAT_SUPPORT1_BLENDABLE |
        D3D12_FORMAT_SUPPORT1_MULTISAMPLE_RENDERTARGET;
    const UINT typed = D3D12_FORMAT_SUPPORT2_UAV_TYPED_LOAD | D3D12_FORMAT_SUPPORT2_UAV_TYPED_STORE;
    bool tier1 = options.TypedUAVLoadAdditionalFormats != 0;
    for (auto f : {DXGI_FORMAT_R8_SNORM, DXGI_FORMAT_R8G8_SNORM, DXGI_FORMAT_R8G8B8A8_SNORM, DXGI_FORMAT_R16_SNORM,
                   DXGI_FORMAT_R16G16_SNORM, DXGI_FORMAT_R16G16B16A16_SNORM})
        tier1 = tier1 && support(f, target, 0);
    for (auto f : {DXGI_FORMAT_R8_UNORM, DXGI_FORMAT_R8_SNORM, DXGI_FORMAT_R8_UINT, DXGI_FORMAT_R8_SINT,
                   DXGI_FORMAT_R8G8_UNORM, DXGI_FORMAT_R8G8_SNORM, DXGI_FORMAT_R8G8_UINT, DXGI_FORMAT_R8G8_SINT,
                   DXGI_FORMAT_R16_UINT, DXGI_FORMAT_R16_SINT, DXGI_FORMAT_R16_FLOAT, DXGI_FORMAT_R16_UNORM,
                   DXGI_FORMAT_R16_SNORM, DXGI_FORMAT_R16G16_UINT, DXGI_FORMAT_R16G16_SINT, DXGI_FORMAT_R16G16_FLOAT,
                   DXGI_FORMAT_R16G16_UNORM, DXGI_FORMAT_R16G16_SNORM, DXGI_FORMAT_R16G16B16A16_UNORM,
                   DXGI_FORMAT_R16G16B16A16_SNORM, DXGI_FORMAT_R10G10B10A2_UINT, DXGI_FORMAT_R10G10B10A2_UNORM,
                   DXGI_FORMAT_R11G11B10_FLOAT})
        tier1 = tier1 && support(f, 0, typed);
    const bool bgraStorage = support(DXGI_FORMAT_B8G8R8A8_UNORM, 0, D3D12_FORMAT_SUPPORT2_UAV_TYPED_STORE);
    char buffer[1024];
    std::snprintf(buffer, sizeof(buffer),
        "{\"name\":\"%s\",\"dxc\":%s,\"rayQuery\":%s,\"timestampFrequency\":%llu,\"shaderModel\":%u,"
        "\"resourceBindingTier\":%u,\"waveOps\":%s,\"waveMin\":%u,\"waveMax\":%u,\"native16Bit\":%s,"
        "\"formatsTier1\":%s,\"bgraStorage\":%s}",
        r.name, r.toolchain.compiler ? "true" : "false", r.raySupport() ? "true" : "false",
        static_cast<unsigned long long>(r.frequency), unsigned(model.HighestShaderModel),
        unsigned(options.ResourceBindingTier), waves.WaveOps ? "true" : "false", unsigned(waves.WaveLaneCountMin),
        unsigned(waves.WaveLaneCountMax), options4.Native16BitShaderOpsSupported ? "true" : "false",
        tier1 ? "true" : "false", bgraStorage ? "true" : "false");
    text = buffer;
    return text.c_str();
}
// Live descriptor pool usage, for leak checks: {"views":{"used","peak","chunks","limit"},...}, and the
// shader and pipeline cache: {"cache":{"directory","dxil":{"hits","misses"},"pso":{"hits","misses","rejected"},
// "wgsl":{"hits","misses"},"compileMs","psoMs","wgslMs","loadMs","written","evicted","corrupt","pending",
// "gl":{"hits","misses","compileMs"}}}. pso counts both front ends' pipelines; gl is WebGL2 program bytecode.
EXPORT const char* wgStats() {
    static std::string text;
    if (!renderer) return "";
    auto& r = *renderer;
    auto pool = [](const char* name, const auto& p) {
        return std::string("\"") + name + "\":{\"used\":" + std::to_string(p.used) + ",\"peak\":" + std::to_string(p.peak) +
            ",\"chunks\":" + std::to_string(p.chunks.size()) + ",\"limit\":" + std::to_string(p.capacity()) + "}";
    };
    text = "{" + pool("views", r.wgViewHeap) + "," + pool("samplers", r.wgSamplerHeap) + "," + pool("rtvs", r.wgRtvHeap) + "," +
        pool("dsvs", r.wgDsvHeap) + ",\"groups\":" + std::to_string(r.wgGroups.size()) + ",\"distinctSamplers\":" +
        std::to_string(r.wgSamplerShared.size()) + ",\"textures\":" + std::to_string(r.wgTextures.size()) + ",\"cache\":";
    const auto& c = r.cache.stats;
    auto n = [](const std::atomic<UINT64>& v) { return std::to_string(v.load()); };
    auto ms = [](const std::atomic<UINT64>& v) {
        char value[32];
        std::snprintf(value, sizeof(value), "%.3f", double(v.load()) / 1000);
        return std::string(value);
    };
    std::string directory = "\"";
    for (const char ch : r.cache.directory.u8string()) {
        if (ch == '"' || ch == '\\') directory += '\\';
        directory += ch;
    }
    text += "{\"directory\":" + (r.cache.directory.empty() ? std::string("null") : directory + "\"") +
        ",\"dxil\":{\"hits\":" + n(c.dxilHits) + ",\"misses\":" + n(c.dxilMisses) + "},\"pso\":{\"hits\":" + n(c.psoHits) +
        ",\"misses\":" + n(c.psoMisses) + ",\"rejected\":" + n(c.psoRejected) + "},\"wgsl\":{\"hits\":" + n(c.wgslHits) +
        ",\"misses\":" + n(c.wgslMisses) + "},\"compileMs\":" + ms(c.compileUs) + ",\"psoMs\":" + ms(c.psoUs) +
        ",\"wgslMs\":" + ms(c.wgslUs) + ",\"loadMs\":" + ms(c.loadUs) + ",\"written\":" + n(c.written) + ",\"evicted\":" +
        n(c.evicted) + ",\"corrupt\":" + n(c.corrupt) + ",\"pending\":" + std::to_string(r.wgJobs.size()) +
        ",\"gl\":{\"hits\":" + std::to_string(r.cache.hits) + ",\"misses\":" + n(c.glMisses) + ",\"compileMs\":" + ms(c.glUs) + "}}";
    char queue[384];
    std::snprintf(queue, sizeof(queue), ",\"queue\":{\"contexts\":%u,\"submits\":%.0f,\"waits\":%.0f,\"waitMs\":%.3f,"
        "\"maxWaitMs\":%.3f,\"flushes\":%.0f,\"pagesCreated\":%llu,\"pagesReused\":%llu,\"pooledMiB\":%.1f}}", r.contexts,
        r.counters.submits, r.counters.waits, r.counters.waitMs, r.counters.maxWaitMs, r.counters.flushes,
        static_cast<unsigned long long>(r.uploadPool.created.load()), static_cast<unsigned long long>(r.uploadPool.reused.load()),
        double(r.uploadPool.pooled()) / double(MiB));
    text += queue;
    {
        // "uploads": row copies waiting or running, lists held for them, and
        // the calling thread's waits for them; "textureHeaps": placed textures.
        UINT64 pending = 0, pendingBytes = 0;
        for (UINT i = 0; i < r.contexts; ++i)
            for (const auto& u : r.frames[i].uploads)
                if (!u->finished()) {
                    pending++;
                    pendingBytes += u->bytes;
                }
        LARGE_INTEGER f;
        QueryPerformanceFrequency(&f);
        const auto& u = r.uploadCounters;
        UINT64 heaps = 0, placed = 0, made = 0, released = 0;
        for (const auto& p : r.wgTexturePools) {
            for (const auto& k : p.chunks) heaps += k.heap ? 1 : 0;
            placed += p.placed;
            made += p.heapsMade;
            released += p.heapsReleased;
        }
        char uploads[640];
        std::snprintf(uploads, sizeof(uploads), ",\"uploads\":{\"async\":%llu,\"sync\":%llu,\"MiB\":%.1f,\"pending\":%llu,"
            "\"pendingMiB\":%.1f,\"heldLists\":%zu,\"deferredLists\":%llu,\"fenceWaits\":%llu,\"fenceWaitMs\":%.3f,"
            "\"maxFenceWaitMs\":%.3f,\"workerMs\":%.3f,\"workers\":%zu},\"textureHeaps\":{\"placed\":%llu,\"committed\":%llu,"
            "\"heaps\":%llu,\"heapMiB\":%llu,\"heapsMade\":%llu,\"heapsReleased\":%llu,\"zeroFills\":%llu,\"targetClears\":%llu}}",
            static_cast<unsigned long long>(u.async), static_cast<unsigned long long>(u.sync), double(u.bytes) / double(MiB),
            static_cast<unsigned long long>(pending), double(pendingBytes) / double(MiB), r.deferred.size(),
            static_cast<unsigned long long>(u.deferredLists), static_cast<unsigned long long>(u.waits), u.waitMs, u.maxWaitMs,
            double(r.copyWorkers.workerTicks.load()) * 1000.0 / double(f.QuadPart), r.copyWorkers.threads.size(),
            static_cast<unsigned long long>(placed), static_cast<unsigned long long>(r.wgCommittedTextures),
            static_cast<unsigned long long>(heaps), static_cast<unsigned long long>(heaps * (Renderer::WgTexturePool::chunkBytes >> 20)),
            static_cast<unsigned long long>(made), static_cast<unsigned long long>(released),
            static_cast<unsigned long long>(r.wgZeroFills), static_cast<unsigned long long>(r.wgTargetClears));
        text.pop_back();
        text += uploads;
    }
    if (entryStats) {
        // "entries":{"Submit":{"calls","ms","waitMs"},...}, most time first.
        auto list = entryRegistry();
        std::sort(list.begin(), list.end(), [](const EntryStat* x, const EntryStat* y) { return x->ticks > y->ticks; });
        LARGE_INTEGER f;
        QueryPerformanceFrequency(&f);
        text.pop_back();
        text += ",\"entries\":{";
        bool first = true;
        for (const auto* e : list) {
            if (!e->calls) continue;
            char item[256];
            std::snprintf(item, sizeof(item), "%s\"%s\":{\"calls\":%llu,\"ms\":%.3f,\"waitMs\":%.3f,\"workerMs\":%.3f}",
                first ? "" : ",", e->name, static_cast<unsigned long long>(e->calls), double(e->ticks) * 1000.0 / double(f.QuadPart),
                e->waitMs, double(e->workerTicks.load()) * 1000.0 / double(f.QuadPart));
            text += item;
            first = false;
        }
        text += "}}";
    }
    return text.c_str();
}
EXPORT int wgRelease(int kind, int id) { GEA_ENTRY("Release") return invoke([&]{ if (renderer) api().wgRelease(kind, id); }); }
EXPORT int wgCreateBuffer(int id, double size, UINT usage, int mapped) { GEA_ENTRY("CreateBuffer")
    return invoke([&]{ api().wgCreateBuffer(id, size, usage, mapped != 0); });
}
EXPORT void* wgBufferAddress(int id) { GEA_ENTRY("BufferAddress")
    if (!renderer) return nullptr;
    auto it = renderer->wgBuffers.find(id);
    return it == renderer->wgBuffers.end() ? nullptr : it->second.mapped;
}
EXPORT int wgWriteBuffer(int id, double offset, const BYTE* data, double size) { GEA_ENTRY("WriteBuffer")
    return invoke([&]{ api().wgWriteBuffer(id, offset, data, size); });
}
// Mapping waits for every submitted command list; buffers stay mapped.
EXPORT int wgMapWait(int id, int mode) { GEA_ENTRY("MapWait")
    return invoke([&]{
        auto& r = api();
        Renderer::wgFind(r.wgBuffers, id, "buffer");
        (void)mode;
        r.wait();
    });
}
EXPORT int wgCreateTexture(int id, const UINT* desc) { GEA_ENTRY("CreateTexture") return invoke([&]{ api().wgCreateTexture(id, desc); }); }
EXPORT int wgCreateView(int id, int texture, const UINT* desc) { GEA_ENTRY("CreateView")
    return invoke([&]{ api().wgCreateView(id, texture, desc); });
}
EXPORT int wgCreateSampler(int id, const UINT* desc) { GEA_ENTRY("CreateSampler") return invoke([&]{ api().wgCreateSampler(id, desc); }); }
EXPORT int wgCreateShaderModule(int id, const char* source, int kind) { GEA_ENTRY("CreateShaderModule")
    return invoke([&]{ api().wgCreateModule(id, source, kind); });
}
EXPORT const char* wgShaderInfo(int) { return "[]"; }
EXPORT int wgCreateBindGroupLayout(int id, const UINT* entries, int count) { GEA_ENTRY("CreateBindGroupLayout")
    return invoke([&]{ api().wgCreateGroupLayout(id, entries, count); });
}
EXPORT int wgCreatePipelineLayout(int id, const int* groups, int count) { GEA_ENTRY("CreatePipelineLayout")
    return invoke([&]{ api().wgCreatePipelineLayout(id, groups, count); });
}
EXPORT int wgCreateBindGroup(int id, int layout, const UINT* entries, int count) { GEA_ENTRY("CreateBindGroup")
    return invoke([&]{ api().wgCreateGroup(id, layout, entries, count); });
}
EXPORT int wgCreateRenderPipeline(int id, const UINT* words, int count, const char* entries) { GEA_ENTRY("CreateRenderPipeline")
    return invoke([&]{ api().wgCreateRender(id, words, count, entries); });
}
EXPORT int wgCreateComputePipeline(int id, int layout, int module, int, const char* entry) { GEA_ENTRY("CreateComputePipeline")
    return invoke([&]{ api().wgCreateCompute(id, layout, module, entry); });
}
// The async forms validate now and compile on worker threads; wgPollPipeline
// answers 0 while compiling, 1 once created, -1 on failure (wgError says why).
EXPORT int wgCreateRenderPipelineAsync(int id, const UINT* words, int count, const char* entries) { GEA_ENTRY("CreateRenderPipelineAsync")
    return invoke([&]{ api().wgCreateRender(id, words, count, entries, true); });
}
EXPORT int wgCreateComputePipelineAsync(int id, int layout, int module, int, const char* entry) { GEA_ENTRY("CreateComputePipelineAsync")
    return invoke([&]{ api().wgCreateCompute(id, layout, module, entry, true); });
}
EXPORT int wgPollPipeline(int id) { GEA_ENTRY("PollPipeline")
    int ready = 0;
    return invoke([&]{ ready = api().wgPoll(id); }) ? ready : -1;
}
// The cache folder (UTF-8; empty when caching is off), and the WGSL front
// end's cache results from webgpu-device.mts for wgStats.
EXPORT const char* wgCacheDirectory() {
    static std::string text;
    text = renderer ? reinterpret_cast<const char*>(renderer->cache.directory.u8string().c_str()) : "";
    return text.c_str();
}
EXPORT void wgCacheRecord(int hit, double ms) {
    if (!renderer) return;
    auto& c = renderer->cache.stats;
    ++(hit ? c.wgslHits : c.wgslMisses);
    (hit ? c.loadUs : c.wgslUs) += UINT64(ms * 1000);
}
// gea-dlss: ids as dxDlssEvaluate's, naming WebGPU textures; frame data as DlssFrame.
EXPORT int wgDlssEvaluate(const int* ids, const float* data) { GEA_ENTRY("DlssEvaluate") return invoke([&]{ api().wgDlss(ids, data, true); }); }
EXPORT int wgDlssConstants(const int* ids, const float* data) { GEA_ENTRY("DlssConstants") return invoke([&]{ api().wgDlss(ids, data, false); }); }
EXPORT int wgCreateAccelerationStructure(int id, const UINT* words, int count) { GEA_ENTRY("CreateAccelerationStructure")
    return invoke([&]{ api().wgCreateAccel(id, words, count); });
}
EXPORT int wgCreateQuerySet(int id, int type, int count) { GEA_ENTRY("CreateQuerySet") return invoke([&]{ api().wgCreateQuerySet(id, type, count); }); }
// The fence value until which the source must stay alive (flag 16), 0 when
// the rows were copied before returning, -1 on error.
EXPORT double wgCopyImage(const UINT* desc, const BYTE* data, double size) { GEA_ENTRY("CopyImage")
    double held = 0;
    return invoke([&]{ held = api().wgCopyImage(desc, data, size); }) ? held : -1;
}
EXPORT int wgWriteTexture(int, const UINT* desc, const BYTE* data, double size) { GEA_ENTRY("WriteTexture")
    return invoke([&]{ api().wgWriteTexture(desc, data, size); });
}
EXPORT int wgSubmit(const UINT* words, int count) { GEA_ENTRY("Submit")
    return invoke([&]{ api().wgSubmit(words, UINT(count)); });
}
// Turns the per-entry counters on (1) or off (0); they keep their counts.
EXPORT int wgEntryStats(int enabled) {
    entryStats = enabled != 0;
    return 1;
}
EXPORT double wgFence() { return renderer ? double(renderer->completed) : 0; }
// Submits the open list (queue writes since the last submit) and answers the
// fence value that covers all work so far, for a later wgCompleted poll.
EXPORT double wgSignal() { GEA_ENTRY("Signal")
    if (!renderer) return 0;
    double value = 0;
    return invoke([&]{
        auto& r = api();
        r.finishList();
        value = double(r.completed);
    }) ? value : -1;
}
// The queue's completed fence value without waiting; -1 once the device is lost.
EXPORT double wgCompleted() {
    if (!renderer || !renderer->fence) return 0;
    // Lists held for their row copies execute once those are done.
    if (!renderer->deferred.empty() && !invoke([]{ renderer->executeReady(0); })) return -1;
    const UINT64 done = renderer->fence->GetCompletedValue();
    return done == UINT64_MAX ? -1 : double(done);
}
EXPORT int wgWait(double value) { GEA_ENTRY("Wait")
    return invoke([&]{
        auto& r = api();
        if (UINT64(value) > r.completed) r.finishList();
        r.waitFor(UINT64(value));
        r.collectTimers(UINT64(value));
    });
}
EXPORT int wgConfigure(int, int, int) { return 1; }
EXPORT int wgCurrentTexture(int) { return 1; }
EXPORT int wgPresent(int texture) { GEA_ENTRY("Present") return invoke([&]{ api().wgPresent(texture); }); }
