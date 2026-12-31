// Native Direct3D 12 backend for the desktop Three.js renderer.
// Host pointers never outlive an API call. Frame slots retain all buffer,
// texture and descriptor memory until their queue fences have completed.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <timeapi.h>
#pragma comment(lib, "winmm.lib")
#include <d3d12.h>
#include <dxgi1_6.h>
#include <wrl/client.h>
#include <algorithm>
#include <array>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <memory>
#include <stdexcept>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

#include <DirectXPackedVector.h>
#include <cmath>
#include <limits>
#include <d3dcompiler.h>
#include <dxcapi.h>
#include <d3d12shader.h>
#include <d3d12sdklayers.h>
#include <bcrypt.h>
#include <filesystem>
#include <climits>
#include <string_view>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <deque>
#include <functional>
#include <mutex>
#include <thread>
#include <type_traits>
#include "decode/decode.h"
#include "streamline.inl"

namespace {
using Microsoft::WRL::ComPtr;
using Resource = ComPtr<ID3D12Resource>;
using Address = D3D12_GPU_VIRTUAL_ADDRESS;
using Error = std::runtime_error;
// Shader-visible heaps per frame slot. 1,000,000 CBV/SRV/UAV is the D3D12
// ceiling on binding tiers 1 and 2; 2048 is the sampler ceiling everywhere.
// Filling either mid-frame flushes the list onto the next range.
constexpr UINT frameCount = 2, visibleCount = 1000000, samplerCount = 2048;
// Textures (and their samplers) one shader stage binds: registers t0..t31 / s0..s31.
// dxDraw takes 2 * kStageTextures texture ids, the vertex stage's first.
constexpr UINT kStageTextures = 32;
// Command contexts (allocator, visible heaps, upload pages) in flight. The first
// frameCount are made at start with full heaps; more, with smaller view heaps, are
// added while the oldest is still on the GPU, so a submit does not wait for the
// list submitted two before it (a frame of WebGPU work is dozens of lists).
constexpr UINT contextLimit = 8, extraVisibleCount = 262144;
constexpr UINT64 MiB = 1u << 20;
constexpr auto outputFormat = DXGI_FORMAT_R8G8B8A8_UNORM;
constexpr auto hdrFormat = DXGI_FORMAT_R16G16B16A16_FLOAT;
constexpr auto readable = D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE;
constexpr auto destination = D3D12_RESOURCE_STATE_COPY_DEST;
// Set by dxCloseAtExit: the process is ending, so nothing waits on Streamline's shutdown.
bool closingAtExit = false;
constexpr auto renderable = D3D12_RESOURCE_STATE_RENDER_TARGET;

struct TargetInfo {
    UINT width = 0, height = 0, count = 0;
    DXGI_FORMAT colors[8]{}, depth = DXGI_FORMAT_UNKNOWN;
    UINT samples = 1;
};

void check(HRESULT result, const char* action) {
    if (SUCCEEDED(result)) return;
    char error[256];
    std::snprintf(error, sizeof(error), "%s failed (HRESULT 0x%08lX)", action, static_cast<unsigned long>(result));
    throw Error(error);
}
void require(bool ok, const char* reason) {
    if (!ok) throw Error(reason);
}

// Per-entry-point counters for wgStats "entries": calls, CPU time inside the
// DLL and the part of it spent waiting on queue fences. Off unless
// GEA_D3D12_ENTRY_STATS is set or wgEntryStats(1) is called. Names starting
// "native." are steps inside an entry (their time is also in the entry's).
bool entryStats = false;
struct EntryStat {
    const char* name;
    UINT64 calls = 0, ticks = 0;
    double waitMs = 0;
    // Time worker threads spent on work this entry handed them (upload row copies).
    std::atomic<UINT64> workerTicks{0};
    explicit EntryStat(const char* label);
};
std::vector<EntryStat*>& entryRegistry() {
    static std::vector<EntryStat*> list;
    return list;
}
EntryStat::EntryStat(const char* label) : name(label) { entryRegistry().push_back(this); }
// The outermost entry running, which fence waits are charged to.
EntryStat* currentEntry = nullptr;
UINT64 ticksNow() {
    LARGE_INTEGER t;
    QueryPerformanceCounter(&t);
    return UINT64(t.QuadPart);
}
struct EntryScope {
    EntryStat& stat;
    UINT64 start = 0;
    bool outer = false;
    EntryScope(EntryStat& s, bool entry) : stat(s) {
        if (!entryStats) return;
        start = ticksNow();
        if (entry && !currentEntry) {
            currentEntry = &s;
            outer = true;
        }
    }
    ~EntryScope() {
        if (!start) return;
        stat.calls++;
        stat.ticks += ticksNow() - start;
        if (outer) currentEntry = nullptr;
    }
    EntryScope(const EntryScope&) = delete;
    EntryScope& operator=(const EntryScope&) = delete;
};
#define GEA_ENTRY(label) static EntryStat entryStat{label}; EntryScope entryScope{entryStat, true};
#define GEA_STEP(label) static EntryStat stepStat{label}; EntryScope stepScope{stepStat, false};

struct Heap {
    ComPtr<ID3D12DescriptorHeap> heap;
    D3D12_CPU_DESCRIPTOR_HANDLE cpuBase{};
    D3D12_GPU_DESCRIPTOR_HANDLE gpuBase{};
    UINT stride = 0;
    void create(ID3D12Device* device, D3D12_DESCRIPTOR_HEAP_TYPE type, UINT count, bool visible = false) {
        D3D12_DESCRIPTOR_HEAP_DESC desc{};
        desc.Type = type;
        desc.NumDescriptors = count;
        if (visible) desc.Flags = D3D12_DESCRIPTOR_HEAP_FLAG_SHADER_VISIBLE;
        check(device->CreateDescriptorHeap(&desc, IID_PPV_ARGS(&heap)), "CreateDescriptorHeap");
        stride = device->GetDescriptorHandleIncrementSize(type);
        cpuBase = heap->GetCPUDescriptorHandleForHeapStart();
        if (visible) gpuBase = heap->GetGPUDescriptorHandleForHeapStart();
    }
    D3D12_CPU_DESCRIPTOR_HANDLE cpu(UINT i) const { return {cpuBase.ptr + SIZE_T(i) * stride}; }
    D3D12_GPU_DESCRIPTOR_HANDLE gpu(UINT i) const { return {gpuBase.ptr + UINT64(i) * stride}; }
};

Resource allocate(ID3D12Device* device, D3D12_HEAP_TYPE heap, const D3D12_RESOURCE_DESC& desc,
                  D3D12_RESOURCE_STATES state, const D3D12_CLEAR_VALUE* clear = nullptr) {
    D3D12_HEAP_PROPERTIES properties{};
    properties.Type = heap;
    properties.CreationNodeMask = properties.VisibleNodeMask = 1;
    Resource res;
    check(device->CreateCommittedResource(&properties, D3D12_HEAP_FLAG_NONE, &desc,
          state, clear, IID_PPV_ARGS(&res)), "CreateCommittedResource");
    return res;
}
Resource buffer(ID3D12Device* device, UINT64 bytes, D3D12_HEAP_TYPE heap, D3D12_RESOURCE_STATES state,
                D3D12_RESOURCE_FLAGS flags = D3D12_RESOURCE_FLAG_NONE) {
    D3D12_RESOURCE_DESC desc{};
    desc.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
    desc.Width = bytes;
    desc.Height = desc.DepthOrArraySize = desc.MipLevels = 1;
    desc.SampleDesc.Count = 1;
    desc.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
    desc.Flags = flags;
    return allocate(device, heap, desc, state);
}
D3D12_RESOURCE_DESC textureDesc(UINT w, UINT h, DXGI_FORMAT format,
                               D3D12_RESOURCE_FLAGS flags = D3D12_RESOURCE_FLAG_NONE) {
    D3D12_RESOURCE_DESC desc{};
    desc.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
    desc.Width = w;
    desc.Height = h;
    desc.DepthOrArraySize = desc.MipLevels = 1;
    desc.SampleDesc.Count = 1;
    desc.Format = format;
    desc.Flags = flags;
    return desc;
}

// Persistently mapped upload pages. Transient positions, joint matrices
// and per-draw constants survive until the slot's queue fence completes.
struct Slice {
    ID3D12Resource* resource;
    UINT64 offset;
    Address address;
    BYTE* data;
};
struct UploadPage {
    Resource res;
    BYTE* ptr = nullptr;
    UINT64 capacity = 0, used = 0;
};
UploadPage uploadPage(ID3D12Device* device, UINT64 capacity) {
    auto resource = buffer(device, capacity, D3D12_HEAP_TYPE_UPLOAD, D3D12_RESOURCE_STATE_GENERIC_READ);
    D3D12_RANGE noRead{};
    void* mapped = nullptr;
    check(resource->Map(0, &noRead, &mapped), "Map upload page");
    return {resource, static_cast<BYTE*>(mapped), capacity, 0};
}
// Upload pages no context holds, shared by all of them. A context gives back
// what it does not keep when it is reused (its list has completed), and a page
// is taken from here before one is made: a new page costs 6-9 ms, mostly the
// first touch of its write-combined memory. The WebGPU front end fills a few
// ahead on a thread (wgAttach). At most 256 MiB is pooled.
struct UploadPool {
    static constexpr UINT64 limit = 256 * MiB;
    std::mutex lock;
    std::vector<UploadPage> pages;
    UINT64 bytes = 0;
    std::atomic<UINT64> created{0}, reused{0};
    UINT64 pooled() {
        std::lock_guard<std::mutex> hold(lock);
        return bytes;
    }
    // The smallest pooled page that holds `size` and is not far larger.
    bool take(UINT64 size, UploadPage& out) {
        std::lock_guard<std::mutex> hold(lock);
        size_t best = pages.size();
        for (size_t i = 0; i < pages.size(); ++i)
            if (pages[i].capacity >= size && pages[i].capacity <= std::max(4 * size, UINT64(16 * MiB)) &&
                (best == pages.size() || pages[i].capacity < pages[best].capacity)) best = i;
        if (best == pages.size()) return false;
        out = std::move(pages[best]);
        pages.erase(pages.begin() + std::ptrdiff_t(best));
        bytes -= out.capacity;
        reused++;
        return true;
    }
    void give(UploadPage&& page) {
        std::lock_guard<std::mutex> hold(lock);
        if (bytes + page.capacity > limit) return;
        bytes += page.capacity;
        pages.push_back(std::move(page));
    }
    void clear() {
        std::lock_guard<std::mutex> hold(lock);
        pages.clear();
        bytes = 0;
    }
    // After a context had to make a page of `size` on its own thread, a
    // thread makes two more of that size (and touches them) into the pool,
    // so the next uploads of that size take one.
    std::thread maker;
    std::atomic<bool> making{false};
    void refill(ID3D12Device* device, UINT64 size) {
        if (making.exchange(true)) return;
        if (maker.joinable()) maker.join();
        maker = std::thread([this, device, size] {
            for (int i = 0; i < 2; ++i) {
                {
                    std::lock_guard<std::mutex> hold(lock);
                    if (bytes + size > limit) break;
                }
                try {
                    auto page = uploadPage(device, size);
                    std::memset(page.ptr, 0, size_t(size));
                    created++;
                    give(std::move(page));
                } catch (...) {
                    break;
                }
            }
            making = false;
        });
    }
    void stop() {
        if (maker.joinable()) maker.join();
    }
};
struct Upload {
    using Page = UploadPage;
    std::vector<Page> pages;
    UINT64 bytes = 0;
    UploadPool* pool = nullptr;
    void reset() {
        bytes = 0;
        // Keep at most 64 MiB of pages of up to 16 MiB; the rest (the initial
        // batch of 4K texture staging) goes back to the pool.
        UINT64 kept = 0;
        std::vector<Page> keep;
        for (auto& p : pages) {
            if (p.capacity <= 16 * MiB && kept + p.capacity <= 64 * MiB) {
                kept += p.capacity;
                p.used = 0;
                keep.push_back(std::move(p));
            } else if (pool) {
                pool->give(std::move(p));
            }
        }
        pages = std::move(keep);
    }
    Slice reserve(ID3D12Device* device, UINT64 size, UINT64 alignment = 256) {
        const UINT64 mask = alignment - 1;
        bytes += size;
        for (auto& page : pages) {
            const UINT64 base = (page.used + mask) & ~mask;
            if (page.capacity >= base + size) {
                page.used = base + size;
                return {page.res.Get(), base, page.res->GetGPUVirtualAddress() + base, page.ptr + base};
            }
        }
        Page page;
        if (!pool || !pool->take(size, page)) {
            GEA_STEP("native.uploadPage")
            // Whole 8 MiB steps, so a page fits the next image of a similar size.
            const UINT64 capacity = std::max(UINT64(8 * MiB), (size + 8 * MiB - 1) & ~(8 * MiB - 1));
            page = uploadPage(device, capacity);
            if (pool) {
                pool->created++;
                if (capacity >= 32 * MiB) pool->refill(device, capacity);
            }
        }
        page.used = size;
        pages.push_back(std::move(page));
        const auto& added = pages.back();
        return {added.res.Get(), 0, added.res->GetGPUVirtualAddress(), added.ptr};
    }
    Address copy(ID3D12Device* device, const void* input, UINT64 size) {
        auto slice = reserve(device, size);
        std::memcpy(slice.data, input, size);
        return slice.address;
    }
};

// Upload row copies (copyExternalImageToTexture, writeTexture) on native
// threads. A task is split into parts of about 1 MiB of rows; workers take
// parts in queue order, and a thread that needs a task finished runs its
// unclaimed parts itself before waiting for the rest.
struct CopyTask {
    std::function<void(UINT, UINT)> rows;
    UINT count = 0, step = 1;
    UINT64 bytes = 0;
    std::atomic<UINT> next{0}, left{0};
    // The entry point charged with the worker time (entry statistics on), else null.
    EntryStat* stat = nullptr;
    UINT parts() const { return (count + step - 1) / step; }
    bool finished() const { return left.load(std::memory_order_acquire) == 0; }
};
struct CopyWorkers {
    std::mutex lock;
    std::condition_variable wake, done;
    std::deque<std::shared_ptr<CopyTask>> queue;
    std::vector<std::thread> threads;
    bool stop = false;
    std::atomic<UINT64> workerTicks{0};
    // One thread per core but the JavaScript thread's, at most eight.
    void start() {
        if (!threads.empty() || stop) return;
        const UINT n = std::clamp(std::thread::hardware_concurrency(), 2u, 9u) - 1;
        for (UINT i = 0; i < n; ++i) threads.emplace_back([this] { loop(); });
    }
    // Runs one unclaimed part of t; false once every part is claimed.
    bool runPart(CopyTask& t, bool worker) {
        const UINT part = t.next.fetch_add(1, std::memory_order_relaxed);
        if (part >= t.parts()) return false;
        const UINT64 begin = worker ? ticksNow() : 0;
        t.rows(part * t.step, std::min(t.count, (part + 1) * t.step));
        if (worker) {
            const UINT64 spent = ticksNow() - begin;
            workerTicks += spent;
            if (t.stat) t.stat->workerTicks += spent;
        }
        if (t.left.fetch_sub(1, std::memory_order_acq_rel) == 1) {
            std::lock_guard hold(lock);
            done.notify_all();
        }
        return true;
    }
    void push(const std::shared_ptr<CopyTask>& t) {
        t->left = t->parts();
        start();
        {
            std::lock_guard hold(lock);
            queue.push_back(t);
        }
        if (t->parts() > 1) wake.notify_all();
        else wake.notify_one();
    }
    // Runs t's unclaimed parts here, then waits for the ones other threads run.
    void finish(CopyTask& t) {
        while (runPart(t, false)) {}
        if (t.finished()) return;
        std::unique_lock hold(lock);
        done.wait(hold, [&] { return t.finished(); });
    }
    void loop() {
        for (;;) {
            std::shared_ptr<CopyTask> t;
            {
                std::unique_lock hold(lock);
                wake.wait(hold, [&] { return stop || !queue.empty(); });
                // Stopping runs the queue out first: pages and sources are still alive.
                if (queue.empty()) return;
                t = queue.front();
            }
            if (!runPart(*t, true)) {
                std::lock_guard hold(lock);
                if (!queue.empty() && queue.front() == t) queue.pop_front();
            }
        }
    }
    void shutdown() {
        {
            std::lock_guard hold(lock);
            stop = true;
        }
        wake.notify_all();
        for (auto& thread : threads) if (thread.joinable()) thread.join();
        threads.clear();
        for (auto& t : queue) while (runPart(*t, false)) {}
        queue.clear();
    }
};

struct Frame {
    ComPtr<ID3D12CommandAllocator> allocator;
    // Each context records into its own list: a closed list may wait for its
    // upload row copies (below) while the next context records.
    ComPtr<ID3D12GraphicsCommandList> list;
    // Row copies writing this list's upload pages; the list executes once they are done.
    std::vector<std::shared_ptr<CopyTask>> uploads;
    Heap descriptors, samplers;
    std::vector<ComPtr<ID3D12PipelineState>> retiredPipelines;
    Upload streaming, staging;
    std::vector<Resource> retired;
    UINT64 fence = 0;
    UINT viewCapacity = visibleCount;
    bool timed = false, endsFrame = false;
};


struct GpuBuffer {
    struct Converted {
        Resource resource;
        bool dirty = true;
    };
    Resource resource;
    UINT size = 0;
    std::unordered_map<UINT64, Converted> converted;
};
// DXC is optional at runtime. Use the pair shipped alongside this DLL or
// an explicit absolute SDK directory. Never search the working directory.
struct ShaderCompiler {
    HMODULE dxil = nullptr, dxc = nullptr;
    ComPtr<IDxcCompiler3> compiler;
    ComPtr<IDxcUtils> utils;
    ~ShaderCompiler() {
        compiler.Reset();
        utils.Reset();
        if (dxc) FreeLibrary(dxc);
        if (dxil) FreeLibrary(dxil);
    }
    void init(ID3D12Device* device) {
        wchar_t value[32768];
        const auto n = GetEnvironmentVariableW(L"GEA_D3D12_DXC", value, _countof(value));
        if (!n || n >= _countof(value) || !wcscmp(value, L"0")) return;
        D3D12_FEATURE_DATA_SHADER_MODEL requested{D3D_SHADER_MODEL_6_0};
        if (FAILED(device->CheckFeatureSupport(D3D12_FEATURE_SHADER_MODEL, &requested, sizeof(requested))) ||
            requested.HighestShaderModel < D3D_SHADER_MODEL_6_0) return;
        std::filesystem::path dir(value);
        if (dir == L"1") {
            HMODULE native = nullptr;
            if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                                    reinterpret_cast<LPCWSTR>(&frameCount), &native)) return;
            const auto chars = GetModuleFileNameW(native, value, _countof(value));
            if (!chars || chars >= _countof(value)) return;
            dir = std::filesystem::path(value).parent_path();
        }
        if (!dir.is_absolute()) return;
        constexpr DWORD flags = LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32;
        dxil = LoadLibraryExW((dir / "dxil.dll").c_str(), nullptr, flags);
        if (!dxil) return;
        dxc = LoadLibraryExW((dir / "dxcompiler.dll").c_str(), nullptr, flags);
        if (!dxc) return;
        const auto address = GetProcAddress(dxc, "DxcCreateInstance");
        DxcCreateInstanceProc create;
        std::memcpy(&create, &address, sizeof(create));
        if (!create || FAILED(create(CLSID_DxcUtils, IID_PPV_ARGS(&utils)))) return;
        if (FAILED(create(CLSID_DxcCompiler, IID_PPV_ARGS(&compiler)))) compiler.Reset();
    }
    const char* profile(const char* fxc) const {
        if (!compiler) return fxc;
        switch (*fxc) {
            case 'v': return "vs_6_0";
            case 'p': return "ps_6_0";
            case 'g': return "gs_6_0";
            case 'c': return "cs_6_0";
            default: throw Error("Unknown shader stage");
        }
    }
    HRESULT reflect(ID3DBlob* blob, ID3D12ShaderReflection** out) const {
        if (!compiler) return D3DReflect(blob->GetBufferPointer(), blob->GetBufferSize(), IID_PPV_ARGS(out));
        DxcBuffer code{blob->GetBufferPointer(), blob->GetBufferSize(), 0};
        return utils->CreateReflection(&code, IID_PPV_ARGS(out));
    }
    ComPtr<ID3DBlob> compile(const char* source, const char* target) const {
        DxcBuffer input{source, std::strlen(source), DXC_CP_UTF8};
        const std::wstring profileName(target, target + std::strlen(target));
        // SPIRV-Cross emits HLSL using pre-2021 vector boolean semantics.
        LPCWSTR args[]{L"-T", profileName.c_str(), L"-E", L"main", L"-HV", L"2018", L"-O3"};
        ComPtr<IDxcResult> result;
        check(compiler->Compile(&input, args, _countof(args), nullptr, IID_PPV_ARGS(&result)), "DXC compile");
        HRESULT status;
        check(result->GetStatus(&status), "DXC status");
        if (FAILED(status)) {
            ComPtr<IDxcBlobUtf8> errors;
            if (SUCCEEDED(result->GetOutput(DXC_OUT_ERRORS, IID_PPV_ARGS(&errors), nullptr)) &&
                errors && errors->GetStringLength()) throw Error(errors->GetStringPointer());
            check(status, "DXC HLSL compilation");
        }
        ComPtr<IDxcBlob> object;
        check(result->GetOutput(DXC_OUT_OBJECT, IID_PPV_ARGS(&object), nullptr), "Read DXIL");
        ComPtr<ID3DBlob> blob;
        check(D3DCreateBlob(object->GetBufferSize(), &blob), "Allocate DXIL");
        std::memcpy(blob->GetBufferPointer(), object->GetBufferPointer(), object->GetBufferSize());
        return blob;
    }
};
#include "shader-cache.inl"
struct Program {
    ComPtr<ID3DBlob> vs, ps, gs;
    std::string cachedVS, cachedPS, cachedGS;
    std::unordered_map<std::string, ComPtr<ID3D12PipelineState>> pipelines;
    const std::string* lastKey = nullptr;
    ID3D12PipelineState* lastState = nullptr;
    UINT attributes = 0;
    UINT inactiveAttributes = 0;
    UINT textures[2]{};
    bool usesRayScene = false;
    D3D_REGISTER_COMPONENT_TYPE components[32]{};
    // Transform feedback layout (stream 0) from transformFeedbackVaryings.
    std::vector<D3D12_SO_DECLARATION_ENTRY> so;
    std::vector<std::string> soNames;
    UINT soStrides[D3D12_SO_BUFFER_SLOT_COUNT]{};
    UINT soBuffers = 0;
};
struct Renderer {
    ComPtr<IDXGIFactory6> factory;
    ComPtr<ID3D12Device> device;
    ComPtr<ID3D12CommandQueue> queue;
    ComPtr<ID3D12Fence> fence;
    ComPtr<ID3D12GraphicsCommandList> cmd;
    ComPtr<ID3D12RootSignature> root;
    ComPtr<ID3D12RootSignature> unpackRoot;
    ComPtr<ID3D12PipelineState> unpackPSO;
    ComPtr<IDXGISwapChain3> chain;
    ComPtr<ID3D12QueryHeap> queries;
    Resource outputs[frameCount], screen, timestamps;
    Heap rtv;
    // Before frames: their pages go back to it, so it is destroyed after them.
    UploadPool uploadPool;
    std::thread uploadWarm;
    Frame frames[contextLimit];
    UINT contexts = 0;
    // Closed lists not yet executed, oldest first (their fence values are
    // assigned at close), and the last fence value signalled on the queue.
    std::deque<UINT> deferred;
    UINT64 executed = 0;
    CopyWorkers copyWorkers;
    // Upload row copies: run on workers (async) or finished before the call
    // returned (sync), their bytes, lists that waited to execute, and the
    // calling thread's waits for copies when a list had to execute.
    struct UploadCounters {
        UINT64 async = 0, sync = 0, bytes = 0, deferredLists = 0, waits = 0;
        double waitMs = 0, maxWaitMs = 0;
    } uploadCounters;
    // timeBeginPeriod(1) held for the renderer's life: host polls (pipelines, fences) wait 1 ms, not 15.6.
    bool timerPeriod = false;
    Frame* active = nullptr;
    HANDLE event = nullptr;
    UINT width = 0, height = 0, slot = 0, descriptorHead = 0, samplerHead = 0;
    UINT64 completed = 0, frequency = 0;
    bool tearing = false;
    // Present on the vertical blank (dxInit flag 4) instead of at once, tearing allowed.
    bool vsync = false;
    std::unordered_map<int, GpuBuffer> buffers;
    std::unordered_map<int, Program> programs;
    ShaderCompiler toolchain;
    ShaderCache cache;
    // The WebGL2 root signature, as the pipeline cache keys it.
    ShaderCache::Digest rootDigest{};
    ComPtr<ID3D12PipelineState> presentPSO;
    Heap screenView;
    using Table = std::array<UINT, kStageTextures>;
    struct TableHash {
        size_t operator()(const Table& t) const noexcept {
            size_t hash = 2166136261u;
            for (auto v : t) hash = (hash ^ v) * 16777619u;
            return hash;
        }
    };
    std::unordered_map<Table, UINT, TableHash> samplerTables;
    struct Views {
        Table ids{};
        UINT64 revision = UINT64_MAX;
        UINT base = 0;
    } viewsByStage[2];
    #include "texture.inl"
    #include "ray.inl"
    #include "feedback.inl"
    #include "queries.inl"
    #include "dlss.inl"
    #include "webgpu.inl"

