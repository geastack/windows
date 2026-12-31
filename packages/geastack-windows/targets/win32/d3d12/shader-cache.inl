// Optional on-disk cache, one folder for both front ends: WebGL2 bytecode
// (<key>.dxil/.dxbc), WebGPU DXIL (<key>.wgdxil), WGSL translations written
// by webgpu-device.mts (<key>.wgsl) and pipeline state blobs (<key>.pso)
// from ID3D12PipelineState::GetCachedBlob, keyed by adapter and driver too.
// Failed cache I/O falls through to the compiler; a bad entry reads as a
// miss and is replaced by the next save. Writes are a temp file renamed over
// the entry, so another process reads an old entry, a new one or none. The
// folder is trimmed to maxBytes (GEA_D3D12_CACHE_MAX), least recently used
// first: a hit refreshes the entry's time.
struct ShaderCache {
    using Digest = std::array<BYTE, 32>;
    static constexpr DWORD maxBlob = 16 * 1024 * 1024;
    static constexpr UINT flags = D3DCOMPILE_OPTIMIZATION_LEVEL1;
    struct Header {
        char magic[8] = {'G','E','A','D','X','B','C',1};
        DWORD compilerMS = 0, compilerLS = 0;
        DWORD options = flags;
        Digest key{}, data{};
        DWORD bytes = 0;
    };
    static_assert(sizeof(Header) == 88);
    struct File {
        HANDLE handle = INVALID_HANDLE_VALUE;
        ~File() { if (handle != INVALID_HANDLE_VALUE) CloseHandle(handle); }
        bool read(void* data, DWORD size) {
            DWORD n = 0;
            return ReadFile(handle, data, size, &n, nullptr) && n == size;
        }
        bool write(const void* data, DWORD size) {
            DWORD n = 0;
            return WriteFile(handle, data, size, &n, nullptr) && n == size;
        }
    };
    struct Key {
        Header header;
        std::filesystem::path path;
    };