    bool profiling = false;
    UINT streamMode = 1;
    // Host-side pacing counters: CPU time blocked on queue fences, command
    // list submissions and synchronous mid-frame flushes.
    struct Counters {
        double waits = 0, waitMs = 0, submits = 0, flushes = 0, reads = 0, maxWaitMs = 0;
    } counters;
    double gpuMs = 0, partialMs = 0, totalMs = 0, measuredFrames = 0;
    char name[256]{};

    ~Renderer() {
        wgStopWorkers();
        // Row copies still queued write pages the frames own: they finish first.
        copyWorkers.shutdown();
        wgStopHeapMakers();
        if (uploadWarm.joinable()) uploadWarm.join();
        uploadPool.stop();
        // A failed setup may have submitted uploads without finishing a frame.
        try { if (fence && event) waitFor(completed); } catch (...) {}
        // Retired WebGPU buffers may be placed in pooled heaps destroyed before the frames.
        for (auto& f : frames) f.retired.clear();
        dlssShutdown();
        if (event) CloseHandle(event);
        if (timerPeriod) timeEndPeriod(1);
    }
    // With GEA_D3D12_DEBUG set, report the debug layer's stored messages.
    std::string debugMessages() {
        ComPtr<ID3D12InfoQueue> info;
        if (!device || FAILED(device.As(&info))) return {};
        std::string text;
        for (UINT64 i = 0, n = info->GetNumStoredMessages(); i < n; ++i) {
            SIZE_T size = 0;
            if (FAILED(info->GetMessage(i, nullptr, &size)) || !size) continue;
            std::vector<char> storage(size);
            auto* message = reinterpret_cast<D3D12_MESSAGE*>(storage.data());
            if (SUCCEEDED(info->GetMessage(i, message, &size)) && message->Severity <= D3D12_MESSAGE_SEVERITY_WARNING)
                text.append(message->pDescription, message->DescriptionByteLength ? message->DescriptionByteLength - 1 : 0).append("\n");
        }
        info->ClearStoredMessages();
        return text;
    }
    void barrier(ID3D12Resource* resource, D3D12_RESOURCE_STATES before, D3D12_RESOURCE_STATES after) {
        D3D12_RESOURCE_BARRIER b{};
        b.Transition.pResource = resource;
        b.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
        b.Transition.StateBefore = before;
        b.Transition.StateAfter = after;
        cmd->ResourceBarrier(1, &b);
    }
    void waitFor(UINT64 value) {
        if (!value) return;
        // A list closed but held for its row copies executes now.
        if (value > executed) executeReady(value);
        if (fence->GetCompletedValue() < value) {
            LARGE_INTEGER t0, t1, f;
            QueryPerformanceCounter(&t0);
            check(fence->SetEventOnCompletion(value, event), "SetEventOnCompletion");
            require(WaitForSingleObject(event, 30000) == WAIT_OBJECT_0, "D3D12 queue timed out");
            QueryPerformanceCounter(&t1);
            QueryPerformanceFrequency(&f);
            const double ms = double(t1.QuadPart - t0.QuadPart) * 1000.0 / double(f.QuadPart);
            counters.waits++;
            counters.waitMs += ms;
            if (currentEntry) currentEntry->waitMs += ms;
            counters.maxWaitMs = std::max(counters.maxWaitMs, ms);
        }
        if (fence->GetCompletedValue() == UINT64_MAX)
            check(device->GetDeviceRemovedReason(), "D3D12 device removed");
    }
    void updateTimer(UINT index) {
        auto& f = frames[index];
        const SIZE_T offset = index * 2 * sizeof(UINT64);
        D3D12_RANGE read{offset, offset + 2 * sizeof(UINT64)};
        void* mapped = nullptr;
        check(timestamps->Map(0, &read, &mapped), "Read timestamps");
        const auto* ticks = static_cast<UINT64*>(mapped) + index * 2;
        gpuMs = static_cast<double>(ticks[1] - ticks[0]) * 1000.0 / static_cast<double>(frequency);
        D3D12_RANGE noWrite{};
        timestamps->Unmap(0, &noWrite);
        f.timed = false;
        if (profiling) {
            partialMs += gpuMs;
            if (f.endsFrame) {
                totalMs += partialMs;
                partialMs = 0;
                measuredFrames++;
            }
        }
    }
    // Asynchronous flushes rotate slots, while a synchronous readback reuses
    // one. Consume completed lists in fence order to preserve frame boundaries.
    void collectTimers(UINT64 done) {
        for (;;) {
            UINT next = contexts;
            for (UINT i = 0; i < contexts; ++i)
                if (frames[i].timed && frames[i].fence <= done &&
                    (next == contexts || frames[i].fence < frames[next].fence)) next = i;
            if (next == contexts) return;
            updateTimer(next);
        }
    }
    void drain() {
        waitFor(completed);
        collectTimers(completed);
    }
    void resetList() {
        GEA_STEP("native.resetList")
        check(active->allocator->Reset(), "Reset command allocator");
        check(cmd->Reset(active->allocator.Get(), nullptr), "Reset command list");
        descriptorHead = samplerHead = 0;
        samplerTables.clear();
        wgListBegin();
        for (auto& table : viewsByStage) table.revision = UINT64_MAX;
        cmd->EndQuery(queries.Get(), D3D12_QUERY_TYPE_TIMESTAMP, slot * 2);
        resumeQueries();
    }
    UINT addContext(UINT views) {
        GEA_STEP("native.addContext")
        auto& f = frames[contexts];
        check(device->CreateCommandAllocator(D3D12_COMMAND_LIST_TYPE_DIRECT,
              IID_PPV_ARGS(&f.allocator)), "CreateCommandAllocator");
        check(device->CreateCommandList(0, D3D12_COMMAND_LIST_TYPE_DIRECT, f.allocator.Get(), nullptr,
              IID_PPV_ARGS(&f.list)), "CreateCommandList");
        check(f.list->Close(), "Close initial command list");
        f.staging.pool = f.streaming.pool = &uploadPool;
        f.descriptors.create(device.Get(), D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV, views, true);
        f.samplers.create(device.Get(), D3D12_DESCRIPTOR_HEAP_TYPE_SAMPLER, samplerCount, true);
        f.viewCapacity = views;
        return contexts++;
    }
    // The context submitted longest ago; while that one is still on the GPU
    // and the limit allows, a new context instead of a wait.
    UINT nextContext() {
        UINT oldest = 0;
        for (UINT i = 1; i < contexts; ++i)
            if (frames[i].fence < frames[oldest].fence) oldest = i;
        if (contexts < contextLimit && frames[oldest].fence > fence->GetCompletedValue())
            return addContext(extraVisibleCount);
        return oldest;
    }
    void open() {
        if (active) return;
        slot = nextContext();
        active = &frames[slot];
        waitFor(active->fence);
        collectTimers(active->fence);
        cmd = active->list;
        // DXR builds and their barriers must be recorded on the same list.
        // initRays probes the first list, but each submission can rotate it.
        if (rayCommands) check(cmd.As(&rayCommands), "Get active ray command list");
        active->retired.clear();
        active->retiredPipelines.clear();
        active->streaming.reset();
        active->staging.reset();
        resetList();
        textureBegin();
    }
    void submit(bool endsFrame = false) {
        GEA_STEP("native.executeList")
        finishBufferUpdates();
        suspendQueries();
        cmd->EndQuery(queries.Get(), D3D12_QUERY_TYPE_TIMESTAMP, slot * 2 + 1);
        cmd->ResolveQueryData(queries.Get(), D3D12_QUERY_TYPE_TIMESTAMP, slot * 2, 2, timestamps.Get(),
            slot * 2 * sizeof(UINT64));
        check(cmd->Close(), "Close command list");
        counters.submits++;
        active->fence = ++completed;
        active->timed = true;
        active->endsFrame = endsFrame;
        // Lists execute in close order. One whose upload rows are still being
        // written waits (and the ones after it) until they are: the thread
        // goes on recording, and nothing that reads the uploaded textures can
        // run before the copies recorded ahead of it in queue order.
        for (const auto& u : active->uploads)
            if (!u->finished()) {
                uploadCounters.deferredLists++;
                break;
            }
        deferred.push_back(UINT(active - frames));
        executeReady(0);
    }
    // Executes closed lists in order: each one whose row copies are done, and
    // every one up to fence value `through`, helping with its copies first.
    void executeReady(UINT64 through) {
        while (!deferred.empty()) {
            auto& f = frames[deferred.front()];
            bool ready = true;
            for (const auto& u : f.uploads)
                if (!u->finished()) {
                    ready = false;
                    break;
                }
            if (!ready) {
                if (f.fence > through) return;
                awaitUploads(f);
            }
            ID3D12CommandList* lists[]{f.list.Get()};
            queue->ExecuteCommandLists(1, lists);
            deferred.pop_front();
            f.uploads.clear();
            executed = f.fence;
            check(queue->Signal(fence.Get(), f.fence), "Signal graphics queue");
        }
    }
    void awaitUploads(Frame& f) {
        const UINT64 begin = ticksNow();
        for (const auto& u : f.uploads) copyWorkers.finish(*u);
        LARGE_INTEGER frequencyCounter;
        QueryPerformanceFrequency(&frequencyCounter);
        const double ms = double(ticksNow() - begin) * 1000.0 / double(frequencyCounter.QuadPart);
        uploadCounters.waits++;
        uploadCounters.waitMs += ms;
        uploadCounters.maxWaitMs = std::max(uploadCounters.maxWaitMs, ms);
        if (currentEntry) currentEntry->waitMs += ms;
    }
    Slice stage(UINT64 size, UINT64 alignment = D3D12_TEXTURE_DATA_PLACEMENT_ALIGNMENT) {
        open();
        if (active->staging.bytes >= 96 * MiB) flush();
        return active->staging.reserve(device.Get(), size, alignment);
    }
    void retire(Resource& res) {
        if (res) {
            open();
            active->retired.push_back(std::move(res));
        }
    }


    void flush() {
        if (!active) return;
        counters.flushes++;
        submit();
        waitFor(active->fence);
        collectTimers(active->fence);
        active->staging.reset();
        resetList();
    }
    UINT reserveViews(UINT count) {
        open();
        require(count <= active->viewCapacity, "Too many texture views");
        if (descriptorHead + count > active->viewCapacity) flush();
        const UINT base = descriptorHead;
        descriptorHead += count;
        return base;
    }
    void init(HWND hwnd, int w, int h, bool hidden, bool chainNow = true) {
        require(w > 0 && h > 0 && w <= 16384 && h <= 16384, "Invalid dimensions");
        width = w;
        height = h;
        if (GetEnvironmentVariableW(L"GEA_D3D12_DEBUG", nullptr, 0)) {
            ComPtr<ID3D12Debug> debug;
            check(D3D12GetDebugInterface(IID_PPV_ARGS(&debug)), "Enable Graphics Tools");
            debug->EnableDebugLayer();
        }
        dlssLoad(hidden ? nullptr : hwnd);
        check(CreateDXGIFactory2(0, IID_PPV_ARGS(&factory)), "CreateDXGIFactory2");
        for (UINT i = 0;; ++i) {
            ComPtr<IDXGIAdapter1> adapter;
            auto result = factory->EnumAdapterByGpuPreference(i, DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE,
                IID_PPV_ARGS(&adapter));
            if (result == DXGI_ERROR_NOT_FOUND) break;
            check(result, "Enumerate adapter");
            DXGI_ADAPTER_DESC1 desc{};
            check(adapter->GetDesc1(&desc), "Adapter description");
            if (desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) continue;
            if (FAILED(D3D12CreateDevice(adapter.Get(), D3D_FEATURE_LEVEL_11_0,
                       IID_PPV_ARGS(&device)))) continue;
            WideCharToMultiByte(CP_UTF8, 0, desc.Description, -1, name, sizeof(name), nullptr, nullptr);
            break;
        }
        require(device.Get() != nullptr, "No hardware D3D12 adapter");
        dlssDevice();
        D3D12_COMMAND_QUEUE_DESC q{};
        createQueue(q);
        check(device->CreateFence(0, D3D12_FENCE_FLAG_NONE, IID_PPV_ARGS(&fence)), "CreateFence");
        event = CreateEventW(nullptr, FALSE, FALSE, nullptr);
        require(event != nullptr, "Cannot create fence event");
        for (UINT i = 0; i < frameCount; ++i) addContext(visibleCount);
        timerPeriod = timeBeginPeriod(1) == TIMERR_NOERROR;
        cmd = frames[0].list;
        check(queue->GetTimestampFrequency(&frequency), "Timestamp frequency");
        D3D12_QUERY_HEAP_DESC query{D3D12_QUERY_HEAP_TYPE_TIMESTAMP, contextLimit * 2, 0};
        check(device->CreateQueryHeap(&query, IID_PPV_ARGS(&queries)), "CreateQueryHeap");
        timestamps = buffer(device.Get(), contextLimit * 2 * sizeof(UINT64), D3D12_HEAP_TYPE_READBACK, destination);

        rtv.create(device.Get(), D3D12_DESCRIPTOR_HEAP_TYPE_RTV, frameCount + 1);
        screenView.create(device.Get(), D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV, 1);
        makeScreen();
        toolchain.init(device.Get());
        initRays();
        createRoot();
        cache.init(toolchain);
        cache.prepare(device.Get());
        textureInit();
        clearScreen();
        if (!hidden) setupPresentation();
        if (!hidden && chainNow) createChain(hwnd);
    }
    // The window's swap chain. dxInitAsync makes everything else on a thread
    // and this on the calling thread, which owns the window.
    void createChain(HWND hwnd) {
        {
            BOOL allowTearing = FALSE;
            tearing = SUCCEEDED(factory->CheckFeatureSupport(DXGI_FEATURE_PRESENT_ALLOW_TEARING, &allowTearing,
                sizeof(allowTearing))) && allowTearing;
            DXGI_SWAP_CHAIN_DESC1 desc{};
            desc.Width = width;
            desc.Height = height;
            desc.Format = outputFormat;
            desc.SampleDesc.Count = 1;
            desc.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
            desc.BufferCount = frameCount;
            desc.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD;
            desc.Flags = tearing ? DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING : 0;
            ComPtr<IDXGISwapChain1> swap;
            check(swapFactory()->CreateSwapChainForHwnd(swapQueue(), hwnd, &desc, nullptr, nullptr, &swap),
                  "CreateSwapChainForHwnd");
            check(swap.As(&chain), "Access swapchain");
            check(factory->MakeWindowAssociation(hwnd, DXGI_MWA_NO_ALT_ENTER), "Disable Alt+Enter");
            swapImages();
        }
    }
    void makeScreen() {
        const auto color = textureDesc(width, height, outputFormat, D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET);
        screen = allocate(device.Get(), D3D12_HEAP_TYPE_DEFAULT, color, renderable);
        device->CreateRenderTargetView(screen.Get(), nullptr, rtv.cpu(frameCount));
        device->CreateShaderResourceView(screen.Get(), nullptr, screenView.cpu(0));
    }
    void clearScreen() {
        const auto saved = drawing;
        drawing = 0;
        const float transparent[4]{};
        clearFramebuffer(ColorBit | DepthBit | StencilBit, transparent, 1, 0, -1, 0, 0, -1, -1);
        drawing = saved;
    }
    void swapImages() {
        for (UINT i = 0; i < frameCount; ++i) {
            check(chain->GetBuffer(i, IID_PPV_ARGS(&outputs[i])), "Get swapchain image");
            device->CreateRenderTargetView(outputs[i].Get(), nullptr, rtv.cpu(i));
        }
    }
    void resize(int w, int h) {
        require(w > 0 && h > 0 && w <= 16384 && h <= 16384, "Invalid drawing buffer size");
        if (width == UINT(w) && height == UINT(h)) return;
        // Only the default framebuffer belongs to the window. Keep user
        // render targets, textures, buffers and compiled pipelines alive.
        wait();
        if (chain) {
            generationResize(true, w, h);
            for (auto& output : outputs) output.Reset();
            check(chain->ResizeBuffers(frameCount, w, h, outputFormat,
                tearing ? DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING : 0), "ResizeBuffers");
            swapImages();
            generationResize(false, w, h);
        }
        width = w;
        height = h;
        makeScreen();
        auto& output = images.at(-1);
        output.resource = screen;
        output.serial = ++viewRevision;
        output.readyToSample = false;
        output.width = width;
        output.height = height;
        output.states = {renderable};
        textureStorage(-2, Renderbuffer, 1, 0x88f0, width, height, 1, 1);
        clearScreen();
    }