    std::filesystem::path directory;
    Header metadata;
    UINT hits = 0;
    void init(const ShaderCompiler& compiler) noexcept {
        try {
            wchar_t path[32768];
            const auto n = GetEnvironmentVariableW(L"GEA_D3D12_CACHE", path, _countof(path));
            if (!n || n >= _countof(path)) return;
            auto dir = std::filesystem::absolute(path);
            // Query the version of the compiler actually loaded into this
            // process, including app-local redistributables.
            const auto module = compiler.compiler ? compiler.dxc : GetModuleHandleW(D3DCOMPILER_DLL_W);
            if (compiler.compiler) {
                metadata.magic[5] = 'I';
                metadata.magic[6] = 'L';
                metadata.options = 2018u << 8 | 3u; // HLSL 2018, -O3
            }
            if (!module) return;
            const auto chars = GetModuleFileNameW(module, path, _countof(path));
            if (chars == 0 || chars >= _countof(path)) return;
            DWORD ignored = 0;
            DWORD size = GetFileVersionInfoSizeW(path, &ignored);
            if (!size) return;
            std::vector<BYTE> version(size);
            if (!GetFileVersionInfoW(path, 0, size, version.data())) return;
            void* value = nullptr;
            UINT bytes = 0;
            if (!VerQueryValueW(version.data(), L"\\", &value, &bytes) || bytes < sizeof(VS_FIXEDFILEINFO)) return;
            const auto& info = *static_cast<const VS_FIXEDFILEINFO*>(value);
            metadata.compilerMS = info.dwFileVersionMS;
            metadata.compilerLS = info.dwFileVersionLS;
            std::filesystem::create_directories(dir);
            directory = std::move(dir);
        } catch (...) {} // Cache is optional even if the configured directory is read-only.
    }
    static bool digest(const void* data, size_t size, Digest& result) {
        return size <= ULONG_MAX && BCryptHash(BCRYPT_SHA256_ALG_HANDLE, nullptr, 0,
            const_cast<PUCHAR>(static_cast<const BYTE*>(data)), ULONG(size),
            result.data(), ULONG(result.size())) >= 0;
    }
    Key key(const char* source, const char* profile) const noexcept {
        if (directory.empty()) return {};
        try {
            Key entry;
            entry.header = metadata;
            std::string input(reinterpret_cast<const char*>(&metadata), sizeof(metadata));
            input.append(profile).append("\0main\0", 6).append(source);
            if (!digest(input.data(), input.size(), entry.header.key)) return {};
            static constexpr char hex[] = "0123456789abcdef";
            std::string name;
            for (const BYTE b : entry.header.key) {
                name += hex[b >> 4];
                name += hex[b & 15];
            }
            entry.path = directory / (name + (metadata.magic[5] == 'I' ? ".dxil" : ".dxbc"));
            return entry;
        } catch (...) { return {}; }
    }
    ComPtr<ID3DBlob> load(const Key& entry, const char* profile, const ShaderCompiler& compiler) {
        if (entry.path.empty()) return {};
        File file{CreateFileW(entry.path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_DELETE,
            nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr)};
        if (file.handle == INVALID_HANDLE_VALUE) return {};
        Header header;
        LARGE_INTEGER size{};
        if (!GetFileSizeEx(file.handle, &size) || !file.read(&header, sizeof(header)) ||
            std::memcmp(&header, &entry.header, offsetof(Header, data)) ||
            header.bytes < 32 || header.bytes > maxBlob ||
            size.QuadPart != static_cast<LONGLONG>(sizeof(header) + header.bytes)) return {};
        ComPtr<ID3DBlob> code;
        if (FAILED(D3DCreateBlob(header.bytes, &code))) return {};
        auto* data = code->GetBufferPointer();
        Digest hash;
        if (!file.read(data, header.bytes) || !digest(data, header.bytes, hash) ||
            hash != header.data || std::memcmp(data, "DXBC", 4)) return {};
        ComPtr<ID3D12ShaderReflection> reflection;
        D3D12_SHADER_DESC desc{};
        const auto stage = *profile == 'v' ? D3D12_SHVER_VERTEX_SHADER :
            *profile == 'p' ? D3D12_SHVER_PIXEL_SHADER : D3D12_SHVER_GEOMETRY_SHADER;
        if (FAILED(compiler.reflect(code.Get(), reflection.GetAddressOf())) ||
            FAILED(reflection->GetDesc(&desc)) || D3D12_SHVER_GET_TYPE(desc.Version) != UINT(stage) ||
            D3D12_SHVER_GET_MAJOR(desc.Version) != UINT(profile[3] - '0') ||
            D3D12_SHVER_GET_MINOR(desc.Version) != UINT(profile[5] - '0')) return {};
        ++hits;
        touch(entry.path);
        return code;
    }
    void save(const Key& entry, ID3DBlob* code) const noexcept {
        if (entry.path.empty() || code->GetBufferSize() > maxBlob) return;
        try {
            Header header = entry.header;
            header.bytes = DWORD(code->GetBufferSize());
            if (!digest(code->GetBufferPointer(), header.bytes, header.data)) return;
            auto temp = entry.path.wstring() + L"." + std::to_wstring(GetCurrentProcessId()) +
                L"." + std::to_wstring(GetCurrentThreadId()) + L"." + std::to_wstring(GetTickCount64()) + L".tmp";
            bool ok;
            {
                File file{CreateFileW(temp.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW,
                    FILE_ATTRIBUTE_NORMAL, nullptr)};
                if (file.handle == INVALID_HANDLE_VALUE) return;
                ok = file.write(&header, sizeof(header)) && file.write(code->GetBufferPointer(), header.bytes);
            }
            if (!ok || !MoveFileExW(temp.c_str(), entry.path.c_str(), MOVEFILE_REPLACE_EXISTING))
                DeleteFileW(temp.c_str());
        } catch (...) {}
    }
    // ---- Keyed blobs and pipeline state ----
    // Bump when anything that shapes a WebGPU DXIL or PSO entry changes
    // outside its key (compile arguments, root signature conventions).
    static constexpr char layerVersion[] = "gea-d3d12 cache 1";
    struct BlobHeader {
        char magic[8] = {'G','E','A','B','L','O','B',1};
        Digest key{}, data{};
        UINT64 bytes = 0;
    };
    static_assert(sizeof(BlobHeader) == 80);
    // Counters for wgStats. Times are microseconds.
    struct Stats {
        std::atomic<UINT64> dxilHits{0}, dxilMisses{0}, psoHits{0}, psoMisses{0}, psoRejected{0}, wgslHits{0},
            wgslMisses{0}, compileUs{0}, psoUs{0}, loadUs{0}, wgslUs{0}, written{0}, evicted{0}, corrupt{0},
            glMisses{0}, glUs{0};  // WebGL2 program bytecode compiled (its hits are `hits`)
    } stats;
    UINT64 maxBytes = 512 * 1024 * 1024;
    // VendorId, DeviceId, SubSysId, Revision and the user-mode driver version.
    std::array<UINT, 6> adapter{};
    std::mutex trimming;
    std::atomic<UINT64> sinceTrim{0};