    // The translator emits a single std140 cbuffer for each shader stage.
    // Sampler and SRV registers are stage-local, as in the WebGL interface.
    enum Root { VertexCB, PixelCB, VertexSRV, PixelSRV, VertexSamplers, PixelSamplers, PointViewport, RaySlot };
    void createRoot() {
        D3D12_ROOT_PARAMETER params[8]{};
        D3D12_DESCRIPTOR_RANGE maps{D3D12_DESCRIPTOR_RANGE_TYPE_SRV, kStageTextures, 0, 0, 0};
        D3D12_DESCRIPTOR_RANGE samplers{D3D12_DESCRIPTOR_RANGE_TYPE_SAMPLER, kStageTextures, 0, 0, 0};
        for (int i = 0; i < 2; ++i) {
            const auto stage = i ? D3D12_SHADER_VISIBILITY_PIXEL : D3D12_SHADER_VISIBILITY_VERTEX;
            params[VertexCB + i].ParameterType = D3D12_ROOT_PARAMETER_TYPE_CBV;
            params[VertexCB + i].ShaderVisibility = stage;
            params[VertexSRV + i].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
            params[VertexSRV + i].DescriptorTable = {1, &maps};
            params[VertexSRV + i].ShaderVisibility = stage;
            params[VertexSamplers + i].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
            params[VertexSamplers + i].DescriptorTable = {1, &samplers};
            params[VertexSamplers + i].ShaderVisibility = stage;
        }
        params[PointViewport].ParameterType = D3D12_ROOT_PARAMETER_TYPE_32BIT_CONSTANTS;
        params[PointViewport].Constants = {1, 0, 2};
        params[PointViewport].ShaderVisibility = D3D12_SHADER_VISIBILITY_GEOMETRY;
        params[RaySlot].ParameterType = D3D12_ROOT_PARAMETER_TYPE_SRV;
        params[RaySlot].Descriptor = {0, 1};
        params[RaySlot].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;
        D3D12_ROOT_SIGNATURE_DESC desc{};
        desc.NumParameters = rayCommands ? _countof(params) : _countof(params) - 1;
        desc.pParameters = params;
        // Transform feedback pipelines share this signature.
        desc.Flags = D3D12_ROOT_SIGNATURE_FLAG_ALLOW_INPUT_ASSEMBLER_INPUT_LAYOUT |
            D3D12_ROOT_SIGNATURE_FLAG_ALLOW_STREAM_OUTPUT;
        ComPtr<ID3DBlob> blob, errors;
        const HRESULT result = D3D12SerializeRootSignature(&desc, D3D_ROOT_SIGNATURE_VERSION_1, &blob, &errors);
        if (FAILED(result) && errors) throw Error(static_cast<const char*>(errors->GetBufferPointer()));
        check(result, "Serialize root signature");
        check(device->CreateRootSignature(0, blob->GetBufferPointer(), blob->GetBufferSize(),
              IID_PPV_ARGS(&root)), "CreateRootSignature");
        ShaderCache::digest(blob->GetBufferPointer(), blob->GetBufferSize(), rootDigest);
    }
    ComPtr<ID3DBlob> shader(const char* source, const char* profile, std::string* fallback = nullptr,
                           bool retry = false) {
        require(source && *source, "Missing HLSL shader source");
        profile = toolchain.profile(profile);
        if (*profile == 'p' && declaresRayScene(source)) {
            require(raySupport(), "Inline ray queries need DXC SM 6.5 and DirectX Raytracing Tier 1.1");
            profile = "ps_6_5";
        }
        const auto key = cache.key(source, profile);
        if (!retry && fallback) {
            if (auto hit = cache.load(key, profile, toolchain)) {
                *fallback = source;
                return hit;
            }
        }
        const auto started = ShaderCache::nowUs();
        auto counted = [&](ComPtr<ID3DBlob> blob) {
            if (fallback || retry) {
                ++cache.stats.glMisses;
                cache.stats.glUs += ShaderCache::nowUs() - started;
                cache.save(key, blob.Get());
            }
            return blob;
        };
        if (toolchain.compiler) return counted(toolchain.compile(source, profile));
        ComPtr<ID3DBlob> code, errors;
        const HRESULT result = D3DCompile(source, std::strlen(source), profile, nullptr, nullptr,
            "main", profile, ShaderCache::flags, 0, &code, &errors);
        if (FAILED(result) && errors) throw Error(static_cast<const char*>(errors->GetBufferPointer()));
        check(result, "D3DCompile");
        return counted(code);
    }
    void deleteProgram(int id) {
        auto it = programs.find(id);
        if (it == programs.end()) return;
        open();
        for (auto& pair : it->second.pipelines)
            active->retiredPipelines.push_back(std::move(pair.second));
        programs.erase(it);
    }
    void program(int id, const char* vs, const char* ps, const char* gs = nullptr) {
        require(id > 0, "Invalid program id");
        Program p;
        if (gs) p.gs = shader(gs, "gs_5_1", &p.cachedGS);
        for (int stageIndex = 0; stageIndex < 2; ++stageIndex) {
            auto& bytecode = stageIndex ? p.ps : p.vs;
            bytecode = stageIndex ? shader(ps, "ps_5_1", &p.cachedPS) : shader(vs, "vs_5_1", &p.cachedVS);
            ComPtr<ID3D12ShaderReflection> reflection;
            check(toolchain.reflect(bytecode.Get(), reflection.GetAddressOf()), "Reflect HLSL");
            D3D12_SHADER_DESC desc{};
            check(reflection->GetDesc(&desc), "Reflect shader");
            if (!stageIndex) for (UINT i = 0; i < desc.InputParameters; ++i) {
                D3D12_SIGNATURE_PARAMETER_DESC input{};
                check(reflection->GetInputParameterDesc(i, &input), "Reflect input");
                if (input.SystemValueType != D3D_NAME_UNDEFINED) continue;
                require(!_stricmp(input.SemanticName, "TEXCOORD") && input.SemanticIndex < 32,
                        "Vertex inputs must be TEXCOORD0 through TEXCOORD31");
                p.attributes |= 1u << input.SemanticIndex;
                // D3D12 requires an element for every signature entry even
                // when the optimizer removed every read of that input.
                if (!input.ReadWriteMask) p.inactiveAttributes |= 1u << input.SemanticIndex;
                p.components[input.SemanticIndex] = input.ComponentType;
            }
            for (UINT i = 0; i < desc.BoundResources; ++i) {
                D3D12_SHADER_INPUT_BIND_DESC resource{};
                check(reflection->GetResourceBindingDesc(i, &resource), "Reflect resource");
                if (resource.Type == D3D_SIT_RTACCELERATIONSTRUCTURE) {
                    require(stageIndex == 1 && resource.Space == 1 && resource.BindPoint == 0 &&
                        resource.BindCount == 1, "Ray scene must bind to pixel shader t0, space1");
                    p.usesRayScene = true;
                    continue;
                }
                require(resource.Space == 0, "Ordinary shader resources must bind in space0");
                if (resource.Type == D3D_SIT_CBUFFER) {
                    require(resource.BindPoint == 0, "Uniform blocks must bind at b0");
                    continue;
                }
                require(resource.Type == D3D_SIT_TEXTURE || resource.Type == D3D_SIT_SAMPLER,
                        "Unsupported binding kind in graphics shader");
                require(resource.BindCount && resource.BindPoint + resource.BindCount <= kStageTextures,
                        "Program exceeds 32 textures per stage");
                p.textures[stageIndex] |= static_cast<UINT>(((1ull << resource.BindCount) - 1) << resource.BindPoint);
            }
        }
        deleteProgram(id);
        programs.emplace(id, std::move(p));
    }

    // Keep the original bytes on the GPU. A later VAO can use the buffer as
    // a raw conversion source without keeping a second copy in system memory.
    inline static const auto vertexRead =
        D3D12_RESOURCE_STATE_VERTEX_AND_CONSTANT_BUFFER | D3D12_RESOURCE_STATE_INDEX_BUFFER |
        D3D12_RESOURCE_STATE_NON_PIXEL_SHADER_RESOURCE;
    // Three issues one bufferSubData per changed interval. Stream consecutive
    // copies to the same buffer in a single COPY_DEST interval. Stage each
    // source immediately so callers may reuse or change it after the call.
    ID3D12Resource* receiving = nullptr;
    void finishBufferUpdates() {
        if (!receiving) return;
        barrier(receiving, destination, vertexRead);
        receiving = nullptr;
    }
    void bufferData(int id, int size, const void* input) {
        require(id > 0 && size >= 0, "Invalid vertex/index buffer size or handle");
        auto& dst = buffers[id];
        if (input && dst.resource && dst.size == UINT(size)) {
            subBuffer(id, 0, size, input);
            return;
        }
        finishBufferUpdates();
        retire(dst.resource);
        for (auto& pair : dst.converted) retire(pair.second.resource);
        dst = {};
        dst.size = size;
        if (!size) return;
        // A ByteAddressBuffer fetch always reads a complete 32-bit word.
        const auto padded = (UINT(size) + 3u) & ~3u;
        auto upload = stage(padded, 16);
        if (input) std::memcpy(upload.data, input, size);
        else std::memset(upload.data, 0, size);
        if (padded != UINT(size)) std::memset(upload.data + size, 0, padded - size);
        dst.resource = buffer(device.Get(), padded, D3D12_HEAP_TYPE_DEFAULT, destination);
        cmd->CopyBufferRegion(dst.resource.Get(), 0, upload.resource, upload.offset, padded);
        barrier(dst.resource.Get(), destination, vertexRead);
    }
    void subBuffer(int id, int offset, int size, const void* input) {
        auto& dst = buffers.at(id);
        require(offset >= 0 && size >= 0 && UINT64(offset) + size <= dst.size, "Sub-buffer range exceeds allocation");
        if (!size) return;
        require(input != nullptr, "Null sub-buffer upload");
        auto upload = stage(size, 16);
        std::memcpy(upload.data, input, size);
        if (receiving != dst.resource.Get()) {
            finishBufferUpdates();
            for (auto& pair : dst.converted) pair.second.dirty = true;
            receiving = dst.resource.Get();
            barrier(receiving, vertexRead, destination);
        }
        cmd->CopyBufferRegion(dst.resource.Get(), offset, upload.resource, upload.offset, size);
    }
    void deleteBuffer(int id) {
        auto it = buffers.find(id);
        if (it == buffers.end()) return;
        if (receiving == it->second.resource.Get()) finishBufferUpdates();
        retire(it->second.resource);
        for (auto& pair : it->second.converted) retire(pair.second.resource);
        buffers.erase(it);
    }