    static UINT64 nowUs() noexcept {
        LARGE_INTEGER t{}, f{};
        QueryPerformanceCounter(&t);
        QueryPerformanceFrequency(&f);
        return UINT64(double(t.QuadPart) * 1e6 / double(f.QuadPart));
    }
    // Field by field: descriptor structs have padding.
    struct Hasher {
        std::string bytes;
        template<class T> void num(T v) {
            static_assert(std::is_arithmetic_v<T> || std::is_enum_v<T>);
            bytes.append(reinterpret_cast<const char*>(&v), sizeof(v));
        }
        void text(std::string_view v) {
            num(UINT64(v.size()));
            bytes.append(v);
        }
        void data(const void* p, size_t size) {
            num(UINT64(size));
            if (p && size) bytes.append(static_cast<const char*>(p), size);
        }
        void code(const D3D12_SHADER_BYTECODE& c) { data(c.pShaderBytecode, c.BytecodeLength); }
    };
    // After init(): the size bound, the adapter identity, and a trim.
    void prepare(ID3D12Device* device) noexcept {
        if (directory.empty()) return;
        try {
            wchar_t value[64];
            const auto n = GetEnvironmentVariableW(L"GEA_D3D12_CACHE_MAX", value, _countof(value));
            if (n && n < _countof(value)) {
                const UINT64 bound = _wcstoui64(value, nullptr, 10);
                if (bound) maxBytes = bound;
            }
            ComPtr<IDXGIFactory4> factory;
            ComPtr<IDXGIAdapter1> found;
            if (SUCCEEDED(CreateDXGIFactory1(IID_PPV_ARGS(&factory))) &&
                SUCCEEDED(factory->EnumAdapterByLuid(device->GetAdapterLuid(), IID_PPV_ARGS(&found)))) {
                DXGI_ADAPTER_DESC1 desc{};
                LARGE_INTEGER driver{};
                found->GetDesc1(&desc);
                found->CheckInterfaceSupport(__uuidof(IDXGIDevice), &driver);
                adapter = {desc.VendorId, desc.DeviceId, desc.SubSysId, desc.Revision, UINT(UINT64(driver.QuadPart) >> 32),
                    UINT(driver.QuadPart)};
            }
            trim();
        } catch (...) {}
    }
    // The key of a blob: the layer version, the compiler build and the input.
    bool blobKey(const char* kind, const std::string& input, Digest& key) const noexcept {
        if (directory.empty()) return false;
        try {
            Hasher h;
            h.text(layerVersion);
            h.text(kind);
            h.data(&metadata, sizeof(metadata));
            h.data(input.data(), input.size());
            return digest(h.bytes.data(), h.bytes.size(), key);
        } catch (...) { return false; }
    }
    std::filesystem::path blobPath(const Digest& key, const char* ext) const {
        static constexpr char hex[] = "0123456789abcdef";
        std::string name;
        for (const BYTE b : key) {
            name += hex[b >> 4];
            name += hex[b & 15];
        }
        return directory / (name + "." + ext);
    }
    // A hit is the most recently used entry.
    static void touch(const std::filesystem::path& path) noexcept {
        File file{CreateFileW(path.c_str(), FILE_WRITE_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr)};
        if (file.handle == INVALID_HANDLE_VALUE) return;
        FILETIME now;
        GetSystemTimeAsFileTime(&now);
        SetFileTime(file.handle, nullptr, nullptr, &now);
    }
    ComPtr<ID3DBlob> loadBlob(const Digest& key, const char* ext) noexcept {
        if (directory.empty()) return {};
        try {
            const auto path = blobPath(key, ext);
            ComPtr<ID3DBlob> blob;
            {
                File file{CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
                    FILE_ATTRIBUTE_NORMAL, nullptr)};
                if (file.handle == INVALID_HANDLE_VALUE) return {};
                BlobHeader header;
                const BlobHeader want;
                LARGE_INTEGER size{};
                Digest hash;
                if (!GetFileSizeEx(file.handle, &size) || !file.read(&header, sizeof(header)) ||
                    std::memcmp(header.magic, want.magic, sizeof(want.magic)) || header.key != key || !header.bytes ||
                    header.bytes > maxBlob || size.QuadPart != LONGLONG(sizeof(header) + header.bytes) ||
                    FAILED(D3DCreateBlob(SIZE_T(header.bytes), &blob)) ||
                    !file.read(blob->GetBufferPointer(), DWORD(header.bytes)) ||
                    !digest(blob->GetBufferPointer(), SIZE_T(header.bytes), hash) || hash != header.data) {
                    ++stats.corrupt;
                    return {};
                }
            }
            touch(path);
            return blob;
        } catch (...) { return {}; }
    }
    void saveBlob(const Digest& key, const char* ext, const void* data, size_t size) noexcept {
        if (directory.empty() || !size || size > maxBlob) return;
        try {
            BlobHeader header;
            header.key = key;
            header.bytes = size;
            if (!digest(data, size, header.data)) return;
            const auto path = blobPath(key, ext);
            const auto temp = path.wstring() + L"." + std::to_wstring(GetCurrentProcessId()) + L"." +
                std::to_wstring(GetCurrentThreadId()) + L"." + std::to_wstring(GetTickCount64()) + L".tmp";
            bool ok;
            {
                File file{CreateFileW(temp.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr)};
                if (file.handle == INVALID_HANDLE_VALUE) return;
                ok = file.write(&header, sizeof(header)) && file.write(data, DWORD(size));
            }
            if (!ok || !MoveFileExW(temp.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING)) {
                DeleteFileW(temp.c_str());
                return;
            }
            ++stats.written;
            if ((sinceTrim += sizeof(header) + size) > maxBytes / 8) trim();
        } catch (...) {}
    }
    // Entries are <hex key>.<ext>; anything else in the folder is left alone.
    // Over maxBytes, the least recently used go until a quarter is free. A
    // temp file an hour old belongs to a writer that died.
    void trim() noexcept {
        std::unique_lock lock(trimming, std::try_to_lock);
        if (!lock.owns_lock() || directory.empty()) return;
        sinceTrim = 0;
        try {
            namespace fs = std::filesystem;
            struct Entry { fs::path path; UINT64 size; fs::file_time_type time; };
            std::vector<Entry> entries;
            UINT64 total = 0;
            const auto now = fs::file_time_type::clock::now();
            std::error_code ec;
            for (fs::directory_iterator it(directory, ec), end; !ec && it != end; it.increment(ec)) {
                std::error_code e;
                if (!it->is_regular_file(e) || e) continue;
                const auto name = it->path().filename().wstring();
                const auto dot = name.find(L'.');
                if (dot < 32 || name.find_first_not_of(L"0123456789abcdef") != dot) continue;
                const auto time = it->last_write_time(e);
                if (e) continue;
                if (name.size() > 4 && !name.compare(name.size() - 4, 4, L".tmp")) {
                    if (now - time > std::chrono::hours(1)) fs::remove(it->path(), e);
                    continue;
                }
                const UINT64 size = it->file_size(e);
                if (e) continue;
                entries.push_back({it->path(), size, time});
                total += size;
            }
            if (total <= maxBytes) return;
            std::sort(entries.begin(), entries.end(), [](const Entry& a, const Entry& b) { return a.time < b.time; });
            for (const auto& entry : entries) {
                if (total <= maxBytes - maxBytes / 4) break;
                std::error_code e;
                if (fs::remove(entry.path, e)) {
                    total -= entry.size;
                    ++stats.evicted;
                }
            }
        } catch (...) {}
    }
    static void describe(Hasher& h, const D3D12_GRAPHICS_PIPELINE_STATE_DESC& d) {
        h.code(d.VS);
        h.code(d.PS);
        h.code(d.DS);
        h.code(d.HS);
        h.code(d.GS);
        const auto& so = d.StreamOutput;
        h.num(so.NumEntries);
        for (UINT i = 0; i < so.NumEntries; ++i) {
            const auto& e = so.pSODeclaration[i];
            h.num(e.Stream);
            h.text(e.SemanticName ? e.SemanticName : "");
            h.num(e.SemanticIndex);
            h.num(e.StartComponent);
            h.num(e.ComponentCount);
            h.num(e.OutputSlot);
        }
        h.num(so.NumStrides);
        for (UINT i = 0; i < so.NumStrides; ++i) h.num(so.pBufferStrides[i]);
        h.num(so.RasterizedStream);
        const auto& b = d.BlendState;
        h.num(b.AlphaToCoverageEnable);
        h.num(b.IndependentBlendEnable);
        for (const auto& t : b.RenderTarget) {
            h.num(t.BlendEnable);
            h.num(t.LogicOpEnable);
            h.num(t.SrcBlend);
            h.num(t.DestBlend);
            h.num(t.BlendOp);
            h.num(t.SrcBlendAlpha);
            h.num(t.DestBlendAlpha);
            h.num(t.BlendOpAlpha);
            h.num(t.LogicOp);
            h.num(t.RenderTargetWriteMask);
        }
        h.num(d.SampleMask);
        const auto& r = d.RasterizerState;
        h.num(r.FillMode);
        h.num(r.CullMode);
        h.num(r.FrontCounterClockwise);
        h.num(r.DepthBias);
        h.num(r.DepthBiasClamp);
        h.num(r.SlopeScaledDepthBias);
        h.num(r.DepthClipEnable);
        h.num(r.MultisampleEnable);
        h.num(r.AntialiasedLineEnable);
        h.num(r.ForcedSampleCount);
        h.num(r.ConservativeRaster);
        const auto& s = d.DepthStencilState;
        h.num(s.DepthEnable);
        h.num(s.DepthWriteMask);
        h.num(s.DepthFunc);
        h.num(s.StencilEnable);
        h.num(s.StencilReadMask);
        h.num(s.StencilWriteMask);
        for (const auto* f : {&s.FrontFace, &s.BackFace}) {
            h.num(f->StencilFailOp);
            h.num(f->StencilDepthFailOp);
            h.num(f->StencilPassOp);
            h.num(f->StencilFunc);
        }
        h.num(d.InputLayout.NumElements);
        for (UINT i = 0; i < d.InputLayout.NumElements; ++i) {
            const auto& e = d.InputLayout.pInputElementDescs[i];
            h.text(e.SemanticName ? e.SemanticName : "");
            h.num(e.SemanticIndex);
            h.num(e.Format);
            h.num(e.InputSlot);
            h.num(e.AlignedByteOffset);
            h.num(e.InputSlotClass);
            h.num(e.InstanceDataStepRate);
        }
        h.num(d.IBStripCutValue);
        h.num(d.PrimitiveTopologyType);
        h.num(d.NumRenderTargets);
        for (const auto f : d.RTVFormats) h.num(f);
        h.num(d.DSVFormat);
        h.num(d.SampleDesc.Count);
        h.num(d.SampleDesc.Quality);
        h.num(d.NodeMask);
        h.num(d.Flags);
    }
    // Pipeline state through the cache: a stored blob for this adapter and
    // driver is handed to the driver as CachedPSO. A blob the driver rejects
    // (D3D12_ERROR_ADAPTER_NOT_FOUND, D3D12_ERROR_DRIVER_VERSION_MISMATCH,
    // E_INVALIDARG) falls back to a full compile, whose blob replaces it.
    template<class Desc, class Create>
    HRESULT pipeline(Hasher& h, Desc& desc, Create create, ComPtr<ID3D12PipelineState>& out) {
        Digest key{};
        bool keyed = false;
        if (!directory.empty()) {
            for (const UINT v : adapter) h.num(v);
            keyed = blobKey("pso", h.bytes, key);
        }
        if (keyed) {
            const auto start = nowUs();
            if (auto blob = loadBlob(key, "pso")) {
                desc.CachedPSO = {blob->GetBufferPointer(), blob->GetBufferSize()};
                const HRESULT hr = create(desc);
                desc.CachedPSO = {};
                if (SUCCEEDED(hr)) {
                    ++stats.psoHits;
                    stats.loadUs += nowUs() - start;
                    return hr;
                }
                ++stats.psoRejected;
                out.Reset();
            }
        }
        const auto start = nowUs();
        const HRESULT hr = create(desc);
        stats.psoUs += nowUs() - start;
        ++stats.psoMisses;
        ComPtr<ID3DBlob> blob;
        if (SUCCEEDED(hr) && keyed && SUCCEEDED(out->GetCachedBlob(&blob)) && blob)
            saveBlob(key, "pso", blob->GetBufferPointer(), blob->GetBufferSize());
        return hr;
    }
    HRESULT graphics(ID3D12Device* device, D3D12_GRAPHICS_PIPELINE_STATE_DESC& desc, const Digest& root,
                     ComPtr<ID3D12PipelineState>& out) {
        Hasher h;
        h.text("graphics");
        h.data(root.data(), root.size());
        describe(h, desc);
        return pipeline(h, desc, [&](const D3D12_GRAPHICS_PIPELINE_STATE_DESC& d) {
            return device->CreateGraphicsPipelineState(&d, IID_PPV_ARGS(&out)); }, out);
    }
    HRESULT compute(ID3D12Device* device, D3D12_COMPUTE_PIPELINE_STATE_DESC& desc, const Digest& root,
                    ComPtr<ID3D12PipelineState>& out) {
        Hasher h;
        h.text("compute");
        h.data(root.data(), root.size());
        h.code(desc.CS);
        h.num(desc.NodeMask);
        h.num(desc.Flags);
        return pipeline(h, desc, [&](const D3D12_COMPUTE_PIPELINE_STATE_DESC& d) {
            return device->CreateComputePipelineState(&d, IID_PPV_ARGS(&out)); }, out);
    }
};