    struct Attribute {
        UINT bufferId, components, type, normalized, stride, offset, divisor, integer;
    };
    static UINT componentSize(UINT type) {
        switch (type) {
            case 0x1400: case 0x1401: return 1; // byte
            case 0x1402: case 0x1403: case 0x140b: return 2; // short/half
            case 0x1404: case 0x1405: case 0x1406: return 4; // int/float
            default: throw Error("Unsupported vertex attribute component type");
        }
    }
    static DXGI_FORMAT format(const Attribute& a) {
        static constexpr DXGI_FORMAT floats[] = {DXGI_FORMAT_R32_FLOAT, DXGI_FORMAT_R32G32_FLOAT,
            DXGI_FORMAT_R32G32B32_FLOAT, DXGI_FORMAT_R32G32B32A32_FLOAT};
        static constexpr DXGI_FORMAT u32[] = {DXGI_FORMAT_R32_UINT, DXGI_FORMAT_R32G32_UINT,
            DXGI_FORMAT_R32G32B32_UINT, DXGI_FORMAT_R32G32B32A32_UINT};
        static constexpr DXGI_FORMAT i32[] = {DXGI_FORMAT_R32_SINT, DXGI_FORMAT_R32G32_SINT,
            DXGI_FORMAT_R32G32B32_SINT, DXGI_FORMAT_R32G32B32A32_SINT};
        const auto n = a.components;
        require(n > 0 && n <= 4, "Invalid vertex attribute size");
        if (a.type == 0x1406) return floats[n - 1];
        if (a.type == 0x1404 && a.integer) return i32[n - 1];
        if (a.type == 0x1405 && a.integer) return u32[n - 1];
        // Three-component 8 and 16-bit formats require widening. Fetching
        // four lanes would expose the next vertex's x instead of default w.
        if (n == 3) return DXGI_FORMAT_UNKNOWN;
        if (a.type == 0x140b)
            return n == 1 ? DXGI_FORMAT_R16_FLOAT : n == 2 ? DXGI_FORMAT_R16G16_FLOAT : DXGI_FORMAT_R16G16B16A16_FLOAT;
        if (!a.normalized && !a.integer) return DXGI_FORMAT_UNKNOWN;
        if (a.type == 0x1400) {
            if (a.integer) return n == 1 ? DXGI_FORMAT_R8_SINT : n == 2 ? DXGI_FORMAT_R8G8_SINT : DXGI_FORMAT_R8G8B8A8_SINT;
            return n == 1 ? DXGI_FORMAT_R8_SNORM : n == 2 ? DXGI_FORMAT_R8G8_SNORM : DXGI_FORMAT_R8G8B8A8_SNORM;
        }
        if (a.type == 0x1401) {
            if (a.integer) return n == 1 ? DXGI_FORMAT_R8_UINT : n == 2 ? DXGI_FORMAT_R8G8_UINT : DXGI_FORMAT_R8G8B8A8_UINT;
            return n == 1 ? DXGI_FORMAT_R8_UNORM : n == 2 ? DXGI_FORMAT_R8G8_UNORM : DXGI_FORMAT_R8G8B8A8_UNORM;
        }
        if (a.type == 0x1402) {
            if (a.integer) return n == 1 ? DXGI_FORMAT_R16_SINT : n == 2 ? DXGI_FORMAT_R16G16_SINT : DXGI_FORMAT_R16G16B16A16_SINT;
            return n == 1 ? DXGI_FORMAT_R16_SNORM : n == 2 ? DXGI_FORMAT_R16G16_SNORM : DXGI_FORMAT_R16G16B16A16_SNORM;
        }
        if (a.type == 0x1403) {
            if (a.integer) return n == 1 ? DXGI_FORMAT_R16_UINT : n == 2 ? DXGI_FORMAT_R16G16_UINT : DXGI_FORMAT_R16G16B16A16_UINT;
            return n == 1 ? DXGI_FORMAT_R16_UNORM : n == 2 ? DXGI_FORMAT_R16G16_UNORM : DXGI_FORMAT_R16G16B16A16_UNORM;
        }
        return DXGI_FORMAT_UNKNOWN;
    }
    // Expand unsupported input formats on demand. A stream changing its
    // vertex format between draws never needs a GPU readback or CPU mirror.
    void prepareUnpack() {
        static constexpr auto source = R"(
            ByteAddressBuffer inputBytes : register(t0);
            RWByteAddressBuffer outputBytes : register(u0);
            cbuffer Layout : register(b0) {
                uint base, stride, count, lanes;
                uint width, glType, normalized, isInteger;
            }
            uint lane(uint addr) {
                uint shift = (addr & 3u) * 8u;
                uint word = inputBytes.Load(addr & ~3u) >> shift;
                [branch] if ((addr & 3u) + width > 4u)
                    word |= inputBytes.Load((addr & ~3u) + 4u) << (32u - shift);
                uint pad = 32u - width * 8u;
                uint mask = 0xffffffffu >> pad;
                word &= mask;
                if (glType == 0x140bu) return asuint(f16tof32(word));
                if (glType & 1u) {
                    if (isInteger) return word;
                    return asuint(normalized ? float(word) / float(mask) : float(word));
                }
                int value = asint(word << pad) >> pad;
                if (isInteger) return asuint(value);
                return asuint(normalized ? max(-1.0, float(value) / float(mask >> 1u)) : float(value));
            }
            [numthreads(128,1,1)]
            void main(uint3 id : SV_DispatchThreadID) {
                uint i = id.x + id.y * (65535u * 128u);
                if (i >= count) return;
                uint4 v = uint4(0,0,0,isInteger ? 1u : asuint(1.0));
                [unroll] for (uint j = 0; j < 4; ++j) {
                    [branch] if (j < lanes) v[j] = lane(base + i * stride + j * width);
                }
                outputBytes.Store4(16 * i, v);
            })";
        D3D12_ROOT_PARAMETER params[3]{};
        params[0].ParameterType = D3D12_ROOT_PARAMETER_TYPE_SRV;
        params[1].ParameterType = D3D12_ROOT_PARAMETER_TYPE_UAV;
        params[2].ParameterType = D3D12_ROOT_PARAMETER_TYPE_32BIT_CONSTANTS;
        params[2].Constants = {0, 0, 8};
        D3D12_ROOT_SIGNATURE_DESC desc{};
        desc.NumParameters = _countof(params);
        desc.pParameters = params;
        ComPtr<ID3DBlob> blob;
        check(D3D12SerializeRootSignature(&desc, D3D_ROOT_SIGNATURE_VERSION_1, &blob, nullptr),
              "Serialize attribute conversion root signature");
        check(device->CreateRootSignature(0, blob->GetBufferPointer(), blob->GetBufferSize(),
              IID_PPV_ARGS(&unpackRoot)), "Create attribute conversion root signature");
        const auto cs = shader(source, "cs_5_1");
        D3D12_COMPUTE_PIPELINE_STATE_DESC state{};
        state.pRootSignature = unpackRoot.Get();
        state.CS = code(cs);
        check(device->CreateComputePipelineState(&state, IID_PPV_ARGS(&unpackPSO)), "Create attribute conversion PSO");
    }
    DXGI_FORMAT bind(const Attribute& a, const float* defaults, D3D_REGISTER_COMPONENT_TYPE type,
                     D3D12_VERTEX_BUFFER_VIEW& vb) {
        if (!a.bufferId) {
            vb = {active->streaming.copy(device.Get(), defaults, 16), 16, 0};
            return type == D3D_REGISTER_COMPONENT_UINT32 ? DXGI_FORMAT_R32G32B32A32_UINT :
                type == D3D_REGISTER_COMPONENT_SINT32 ? DXGI_FORMAT_R32G32B32A32_SINT : DXGI_FORMAT_R32G32B32A32_FLOAT;
        }
        auto& b = buffers.at(a.bufferId);
        const auto direct = format(a);
        const UINT bytes = componentSize(a.type), widthBytes = a.components * bytes;
        const UINT stride = a.stride ? a.stride : widthBytes;
        require(stride <= D3D12_REQ_MULTI_ELEMENT_STRUCTURE_SIZE_IN_BYTES && UINT64(a.offset) + widthBytes <= b.size,
            "Vertex attribute offset or stride outside buffer");
        if (direct != DXGI_FORMAT_UNKNOWN) {
            vb = {b.resource->GetGPUVirtualAddress() + a.offset, b.size - a.offset, stride};
            return direct;
        }
        // DXGI cannot fetch RGB8, RGB16 or unnormalized integers as floats.
        // Widen each incompatible layout once per buffer mutation. Different
        // draw ranges of the same stream share the converted resource.
        static_assert(D3D12_REQ_MULTI_ELEMENT_STRUCTURE_SIZE_IN_BYTES < (1u << 12));
        const UINT offset = a.offset % stride;
        const UINT64 key = offset | (UINT64(stride) << 12) | (UINT64(a.type) << 24) |
            (UINT64(a.components) << 40) | (UINT64(!!a.integer) << 43) | (UINT64(!!a.normalized) << 44);
        auto& cached = b.converted[key];
        const auto num = 1 + (b.size - offset - widthBytes) / stride;
        require(num <= UINT_MAX / 16, "Converted vertex buffer too large");
        if (cached.dirty) {
            if (!unpackPSO) prepareUnpack();
            constexpr auto writable = D3D12_RESOURCE_STATE_UNORDERED_ACCESS;
            if (!cached.resource) cached.resource = buffer(device.Get(), num * 16, D3D12_HEAP_TYPE_DEFAULT, writable,
                D3D12_RESOURCE_FLAG_ALLOW_UNORDERED_ACCESS);
            else barrier(cached.resource.Get(), vertexRead, writable);
            const UINT layout[] = {offset, stride, num, a.components, bytes, a.type, a.normalized, a.integer};
            cmd->SetComputeRootSignature(unpackRoot.Get());
            cmd->SetPipelineState(unpackPSO.Get());
            cmd->SetComputeRootShaderResourceView(0, b.resource->GetGPUVirtualAddress());
            cmd->SetComputeRootUnorderedAccessView(1, cached.resource->GetGPUVirtualAddress());
            cmd->SetComputeRoot32BitConstants(2, _countof(layout), layout, 0);
            const UINT groups = (num + 127) / 128;
            cmd->Dispatch(std::min(groups, 65535u), (groups + 65534u) / 65535u, 1);
            barrier(cached.resource.Get(), writable, vertexRead);
            cached.dirty = false;
        }
        const UINT base = (a.offset / stride) * 16;
        vb = {cached.resource->GetGPUVirtualAddress() + base, num * 16 - base, 16};
        if (!a.integer) return DXGI_FORMAT_R32G32B32A32_FLOAT;
        return (a.type & 1) ? DXGI_FORMAT_R32G32B32A32_UINT : DXGI_FORMAT_R32G32B32A32_SINT;
    }

    struct State {
        UINT program, mode, count, first, indexBuffer, indexType, instances;
        UINT cullFace, frontFace, depthFunc, depthMask, colorMask;
        UINT eqRGB, eqAlpha, srcRGB, dstRGB, srcAlpha, dstAlpha;
        INT x, y, w, h;
        UINT scissor;
        INT sx, sy, sw, sh;
        float offsetFactor, offsetUnits, nearZ, farZ;
        float blendColor[4];
        UINT stencilFunc, stencilRef, stencilReadMask, stencilWriteMask, failOp, depthFailOp, passOp;
        UINT alphaToCoverage;
    };
    static_assert(sizeof(State) == 43 * sizeof(UINT));
    static D3D12_COMPARISON_FUNC comparison(UINT value) {
        if (!value) return D3D12_COMPARISON_FUNC_ALWAYS;
        require(value >= 0x200 && value <= 0x207, "Unknown comparison function");
        return static_cast<D3D12_COMPARISON_FUNC>(value - 0x200 + 1);
    }
    static D3D12_STENCIL_OP stencil(UINT value) {
        switch (value) {
            case 0: return D3D12_STENCIL_OP_ZERO;
            case 0x1e00: return D3D12_STENCIL_OP_KEEP;
            case 0x1e01: return D3D12_STENCIL_OP_REPLACE;
            case 0x1e02: return D3D12_STENCIL_OP_INCR_SAT;
            case 0x1e03: return D3D12_STENCIL_OP_DECR_SAT;
            case 0x150a: return D3D12_STENCIL_OP_INVERT;
            case 0x8507: return D3D12_STENCIL_OP_INCR;
            case 0x8508: return D3D12_STENCIL_OP_DECR;
            default: throw Error("Unknown stencil operation");
        }
    }
    static D3D12_BLEND_OP equation(UINT value) {
        switch (value) {
            case 0: case 0x8006: return D3D12_BLEND_OP_ADD;
            case 0x8007: return D3D12_BLEND_OP_MIN;
            case 0x8008: return D3D12_BLEND_OP_MAX;
            case 0x800a: return D3D12_BLEND_OP_SUBTRACT;
            case 0x800b: return D3D12_BLEND_OP_REV_SUBTRACT;
            default: throw Error("Unknown blend equation");
        }
    }
    static D3D12_BLEND factor(UINT value, bool alpha = false) {
        switch (value) {
            case 0: return D3D12_BLEND_ZERO;
            case 1: return D3D12_BLEND_ONE;
            case 0x300: return alpha ? D3D12_BLEND_SRC_ALPHA : D3D12_BLEND_SRC_COLOR;
            case 0x301: return alpha ? D3D12_BLEND_INV_SRC_ALPHA : D3D12_BLEND_INV_SRC_COLOR;
            case 0x302: return D3D12_BLEND_SRC_ALPHA;
            case 0x303: return D3D12_BLEND_INV_SRC_ALPHA;
            case 0x304: return D3D12_BLEND_DEST_ALPHA;
            case 0x305: return D3D12_BLEND_INV_DEST_ALPHA;
            case 0x306: return alpha ? D3D12_BLEND_DEST_ALPHA : D3D12_BLEND_DEST_COLOR;
            case 0x307: return alpha ? D3D12_BLEND_INV_DEST_ALPHA : D3D12_BLEND_INV_DEST_COLOR;
            case 0x308: return alpha ? D3D12_BLEND_ONE : D3D12_BLEND_SRC_ALPHA_SAT;
            case 0x8001: case 0x8003: return D3D12_BLEND_BLEND_FACTOR;
            case 0x8002: case 0x8004: return D3D12_BLEND_INV_BLEND_FACTOR;
            default: throw Error("Unknown blend factor");
        }
    }
    static D3D_PRIMITIVE_TOPOLOGY topology(UINT value) {
        switch (value) {
            case 0: return D3D_PRIMITIVE_TOPOLOGY_POINTLIST;
            case 1: return D3D_PRIMITIVE_TOPOLOGY_LINELIST;
            case 3: return D3D_PRIMITIVE_TOPOLOGY_LINESTRIP;
            case 4: return D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST;
            case 5: return D3D_PRIMITIVE_TOPOLOGY_TRIANGLESTRIP;
            default: throw Error("Unexpanded primitive topology");
        }
    }
    static D3D12_SHADER_BYTECODE code(const ComPtr<ID3DBlob>& b) {
        return {b->GetBufferPointer(), b->GetBufferSize()};
    }
    // A program may be drawn with many vertex layouts, target formats or
    // blend/depth states. Only immutable PSO inputs participate in the key.
    struct PipelineKey {
        UINT mode, stripIndexType, cullFace, frontFace;
        UINT depthFunc, depthMask, colorMask;
        UINT eqRGB, eqAlpha, srcRGB, dstRGB, srcAlpha, dstAlpha;
        float offsetFactor, offsetUnits;
        UINT stencilFunc, stencilReadMask, stencilWriteMask, failOp, depthFailOp, passOp;
        UINT samples, count, alphaToCoverage, stream;
        DXGI_FORMAT colors[8], depth;
        DXGI_FORMAT formats[32];
        UINT divisors[32];
    };
    ID3D12PipelineState* pipeline(Program& p, const State& s, const TargetInfo& target,
                                 const D3D12_INPUT_ELEMENT_DESC* elements, UINT num) {
        const auto strip = (s.mode == 3 || s.mode == 5) && s.indexBuffer;
        PipelineKey key{};
        key.mode = s.mode;
        key.stripIndexType = strip ? s.indexType : 0;
        key.cullFace = s.cullFace;
        key.frontFace = s.frontFace;
        key.depthFunc = s.depthFunc;
        key.depthMask = s.depthMask;
        key.colorMask = s.colorMask;
        key.eqRGB = s.eqRGB;
        key.eqAlpha = s.eqAlpha;
        key.srcRGB = s.srcRGB;
        key.dstRGB = s.dstRGB;
        key.srcAlpha = s.srcAlpha;
        key.dstAlpha = s.dstAlpha;
        key.offsetFactor = s.offsetFactor;
        key.offsetUnits = s.offsetUnits;
        key.stencilFunc = s.stencilFunc;
        key.stencilReadMask = s.stencilReadMask;
        key.stencilWriteMask = s.stencilWriteMask;
        key.failOp = s.failOp;
        key.depthFailOp = s.depthFailOp;
        key.passOp = s.passOp;
        key.samples = target.samples;
        key.count = target.count;
        key.alphaToCoverage = target.samples > 1 && s.alphaToCoverage;
        key.stream = streamMode;
        key.depth = target.depth;
        for (UINT i = 0; i < target.count; ++i) key.colors[i] = target.colors[i];
        for (UINT i = 0; i < num; ++i) {
            key.formats[i] = elements[i].Format;
            key.divisors[i] = elements[i].InstanceDataStepRate;
        }
        if (p.lastKey && !std::memcmp(p.lastKey->data(), &key, sizeof(key))) return p.lastState;
        const auto it = p.pipelines.try_emplace(std::string(reinterpret_cast<const char*>(&key), sizeof(key))).first;
        auto& pipeline = it->second;
        if (pipeline) {
            p.lastKey = &it->first;
            return p.lastState = pipeline.Get();
        }
        D3D12_GRAPHICS_PIPELINE_STATE_DESC desc{};
        desc.pRootSignature = root.Get();
        desc.VS = code(p.vs);
        desc.PS = code(p.ps);
        // Captured points keep their original vertices: no sprite expansion.
        if (s.mode == 0 && p.gs && streamMode < 2) desc.GS = code(p.gs);
        if (streamMode >= 2) {
            desc.StreamOutput = {p.so.data(), UINT(p.so.size()), p.soStrides, p.soBuffers,
                streamMode == 3 ? D3D12_SO_NO_RASTERIZED_STREAM : 0};
        }
        desc.InputLayout = {elements, num};
        desc.PrimitiveTopologyType = s.mode == 0 ? D3D12_PRIMITIVE_TOPOLOGY_TYPE_POINT :
            s.mode <= 3 ? D3D12_PRIMITIVE_TOPOLOGY_TYPE_LINE : D3D12_PRIMITIVE_TOPOLOGY_TYPE_TRIANGLE;
        if (strip) desc.IBStripCutValue = s.indexType == 0x1403 ?
            D3D12_INDEX_BUFFER_STRIP_CUT_VALUE_0xFFFF : D3D12_INDEX_BUFFER_STRIP_CUT_VALUE_0xFFFFFFFF;
        desc.SampleMask = UINT_MAX;
        desc.SampleDesc.Count = target.samples;
        desc.NumRenderTargets = target.count;
        for (UINT i = 0; i < target.count; ++i) desc.RTVFormats[i] = target.colors[i];
        desc.DSVFormat = target.depth;
        auto& raster = desc.RasterizerState;
        raster.FillMode = D3D12_FILL_MODE_SOLID;
        raster.CullMode = s.mode < 4 ? D3D12_CULL_MODE_NONE : s.cullFace == 0x0405 ? D3D12_CULL_MODE_BACK :
            s.cullFace == 0x0404 ? D3D12_CULL_MODE_FRONT : D3D12_CULL_MODE_NONE;
        // The translated shader negates clip-space Y so GL row zero is
        // physical row zero. Winding in render-target space is reversed.
        raster.FrontCounterClockwise = s.frontFace == 0x0900;
        raster.DepthClipEnable = TRUE;
        raster.MultisampleEnable = target.samples > 1;
        raster.DepthBias = static_cast<INT>(std::round(s.offsetUnits));
        raster.SlopeScaledDepthBias = s.offsetFactor;
        auto& depthState = desc.DepthStencilState;
        depthState.DepthEnable = target.depth != DXGI_FORMAT_UNKNOWN && s.depthFunc != 0;
        depthState.DepthWriteMask = depthState.DepthEnable && s.depthMask ?
            D3D12_DEPTH_WRITE_MASK_ALL : D3D12_DEPTH_WRITE_MASK_ZERO;
        depthState.DepthFunc = comparison(s.depthFunc);
        depthState.StencilEnable = s.stencilFunc &&
            (target.depth == DXGI_FORMAT_D24_UNORM_S8_UINT || target.depth == DXGI_FORMAT_D32_FLOAT_S8X24_UINT);
        depthState.StencilReadMask = static_cast<UINT8>(s.stencilReadMask);
        depthState.StencilWriteMask = static_cast<UINT8>(s.stencilWriteMask);
        depthState.FrontFace = depthState.BackFace = {
            stencil(s.failOp), stencil(s.depthFailOp), stencil(s.passOp), comparison(s.stencilFunc)};
        desc.BlendState.AlphaToCoverageEnable = key.alphaToCoverage;
        auto& blend = desc.BlendState.RenderTarget[0];
        blend.BlendEnable = s.eqRGB != 0;
        blend.SrcBlend = factor(s.srcRGB);
        blend.DestBlend = factor(s.dstRGB);
        blend.BlendOp = equation(s.eqRGB);
        blend.SrcBlendAlpha = factor(s.srcAlpha, true);
        blend.DestBlendAlpha = factor(s.dstAlpha, true);
        blend.BlendOpAlpha = equation(s.eqAlpha);
        blend.LogicOp = D3D12_LOGIC_OP_NOOP;
        blend.RenderTargetWriteMask = static_cast<UINT8>(s.colorMask);
        if (streamMode == 3) {
            // Nothing is rasterized: no pixel stage, targets or depth test.
            desc.PS = {};
            desc.NumRenderTargets = 0;
            std::fill(std::begin(desc.RTVFormats), std::end(desc.RTVFormats), DXGI_FORMAT_UNKNOWN);
            desc.DSVFormat = DXGI_FORMAT_UNKNOWN;
            desc.DepthStencilState = {};
            desc.BlendState.AlphaToCoverageEnable = FALSE;
            desc.RasterizerState.MultisampleEnable = FALSE;
        }
        HRESULT result = cache.graphics(device.Get(), desc, rootDigest, pipeline);
        if (FAILED(result) && SUCCEEDED(device->GetDeviceRemovedReason()) &&
            (!p.cachedVS.empty() || !p.cachedPS.empty() || !p.cachedGS.empty())) {
            // Never strand a player behind cached bytecode rejected by a
            // driver. Rebuild once from the original shader source.
            if (!p.cachedVS.empty()) p.vs = shader(p.cachedVS.c_str(), "vs_5_1", nullptr, true);
            if (!p.cachedPS.empty()) p.ps = shader(p.cachedPS.c_str(), "ps_5_1", nullptr, true);
            if (!p.cachedGS.empty()) p.gs = shader(p.cachedGS.c_str(), "gs_5_1", nullptr, true);
            p.cachedVS.clear();
            p.cachedPS.clear();
            p.cachedGS.clear();
            desc.VS = code(p.vs);
            desc.PS = streamMode == 3 ? D3D12_SHADER_BYTECODE{} : code(p.ps);
            if (s.mode == 0 && p.gs && streamMode < 2) desc.GS = code(p.gs);
            result = cache.graphics(device.Get(), desc, rootDigest, pipeline);
        }
        if (FAILED(result)) {
            const auto reason = debugMessages();
            if (!reason.empty()) throw Error("CreateGraphicsPipelineState: " + reason);
        }
        check(result, "CreateGraphicsPipelineState");
        p.lastKey = &it->first;
        return p.lastState = pipeline.Get();
    }

    UINT samplerTable(const Table& key, const Table& ids) {
        auto [it, added] = samplerTables.try_emplace(key, samplerHead);
        if (added) {
            D3D12_CPU_DESCRIPTOR_HANDLE src[kStageTextures]{};
            for (UINT i = 0; i < kStageTextures; ++i) src[i] = samplerFor(ids[i]);
            const auto dst = active->samplers.cpu(samplerHead);
            constexpr UINT count = kStageTextures;
            device->CopyDescriptors(1, &dst, &count, count, src, nullptr, D3D12_DESCRIPTOR_HEAP_TYPE_SAMPLER);
            samplerHead += count;
        }
        return it->second;
    }
    void bindTextures(const Program& program, const int* textureIds) {
        // A blit can temporarily replace the root signature and heaps.
        // Rebind these every draw, but reuse the immutable descriptor tables
        // until either the source changes or a new command list starts.
        Table keys[2], ids[2]{};
        const UINT fallback = static_cast<UINT>(samplerStamp(0));
        UINT viewsNeeded = 0, samplersNeeded = 0;
        for (UINT i = 0; i < 2; ++i) {
            if (!program.textures[i]) continue;
            keys[i].fill(fallback);
            for (UINT j = 0; j < kStageTextures; ++j) {
                if (!textureIds || !(program.textures[i] & (1u << j))) continue;
                const int id = textureIds[i * kStageTextures + j];
                ids[i][j] = id;
                if (id) keys[i][j] = static_cast<UINT>(samplerStamp(id));
            }
            if (samplerHead + 2 * kStageTextures > samplerCount && !samplerTables.count(keys[i])) samplersNeeded += kStageTextures;
            const auto& table = viewsByStage[i];
            if (table.revision != viewRevision || table.ids != ids[i]) viewsNeeded += kStageTextures;
        }
        if (descriptorHead + viewsNeeded > (active ? active->viewCapacity : visibleCount) ||
            samplerHead + samplersNeeded > samplerCount) flush();
        UINT samplers[2]{};
        for (UINT i = 0; i < 2; ++i) {
            if (!program.textures[i]) continue;
            samplers[i] = samplerTable(keys[i], ids[i]);
            auto& table = viewsByStage[i];
            if (table.revision == viewRevision && table.ids == ids[i]) {
                // Rendering into a texture changes its resource state, even
                // though its descriptor may still be valid.
                for (auto id : ids[i]) if (id) srvFor(id);
                continue;
            }
            D3D12_CPU_DESCRIPTOR_HANDLE src[kStageTextures]{};
            for (UINT j = 0; j < kStageTextures; ++j) src[j] = srvFor(ids[i][j]);
            constexpr UINT count = kStageTextures;
            table = {ids[i], viewRevision, reserveViews(count)};
            const auto dst = active->descriptors.cpu(table.base);
            device->CopyDescriptors(1, &dst, &count, count, src, nullptr, D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV);
        }
        ID3D12DescriptorHeap* heaps[]{active->descriptors.heap.Get(), active->samplers.heap.Get()};
        cmd->SetDescriptorHeaps(2, heaps);
        cmd->SetGraphicsRootSignature(root.Get());
        for (UINT i = 0; i < 2; ++i) {
            if (!program.textures[i]) continue;
            cmd->SetGraphicsRootDescriptorTable(VertexSRV + i, active->descriptors.gpu(viewsByStage[i].base));
            cmd->SetGraphicsRootDescriptorTable(VertexSamplers + i, active->samplers.gpu(samplers[i]));
        }
    }
    Address uniformBuffer(const void* data, int bytes) {
        require(bytes >= 0 && bytes <= 65536 && (bytes == 0 || data), "Invalid uniform buffer");
        if (!bytes) return 0;
        return active->streaming.copy(device.Get(), data, bytes);
    }
    void draw(const State& s, const Attribute* attribs, const float* defaults, const void* vs, int vsBytes,
              const void* ps, int psBytes, const int* textureIds) {
        if (!s.w || !s.h || !s.count || !s.instances || (s.cullFace == 0x0408 && s.mode >= 4)) return;
        auto& p = programs.at(s.program);
        const UINT stream = feedbackMode(p);
        if (!stream) return;
        if (p.usesRayScene) require(boundRayId != 0, "Pixel shader requires a bound ray scene");
        open();
        finishBufferUpdates();
        D3D12_INPUT_ELEMENT_DESC elements[32]{};
        D3D12_VERTEX_BUFFER_VIEW views[32]{};
        UINT num = 0;
        for (UINT i = 0; i < 32; ++i) {
            if (!(p.attributes & (1u << i))) continue;
            require(attribs && defaults, "Missing vertex bindings");
            const Attribute fallback{};
            const auto& a = p.inactiveAttributes & (1u << i) ? fallback : attribs[i];
            const auto fmt = bind(a, defaults + i * 4, p.components[i], views[num]);
            const auto divisor = a.bufferId ? a.divisor : 0;
            elements[num] = {"TEXCOORD", i, fmt, num, 0,
                divisor ? D3D12_INPUT_CLASSIFICATION_PER_INSTANCE_DATA : D3D12_INPUT_CLASSIFICATION_PER_VERTEX_DATA,
                divisor};
            ++num;
        }
        bindTextures(p, textureIds);
        if (p.usesRayScene) cmd->SetGraphicsRootShaderResourceView(RaySlot,
            rayScenes.at(boundRayId).top->GetGPUVirtualAddress());
        const auto target = targets();
        streamMode = stream;
        struct Reset { UINT& mode; ~Reset() { mode = 1; } } reset{streamMode};
        cmd->SetPipelineState(pipeline(p, s, target, elements, num));
        if (stream >= 2) bindFeedbackTargets(p);
        cmd->IASetPrimitiveTopology(topology(s.mode));
        if (num) cmd->IASetVertexBuffers(0, num, views);
        const auto b0 = uniformBuffer(vs, vsBytes);
        const auto b1 = vs == ps && vsBytes == psBytes ? b0 : uniformBuffer(ps, psBytes);
        if (b0) cmd->SetGraphicsRootConstantBufferView(VertexCB, b0);
        if (b1) cmd->SetGraphicsRootConstantBufferView(PixelCB, b1);
        const D3D12_VIEWPORT vp{float(s.x), float(s.y), float(s.w), float(s.h), s.nearZ, s.farZ};
        if (s.mode == 0 && p.gs && stream < 2) cmd->SetGraphicsRoot32BitConstants(PointViewport, 2, &vp.Width, 0);
        D3D12_RECT rect{0, 0, LONG(target.width), LONG(target.height)};
        if (s.scissor) {
            rect.left = std::clamp(LONG(s.sx), 0L, rect.right);
            rect.top = std::clamp(LONG(s.sy), 0L, rect.bottom);
            rect.right = std::clamp(LONG(s.sx + s.sw), rect.left, rect.right);
            rect.bottom = std::clamp(LONG(s.sy + s.sh), rect.top, rect.bottom);
        }
        cmd->RSSetViewports(1, &vp);
        cmd->RSSetScissorRects(1, &rect);
        cmd->OMSetStencilRef(s.stencilRef);
        if (s.srcRGB == 0x8003 || s.srcRGB == 0x8004 || s.dstRGB == 0x8003 || s.dstRGB == 0x8004) {
            const float a = s.blendColor[3], color[4]{a, a, a, a};
            cmd->OMSetBlendFactor(color);
        } else cmd->OMSetBlendFactor(s.blendColor);
        if (!s.indexBuffer) {
            cmd->DrawInstanced(s.count, s.instances, s.first, 0);
            return;
        }
        auto& b = buffers.at(s.indexBuffer);
        require(s.indexType == 0x1403 || s.indexType == 0x1405, "Index width must be 16 or 32 bits");
        const UINT size = s.indexType == 0x1403 ? 2 : 4;
        require(s.first % size == 0 && UINT64(s.first) + UINT64(s.count) * size <= b.size, "Index range outside buffer");
        const D3D12_INDEX_BUFFER_VIEW indices{b.resource->GetGPUVirtualAddress(), b.size,
            size == 2 ? DXGI_FORMAT_R16_UINT : DXGI_FORMAT_R32_UINT};
        cmd->IASetIndexBuffer(&indices);
        cmd->DrawIndexedInstanced(s.count, s.instances, s.first / size, 0, 0);
    }

    // Only the window needs top-left display coordinates. Keeping the rest
    // of the renderer in GL row order also keeps framebuffer copies, pixel
    // readback, storage uploads, viewport and scissor in a single convention.
    void setupPresentation() {
        static constexpr auto vsSource = R"(
            float4 main(uint id : SV_VertexID) : SV_Position {
                float2 uv = float2((id << 1) & 2, id & 2);
                return float4(uv * float2(2,-2) + float2(-1,1), 0, 1);
            })";
        static constexpr auto psSource = R"(
            Texture2D<float4> image : register(t0);
            float4 main(float4 position : SV_Position) : SV_Target {
                uint width, height;
                image.GetDimensions(width, height);
                return image.Load(int3(int(position.x), int(height) - 1 - int(position.y), 0));
            })";
        Program p;
        p.vs = shader(vsSource, "vs_5_1");
        p.ps = shader(psSource, "ps_5_1");
        State s{};
        s.mode = 4;
        s.colorMask = 15;
        TargetInfo target;
        target.count = 1;
        target.colors[0] = outputFormat;
        presentPSO = pipeline(p, s, target, nullptr, 0);
    }
    void flipToWindow() {
        const auto index = chain->GetCurrentBackBufferIndex();
        const auto base = reserveViews(kStageTextures);
        const auto dst = active->descriptors.cpu(base);
        device->CopyDescriptorsSimple(1, dst, screenView.cpu(0), D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV);
        auto* output = outputs[index].Get();
        barrier(screen.Get(), renderable, readable);
        barrier(output, D3D12_RESOURCE_STATE_PRESENT, renderable);
        const auto color = rtv.cpu(index);
        cmd->OMSetRenderTargets(1, &color, FALSE, nullptr);
        const D3D12_VIEWPORT vp{0, 0, float(width), float(height), 0, 1};
        const D3D12_RECT rect{0, 0, LONG(width), LONG(height)};
        cmd->RSSetViewports(1, &vp);
        cmd->RSSetScissorRects(1, &rect);
        ID3D12DescriptorHeap* heaps[]{active->descriptors.heap.Get()};
        cmd->SetDescriptorHeaps(1, heaps);
        cmd->SetGraphicsRootSignature(root.Get());
        cmd->SetGraphicsRootDescriptorTable(PixelSRV, active->descriptors.gpu(base));
        cmd->SetPipelineState(presentPSO.Get());
        cmd->IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        cmd->DrawInstanced(3, 1, 0, 0);
        barrier(output, renderable, D3D12_RESOURCE_STATE_PRESENT);
        barrier(screen.Get(), readable, renderable);
    }
    void finishList(bool endsFrame = false) {
        if (!active) return;
        submit(endsFrame);
        active = nullptr;
    }
    void present() {
        open();
        textureEnd();
        if (chain) flipToWindow();
        finishList(true);
        // Presenting is a queue operation: every list before it executes first.
        executeReady(completed);
        presentMarker(true);
        if (chain) check(chain->Present(vsync ? 1 : 0, tearing && !vsync ? DXGI_PRESENT_ALLOW_TEARING : 0), "Present");
        presentMarker(false);
    }
    void wait() {
        finishList();
        drain();
    }
    void resetGpuStats() {
        wait();
        profiling = true;
        partialMs = totalMs = measuredFrames = 0;
    }
    UINT signal() {
        if (!completed) open();
        finishList();
        return static_cast<UINT>(completed);
    }
    int complete(UINT value, bool block) {
        require(value && value <= completed, "Invalid queue fence");
        executeReady(0);
        if (block) waitFor(value);
        auto done = fence->GetCompletedValue();
        if (done == UINT64_MAX) check(device->GetDeviceRemovedReason(), "D3D12 device removed");
        collectTimers(done);
        return done >= value ? 1 : 2;
    }
};

// The desktop host uses one renderer on its command thread. No exception
// or transient std::string is allowed to cross the Node FFI boundary.
std::unique_ptr<Renderer> renderer;
char errorMessage[8192]{};
template<class F> int invoke(F f) noexcept {
    try {
        f();
        return 1;
    } catch (const std::exception& e) {
        std::snprintf(errorMessage, sizeof(errorMessage), "%s", e.what());
    } catch (...) {
        std::snprintf(errorMessage, sizeof(errorMessage), "Unknown native renderer error");
    }
    return 0;
}
Renderer& api() {
    require(renderer != nullptr, "D3D12 renderer is not initialized");
    return *renderer;
}
// dxInitAsync: a renderer being made on its own thread (device, queue,
// command contexts, DXC, caches and, with flag 8, the WebGPU layer's pools).
struct PendingInit {
    std::thread thread;
    std::unique_ptr<Renderer> made;
    std::atomic<int> state{0};  // 0 working, 1 made, -1 failed (error)
    std::string error;
    HWND hwnd = nullptr;
    bool hidden = true;
};
std::unique_ptr<PendingInit> pendingInit;
void dropPendingInit() {
    if (!pendingInit) return;
    if (pendingInit->thread.joinable()) pendingInit->thread.join();
    pendingInit.reset();
}
} // namespace

#define EXPORT extern "C" __declspec(dllexport)
EXPORT const char* dxError() { return errorMessage; }
EXPORT const char* dxName() { return renderer ? renderer->name : ""; }
EXPORT const char* dxCompiler() {
    if (!renderer) return "";
    return renderer->toolchain.compiler ? "DXC SM6.0" : "FXC SM5.1";
}
EXPORT double dxGpuMs() { return renderer ? renderer->gpuMs : 0; }
EXPORT int dxResetGpuStats() { return invoke([]{ api().resetGpuStats(); }); }
EXPORT double dxGpuFrames() { return renderer ? renderer->measuredFrames : 0; }
EXPORT double dxGpuTotalMs() { return renderer ? renderer->totalMs : 0; }
EXPORT int dxCounters(double* out) {
    return invoke([&]{
        const auto& c = api().counters;
        const double values[]{c.waits, c.waitMs, c.submits, c.flushes, c.reads, c.maxWaitMs};
        std::memcpy(out, values, sizeof(values));
    });
}
EXPORT int dxProgramFeedback(int id, const char* layout) {
    return invoke([&]{ api().programFeedback(id, layout); });
}
EXPORT int dxBeginFeedback(UINT mode, const UINT* slots, UINT count) {
    return invoke([&]{ api().beginFeedback(mode, slots, count); });
}
EXPORT int dxPauseFeedback(int paused) { return invoke([&]{ api().pauseFeedback(paused != 0); }); }
EXPORT int dxEndFeedback() { return invoke([]{ api().endFeedback(); }); }
EXPORT int dxRasterizerDiscard(int on) { return invoke([&]{ api().feedback.discard = on != 0; }); }
EXPORT int dxCopyBuffer(int src, double srcOffset, int dst, double dstOffset, double size) {
    return invoke([&]{ api().copyBuffer(src, UINT64(srcOffset), dst, UINT64(dstOffset), UINT64(size)); });
}
EXPORT int dxBufferRead(int id, double offset, double size, BYTE* out) {
    return invoke([&]{ api().readBuffer(id, UINT64(offset), UINT64(size), out); });
}
EXPORT UINT dxCacheHits() { return renderer ? renderer->cache.hits : 0; }
// flags: 1 = no swap chain, 2 = start Streamline for GEA_dlss, 4 = vsync.
EXPORT int dxInit(HWND hwnd, int w, int h, int flags) {
    return invoke([&]{
        require(!renderer, "D3D12 renderer is already initialized");
        auto r = std::make_unique<Renderer>();
        r->dlssRequested = (flags & 2) != 0;
        r->vsync = (flags & 4) != 0;
        r->init(hwnd, w, h, (flags & 1) != 0);
        renderer = std::move(r);
    });
}
// As dxInit, on a thread: answers at once; dxInitPoll reports the outcome.
// Flag 8 also attaches the WebGPU layer there (descriptor pools, upload pages).
EXPORT int dxInitAsync(HWND hwnd, int w, int h, int flags) {
    return invoke([&]{
        require(!renderer && !pendingInit, "D3D12 renderer is already initialized");
        auto pending = std::make_unique<PendingInit>();
        pending->made = std::make_unique<Renderer>();
        pending->made->dlssRequested = (flags & 2) != 0;
        pending->made->vsync = (flags & 4) != 0;
        pending->hwnd = hwnd;
        pending->hidden = (flags & 1) != 0;
        const bool attach = (flags & 8) != 0;
        PendingInit* p = pending.get();
        pending->thread = std::thread([p, w, h, attach] {
            try {
                p->made->init(p->hwnd, w, h, p->hidden, false);
                if (attach) p->made->wgAttach();
                p->state = 1;
            } catch (const std::exception& e) {
                p->error = e.what();
                p->state = -1;
            } catch (...) {
                p->error = "Unknown native renderer error";
                p->state = -1;
            }
        });
        pendingInit = std::move(pending);
    });
}
// 0 while dxInitAsync's thread works; 1 once the renderer is ready (the
// window's swap chain is made here, on the calling thread); -1 when it failed
// (dxError says why).
EXPORT int dxInitPoll() {
    if (!pendingInit) {
        if (renderer) return 1;
        std::snprintf(errorMessage, sizeof(errorMessage), "%s", "No renderer is being created");
        return -1;
    }
    if (!pendingInit->state.load()) return 0;
    pendingInit->thread.join();
    auto pending = std::move(pendingInit);
    if (pending->state < 0) {
        std::snprintf(errorMessage, sizeof(errorMessage), "%s", pending->error.c_str());
        invoke([&]{ pending->made.reset(); });
        return -1;
    }
    return invoke([&]{
        if (!pending->hidden) pending->made->createChain(pending->hwnd);
        renderer = std::move(pending->made);
    }) ? 1 : -1;
}
EXPORT int dxProgram(int id, const char* vs, const char* ps) {
    return invoke([&]{ api().program(id, vs, ps); });
}
EXPORT int dxPointProgram(int id, const char* vs, const char* ps, const char* gs) {
    return invoke([&]{ api().program(id, vs, ps, gs); });
}
EXPORT int dxDeleteProgram(int id) { return invoke([&]{ api().deleteProgram(id); }); }
EXPORT UINT dxRaySupport() { return renderer && renderer->raySupport() ? 1u : 0u; }
EXPORT int dxRayBuild(int id, int vertexCount, const float* xyz, int indexCount, const UINT* indices) {
    return invoke([&]{ api().buildRayScene(id, vertexCount, xyz, indexCount, indices); });
}
EXPORT int dxRayBind(int id) { return invoke([&]{ api().bindRayScene(id); }); }
EXPORT int dxRayDelete(int id) { return invoke([&]{ api().deleteRayScene(id); }); }
EXPORT int dxBuffer(int id, int size, const void* data) {
    return invoke([&]{ api().bufferData(id, size, data); });
}
EXPORT int dxSubBuffer(int id, int offset, int size, const void* data) {
    return invoke([&]{ api().subBuffer(id, offset, size, data); });
}
EXPORT int dxDeleteBuffer(int id) { return invoke([&]{ api().deleteBuffer(id); }); }
EXPORT int dxDraw(const Renderer::State* state, const Renderer::Attribute* attrs, const float* defaults,
                  const void* vs, int vsBytes, const void* ps, int psBytes, const int* textures) {
    return invoke([&]{
        require(state != nullptr, "Missing draw state");
        api().draw(*state, attrs, defaults, vs, vsBytes, ps, psBytes, textures);
    });
}
EXPORT int dxFlush() { return invoke([]{ api().finishList(); }); }
EXPORT int dxWait() { return invoke([]{ api().wait(); }); }
EXPORT int dxPresent() { return invoke([]{ api().present(); }); }
EXPORT UINT dxFence() {
    UINT result = 0;
    invoke([&]{ result = api().signal(); });
    return result;
}
EXPORT int dxComplete(UINT value, int block) {
    int result = 0;
    invoke([&]{ result = api().complete(value, block != 0); });
    return result;
}
EXPORT int dxClose() { return invoke([]{ dropPendingInit(); renderer.reset(); }); }
// Tests: removes the device (ID3D12Device5::RemoveDevice), as a driver reset would.
EXPORT int dxRemoveDevice() {
    return invoke([]{
        ComPtr<ID3D12Device5> device5;
        check(api().device.As(&device5), "ID3D12Device5");
        device5->RemoveDevice();
    });
}
// The close from process.on('exit'): as dxClose, without waiting for Streamline.
EXPORT int dxCloseAtExit() {
    closingAtExit = true;
    return invoke([]{ dropPendingInit(); renderer.reset(); });
}
// A process can end with the renderer open: process.exit, an uncaught error,
// a closed window. At termination (reserved != nullptr) the other threads are
// gone and DLLs this one loaded (dxcompiler.dll, Streamline) may already be
// detached, so releasing the renderer's COM and DXC objects would crash the
// exit. The OS reclaims all of it: leave the renderer. FreeLibrary of this
// DLL (reserved == nullptr) still destroys it normally.
BOOL WINAPI DllMain(HINSTANCE, DWORD reason, LPVOID reserved) {
    if (reason == DLL_PROCESS_DETACH && reserved) {
        (void)renderer.release();
        (void)pendingInit.release();
    }
    return TRUE;
}
EXPORT int dxResize(int w, int h) { return invoke([&]{ api().resize(w, h); }); }
#include "texture-api.inl"
#include "queries-api.inl"
#include "dlss-api.inl"
#include "webgpu-api.inl"
