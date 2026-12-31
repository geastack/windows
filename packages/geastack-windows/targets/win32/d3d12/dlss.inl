// Included inside Renderer. NVIDIA DLSS through Streamline's manual hooking:
// the renderer keeps its native D3D12 and DXGI interfaces and routes only the
// hooked calls (command queue and swap chain creation, Present and the swap
// chain methods) through Streamline proxies. Super resolution runs in
// viewport 1 in this backend's GL row order. Frame generation runs in
// viewport 0 on copies flipped to the window's row order, because it pairs
// them with the back buffer, which flipToWindow writes top row first.
HWND window = nullptr;
// Streamline costs seconds at start-up and shutdown, so contexts opt in.
bool dlssRequested = false;
std::string dlssReason, dlssJson;
struct DlssCaps {
    bool scaling = false, denoising = false, generation = false, reflex = false;
    UINT generatedMax = 0;
    std::vector<std::pair<std::string, std::string>> versions;
} dlssCaps;
int dlssMode = 0;
bool denoising = false;
UINT dlssWidth = 0, dlssHeight = 0;
bool generating = false;
// WebGPU textures lent to DLSS appear in `images` at and below this id (webgpu-dlss.inl).
static constexpr int dlssAliasBase = -1000;
double presentedFrames = 0, generatedFrames = 0, presentsSinceQuery = 0;

void dlssNote(const std::string& why) {
    if (!dlssReason.empty()) dlssReason += "; ";
    dlssReason += why;
}
static void demand(bool ok, const std::string& why) {
    if (!ok) throw Error(why);
}
std::string unavailable(const char* feature) const {
    return std::string(feature) + " is unavailable: " + (dlssReason.empty() ? "not supported" : dlssReason);
}
const char* dlssInfo() {
    auto quote = [](std::string& out, const std::string& s) {
        out += '"';
        for (unsigned char c : s) {
            if (c < 0x20) {
                char escaped[8];
                std::snprintf(escaped, sizeof(escaped), "\\u%04x", c);
                out += escaped;
                continue;
            }
            if (c == '"' || c == '\\') out += '\\';
            out += char(c);
        }
        out += '"';
    };
    auto flag = [](bool b) { return b ? "true" : "false"; };
    auto& j = dlssJson;
    j = std::string("{\"superResolution\":") + flag(dlssCaps.scaling) +
        ",\"rayReconstruction\":" + flag(dlssCaps.denoising) +
        ",\"frameGeneration\":" + flag(dlssCaps.generation) +
        ",\"maxGeneratedFrames\":" + std::to_string(dlssCaps.generation ? dlssCaps.generatedMax : 0) +
        ",\"reflex\":" + flag(dlssCaps.reflex) + ",\"reason\":";
    quote(j, dlssReason);
    j += ",\"versions\":{";
    for (size_t i = 0; i < dlssCaps.versions.size(); i++) {
        if (i) j += ',';
        quote(j, dlssCaps.versions[i].first);
        j += ':';
        quote(j, dlssCaps.versions[i].second);
    }
    j += "}}";
    return j.c_str();
}
static bool validDlssMode(int mode) { return mode >= 0 && mode <= 6 && mode != 5; }

// Frame data packed by dlss.mjs: 16 scalars, then four column-major
// WebGL matrices (projection, view, previous projection, previous view).
struct DlssFrame {
    UINT width = 0, height = 0;
    float jitterX = 0, jitterY = 0, nearZ = 0, farZ = 0, fov = 0, preExposure = 1;
    bool reset = false, upperLeft = false, zeroToOne = false;
    const float* matrices = nullptr;
};
static DlssFrame dlssFrame(const float* f) {
    require(f != nullptr, "Missing DLSS frame data");
    for (int i = 0; i < 80; i++) require(std::isfinite(f[i]), "DLSS frame data must be finite");
    require(f[0] >= 1 && f[1] >= 1 && f[0] <= 16384 && f[1] <= 16384, "Invalid DLSS render size");
    require(f[4] > 0 && f[5] > f[4] && f[8] > 0, "Invalid DLSS camera range or pre-exposure");
    DlssFrame d;
    d.width = UINT(f[0]);
    d.height = UINT(f[1]);
    d.jitterX = f[2];
    d.jitterY = f[3];
    d.nearZ = f[4];
    d.farZ = f[5];
    d.fov = f[6];
    d.reset = f[7] != 0;
    d.preExposure = f[8];
    d.upperLeft = f[9] != 0;
    d.zeroToOne = f[10] != 0;
    d.matrices = f + 16;
    return d;
}

// Present markers bracket the real Present, so frame generation can match
// the presented frame with its constants. User present markers are ignored.
void presentMarker(bool start) {
#if GEA_STREAMLINE
    if (start && !chain) heartbeat();
    sl::FrameToken* token = slToken;
    if (dlssCaps.reflex && (token || streamline.token(token, &frameIndex) == sl::Result::eOk)) {
        slToken = token;
        streamline.marker(start ? sl::PCLMarker::ePresentStart : sl::PCLMarker::ePresentEnd, *token);
    }
    if (!start) {
        frameIndex++;
        slToken = nullptr;
    }
#endif
    if (!start) presentsSinceQuery++;
}
void dlssStatistics(double* out) {
    require(out != nullptr, "Missing statistics output");
    double presents = presentsSinceQuery;
    presentsSinceQuery = 0;
#if GEA_STREAMLINE
    sl::DLSSGState state{};
    if (generating && streamline.generationState &&
        streamline.generationState(generationViewport, state, nullptr) == sl::Result::eOk) {
        // Counts every frame shown since the last query, generated or not.
        const double shown = state.numFramesActuallyPresented;
        generatedFrames += std::max(0.0, shown - presents);
        presents = shown;
    }
#endif
    presentedFrames += presents;
    out[0] = presentedFrames;
    out[1] = generatedFrames;
}

#if !GEA_STREAMLINE
void dlssLoad(HWND hwnd) {
    window = hwnd;
    if (!dlssRequested) {
        dlssReason = "DLSS was not requested for this context (pass dlss: true)";
        return;
    }
    dlssReason = "gea-d3d12.dll was built without the Streamline SDK headers (set GEA_STREAMLINE_ROOT and rebuild)";
}
void dlssDevice() {}
void createQueue(const D3D12_COMMAND_QUEUE_DESC& q) {
    check(device->CreateCommandQueue(&q, IID_PPV_ARGS(&queue)), "CreateCommandQueue");
}
IDXGIFactory2* swapFactory() { return factory.Get(); }
ID3D12CommandQueue* swapQueue() { return queue.Get(); }
void dlssShutdown() {}
void generationResize(bool, UINT, UINT) {}
void dlssRenderSize(int w, int h, int mode, bool, UINT* out) {
    require(out && w > 0 && h > 0 && w <= 16384 && h <= 16384 && validDlssMode(mode), "Invalid DLSS output size or mode");
    out[0] = out[1] = 0;
}
void dlssConfigure(int mode, int w, int h, bool, bool denoise) {
    require(validDlssMode(mode) && w > 0 && h > 0 && w <= 16384 && h <= 16384, "Invalid DLSS configuration");
    demand(!mode, unavailable("DLSS super resolution"));
    demand(!denoise, unavailable("DLSS ray reconstruction"));
}
void dlssEvaluate(const int*, const float* data) {
    dlssFrame(data);
    throw Error(unavailable("DLSS super resolution"));
}
void dlssConstants(const int*, const float* data) { dlssFrame(data); }
void dlssFrameGeneration(bool on, int) { demand(!on, unavailable("DLSS frame generation")); }
void dlssHudless() {}
void dlssReflex(int mode) {
    require(mode >= 0 && mode <= 2, "Invalid Reflex mode");
    demand(!mode, unavailable("Reflex"));
}
void dlssMarker(int marker) { require(marker >= 0 && marker <= 5, "Invalid Reflex marker"); }
#else
Streamline streamline;
ComPtr<ID3D12Device> slDevice;
ComPtr<ID3D12CommandQueue> slQueue;
ComPtr<IDXGIFactory2> slFactory;
sl::FrameToken* slToken = nullptr;
uint32_t frameIndex = 0;
const sl::ViewportHandle generationViewport{0u}, scalingViewport{1u};
sl::DLSSOptions scaling;
sl::DLSSDOptions denoiser;
sl::DLSSGOptions generation;
int reflexMode = 0;
Resource dlssOutput, flippedDepth, flippedMotion, hudless;
ComPtr<IDXGISwapChain1> beat;
bool beatFailed = false;
Heap flipTargets;
Program flipProgram;
std::wstring pluginDirectory;
const wchar_t* pluginPaths[1]{};

static std::string slResult(const char* call, sl::Result r) {
    std::string text = std::string(call) + " returned " + sl::getResultAsStr(r);
    if (*streamlineLog) text += std::string(" (") + streamlineLog + ")";
    return text;
}
static void slCheck(sl::Result r, const char* call) {
    if (r != sl::Result::eOk) throw Error(slResult(call, r));
}
sl::FrameToken& frameToken() {
    if (!slToken) slCheck(streamline.token(slToken, &frameIndex), "slGetNewFrameToken");
    return *slToken;
}

// Streamline runs its per-frame bookkeeping (frame counter, garbage
// collection of retired resources and recycled tag copies) when the proxy
// swap chain presents. A context without a window presents nothing, so it
// presents a tiny composition swap chain, which needs no window or desktop,
// once per frame instead. Nothing ever shows it.
void heartbeat() {
    if (!slQueue || beatFailed) return;
    if (!beat) {
        DXGI_SWAP_CHAIN_DESC1 desc{};
        desc.Width = desc.Height = 16;
        desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        desc.SampleDesc.Count = 1;
        desc.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
        desc.BufferCount = 2;
        desc.Scaling = DXGI_SCALING_STRETCH;
        desc.SwapEffect = DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL;
        desc.AlphaMode = DXGI_ALPHA_MODE_IGNORE;
        // Streamline's factory proxy does not wrap composition swap chains,
        // so the native one is upgraded to a proxy explicitly.
        ComPtr<IDXGISwapChain1> native;
        void* proxy = nullptr;
        const HRESULT created = factory->CreateSwapChainForComposition(queue.Get(), &desc, nullptr, &native);
        if (SUCCEEDED(created) && (proxy = native.Get(), streamline.upgrade(&proxy) == sl::Result::eOk) &&
            proxy != native.Get()) {
            // The proxy holds its own reference to the native swap chain.
            beat.Attach(static_cast<IDXGISwapChain1*>(proxy));
        } else {
            beatFailed = true;
            char why[160];
            std::snprintf(why, sizeof(why),
                          "this context cannot present (HRESULT 0x%08lX), so Streamline's per-frame cleanup does not run",
                          static_cast<unsigned long>(created));
            dlssNote(why);
            return;
        }
    }
    // Never blocks the frame: a full queue only drops this present.
    beat->Present(0, DXGI_PRESENT_DO_NOT_WAIT);
}

// slInit must precede every hooked call, so it runs before the factory exists.
void dlssLoad(HWND hwnd) {
    window = hwnd;
    wchar_t value[8]{};
    if (GetEnvironmentVariableW(L"GEA_STREAMLINE", value, _countof(value)) && !wcscmp(value, L"0")) {
        dlssReason = "Streamline is disabled by GEA_STREAMLINE=0";
        return;
    }
    if (!dlssRequested) {
        dlssReason = "DLSS was not requested for this context (pass dlss: true)";
        return;
    }
    HMODULE self = nullptr;
    static wchar_t path[32768];
    DWORD chars = 0;
    if (GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                           reinterpret_cast<LPCWSTR>(&frameCount), &self))
        chars = GetModuleFileNameW(self, path, _countof(path));
    if (!chars || chars >= _countof(path)) {
        dlssReason = "Cannot locate gea-d3d12.dll";
        return;
    }
    if (Streamline::stuck) {
        dlssReason = "a previous Streamline shutdown in this process did not return";
        return;
    }
    const auto directory = std::filesystem::path(path).parent_path();
    const auto interposer = directory / L"sl.interposer.dll";
    std::error_code missing;
    if (!std::filesystem::exists(interposer, missing)) {
        dlssReason = "Streamline is not installed: sl.interposer.dll and the DLSS libraries are not beside gea-d3d12.dll";
        return;
    }
    // Development builds of Streamline are unsigned. Release builds carry
    // NVIDIA's signature, which also protects against a planted DLL.
    if (!GetEnvironmentVariableW(L"GEA_STREAMLINE_UNSIGNED", nullptr, 0) &&
        !sl::security::verifyEmbeddedSignature(interposer.c_str())) {
        dlssReason = "sl.interposer.dll is not signed by NVIDIA (GEA_STREAMLINE_UNSIGNED=1 accepts development builds)";
        return;
    }
    if (!streamline.load(interposer)) {
        dlssReason = "sl.interposer.dll does not export the Streamline 2 API";
        return;
    }
    pluginDirectory = directory.wstring();
    pluginPaths[0] = pluginDirectory.c_str();
    static const sl::Feature features[]{sl::kFeatureDLSS, sl::kFeatureDLSS_RR, sl::kFeatureDLSS_G, sl::kFeatureReflex,
                                        sl::kFeaturePCL};
    sl::Preferences preferences{};
    preferences.logMessageCallback = streamlineMessage;
    wchar_t level[4]{};
    if (GetEnvironmentVariableW(L"GEA_STREAMLINE_LOG", level, _countof(level))) {
        streamlineEcho = true;
        preferences.logLevel = level[0] == L'2' ? sl::LogLevel::eVerbose : sl::LogLevel::eDefault;
    }
    preferences.pathsToPlugins = pluginPaths;
    preferences.numPathsToPlugins = 1;
    // No over-the-air updates: the libraries installed beside the DLL run.
    preferences.flags = sl::PreferenceFlags::eDisableCLStateTracking | sl::PreferenceFlags::eUseManualHooking |
        sl::PreferenceFlags::eUseFrameBasedResourceTagging;
    preferences.featuresToLoad = features;
    preferences.numFeaturesToLoad = _countof(features);
    preferences.engine = sl::EngineType::eCustom;
    preferences.engineVersion = "1.0";
    preferences.projectId = "6f3c2b1e-9a54-4d27-8e1b-5c0d7a9f4e62";
    preferences.renderAPI = sl::RenderAPI::eD3D12;
    streamlineLog[0] = 0;
    const auto result = streamline.init(preferences, sl::kSDKVersion);
    if (result != sl::Result::eOk) {
        dlssReason = slResult("slInit", result);
        return;
    }
    streamline.active = true;
}
bool generationFunctions() {
    return streamline.feature(sl::kFeatureDLSS_G, "slDLSSGGetState", streamline.generationState) &&
        streamline.feature(sl::kFeatureDLSS_G, "slDLSSGSetOptions", streamline.generationOptions);
}
void dlssDevice() {
    if (!streamline.active) return;
    const auto result = streamline.setDevice(device.Get());
    if (result != sl::Result::eOk) {
        dlssReason = slResult("slSetD3DDevice", result);
        streamline.shutdown();
        streamline.active = false;
        return;
    }
    LUID luid = device->GetAdapterLuid();
    sl::AdapterInfo adapter{};
    adapter.deviceLUID = reinterpret_cast<uint8_t*>(&luid);
    adapter.deviceLUIDSizeInBytes = sizeof(luid);
    auto supported = [&](sl::Feature f, const char* name) {
        const auto r = streamline.supported(f, adapter);
        if (r != sl::Result::eOk) dlssNote(std::string(name) + ": " + sl::getResultAsStr(r));
        return r == sl::Result::eOk;
    };
    auto version = [&](sl::Feature f, const char* name) {
        sl::FeatureVersion v{};
        if (streamline.version(f, v) != sl::Result::eOk) return;
        if (dlssCaps.versions.empty()) dlssCaps.versions.push_back({"streamline", v.versionSL.toStr()});
        dlssCaps.versions.push_back({name, (v.versionNGX ? v.versionNGX : v.versionSL).toStr()});
    };
    dlssCaps.scaling = supported(sl::kFeatureDLSS, "DLSS") &&
        streamline.feature(sl::kFeatureDLSS, "slDLSSGetOptimalSettings", streamline.optimal) &&
        streamline.feature(sl::kFeatureDLSS, "slDLSSSetOptions", streamline.scalingOptions);
    dlssCaps.reflex = supported(sl::kFeatureReflex, "Reflex") && supported(sl::kFeaturePCL, "PC Latency") &&
        streamline.feature(sl::kFeatureReflex, "slReflexSetOptions", streamline.reflexOptions) &&
        streamline.feature(sl::kFeatureReflex, "slReflexSleep", streamline.reflexSleep) &&
        streamline.feature(sl::kFeaturePCL, "slPCLSetMarker", streamline.marker);
    dlssCaps.denoising = supported(sl::kFeatureDLSS_RR, "DLSS ray reconstruction") &&
        streamline.feature(sl::kFeatureDLSS_RR, "slDLSSDGetOptimalSettings", streamline.denoiseOptimal) &&
        streamline.feature(sl::kFeatureDLSS_RR, "slDLSSDSetOptions", streamline.denoiseOptions);
    if (dlssCaps.scaling) version(sl::kFeatureDLSS, "dlss");
    if (dlssCaps.denoising) version(sl::kFeatureDLSS_RR, "dlss-rr");
    if (dlssCaps.reflex) version(sl::kFeatureReflex, "reflex");
    if (supported(sl::kFeatureDLSS_G, "DLSS frame generation") && generationFunctions()) {
        version(sl::kFeatureDLSS_G, "dlss-g");
        sl::DLSSGState state{};
        if (streamline.generationState(generationViewport, state, nullptr) == sl::Result::eOk)
            dlssCaps.generatedMax = std::max(1u, state.numFramesToGenerateMax);
        dlssCaps.generation = window && dlssCaps.reflex && dlssCaps.generatedMax;
        if (!window) dlssNote("frame generation needs a window swap chain");
        else if (!dlssCaps.reflex) dlssNote("frame generation needs Reflex");
    }
    // Reflex options must be set once even while low latency mode is off.
    if (dlssCaps.reflex) applyReflex();
    // Frame generation is loaded only while it runs, so the swap chain has
    // no off-screen copy otherwise (DLSS-G programming guide, section 18).
    streamline.setLoaded(sl::kFeatureDLSS_G, false);
    streamline.generationState = nullptr;
    streamline.generationOptions = nullptr;
}
// The hooked queue creation returns a proxy, which swap chain creation
// needs. Everything else submits to the native queue.
void createQueue(const D3D12_COMMAND_QUEUE_DESC& q) {
    if (streamline.active) {
        void* proxy = device.Get();
        if (streamline.upgrade(&proxy) == sl::Result::eOk && proxy != device.Get())
            slDevice.Attach(static_cast<ID3D12Device*>(proxy));
    }
    if (!slDevice) {
        check(device->CreateCommandQueue(&q, IID_PPV_ARGS(&queue)), "CreateCommandQueue");
        return;
    }
    check(slDevice->CreateCommandQueue(&q, IID_PPV_ARGS(&slQueue)), "CreateCommandQueue");
    void* native = nullptr;
    slCheck(streamline.native(slQueue.Get(), &native), "slGetNativeInterface");
    queue.Attach(static_cast<ID3D12CommandQueue*>(native));
}
IDXGIFactory2* swapFactory() {
    if (slQueue && !slFactory) {
        void* proxy = factory.Get();
        if (streamline.upgrade(&proxy) == sl::Result::eOk && proxy != factory.Get()) {
            ComPtr<IDXGIFactory> upgraded;
            upgraded.Attach(static_cast<IDXGIFactory*>(proxy));
            check(upgraded.As(&slFactory), "Access Streamline DXGI factory");
        }
    }
    return slFactory ? slFactory.Get() : factory.Get();
}
ID3D12CommandQueue* swapQueue() { return slQueue ? slQueue.Get() : queue.Get(); }
void dlssShutdown() {
    if (!streamline.active) return;
    // Proxies go before Streamline. The device proxy goes after, because
    // releasing it clears the device Streamline needs to free features.
    // NGX shutdown spins forever while a feature is still allocated.
    if (dlssCaps.scaling) streamline.freeResources(sl::kFeatureDLSS, scalingViewport);
    if (dlssCaps.denoising) streamline.freeResources(sl::kFeatureDLSS_RR, scalingViewport);
    if (generating) streamline.freeResources(sl::kFeatureDLSS_G, generationViewport);
    for (auto& output : outputs) output.Reset();
    chain.Reset();
    beat.Reset();
    slFactory.Reset();
    slQueue.Reset();
    streamline.active = false;
    // slShutdown -> NVSDK_NGX_D3D12_Shutdown1 -> NvTelemetryAPI64's
    // UninitializeTelemetry waits on NVIDIA's per-user telemetry container,
    // which a session without one (an ssh logon in session 0, driver 591)
    // never answers: the wait does not end. Teardown order is not the cause
    // (features are freed and proxies released first, as Streamline's
    // programming guide asks; a context that never ran a feature hangs the
    // same way). So the shutdown runs on its own thread and close() waits
    // a short while for it; if it has not returned, the device stays alive
    // for that thread and Streamline is not started again in this process.
    // At process exit nothing waits: the process ends with it.
    if (closingAtExit) {
        Streamline::stuck = true;
        device->AddRef();
        slDevice.Detach();
        return;
    }
    DWORD limit = 500;
    wchar_t value[16]{};
    if (GetEnvironmentVariableW(L"GEA_STREAMLINE_SHUTDOWN_MS", value, _countof(value))) limit = wcstoul(value, nullptr, 10);
    const auto stop = CreateThread(nullptr, 0, [](void* f) -> DWORD {
        reinterpret_cast<PFun_slShutdown*>(f)();
        return 0;
    }, reinterpret_cast<void*>(streamline.shutdown), 0, nullptr);
    if (stop && WaitForSingleObject(stop, limit) == WAIT_OBJECT_0) {
        CloseHandle(stop);
        slDevice.Reset();
        return;
    }
    if (stop) CloseHandle(stop);
    Streamline::stuck = true;
    if (streamlineEcho)
        std::fprintf(stderr, "Streamline shutdown (NGX telemetry) still running after %lu ms; left to finish in the background\n", limit);
    device->AddRef();
    slDevice.Detach();
}
void recreateChain(bool loadGeneration) {
    wait();
    for (auto& output : outputs) output.Reset();
    chain.Reset();
    slCheck(streamline.setLoaded(sl::kFeatureDLSS_G, loadGeneration), "slSetFeatureLoaded");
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
    check(swapFactory()->CreateSwapChainForHwnd(swapQueue(), window, &desc, nullptr, nullptr, &swap),
          "CreateSwapChainForHwnd");
    check(swap.As(&chain), "Access swapchain");
    swapImages();
}
void applyReflex() {
    if (!dlssCaps.reflex) return;
    // Frame generation requires low latency mode on.
    sl::ReflexOptions options{};
    options.mode = sl::ReflexMode(generating ? std::max(reflexMode, 1) : reflexMode);
    slCheck(streamline.reflexOptions(options), "slReflexSetOptions");
}
void dlssReflex(int mode) {
    require(mode >= 0 && mode <= 2, "Invalid Reflex mode");
    demand(!mode || dlssCaps.reflex, unavailable("Reflex"));
    reflexMode = mode;
    applyReflex();
}
void dlssMarker(int marker) {
    require(marker >= 0 && marker <= 5, "Invalid Reflex marker");
    if (!dlssCaps.reflex || marker >= 4) return;
    auto& token = frameToken();
    if (!marker) slCheck(streamline.reflexSleep(token), "slReflexSleep");
    slCheck(streamline.marker(sl::PCLMarker(marker), token), "slPCLSetMarker");
}
void dlssRenderSize(int w, int h, int mode, bool denoise, UINT* out) {
    require(out && w > 0 && h > 0 && w <= 16384 && h <= 16384 && validDlssMode(mode), "Invalid DLSS output size or mode");
    out[0] = out[1] = 0;
    if (!mode || !(denoise ? dlssCaps.denoising : dlssCaps.scaling)) return;
    if (denoise) {
        sl::DLSSDOptions options{};
        options.mode = sl::DLSSMode(mode);
        options.outputWidth = UINT(w);
        options.outputHeight = UINT(h);
        sl::DLSSDOptimalSettings settings{};
        slCheck(streamline.denoiseOptimal(options, settings), "slDLSSDGetOptimalSettings");
        out[0] = settings.optimalRenderWidth;
        out[1] = settings.optimalRenderHeight;
        return;
    }
    sl::DLSSOptions options{};
    options.mode = sl::DLSSMode(mode);
    options.outputWidth = UINT(w);
    options.outputHeight = UINT(h);
    sl::DLSSOptimalSettings settings{};
    slCheck(streamline.optimal(options, settings), "slDLSSGetOptimalSettings");
    out[0] = settings.optimalRenderWidth;
    out[1] = settings.optimalRenderHeight;
}
void dlssConfigure(int mode, int w, int h, bool hdr, bool denoise) {
    require(validDlssMode(mode) && w > 0 && h > 0 && w <= 16384 && h <= 16384, "Invalid DLSS configuration");
    demand(!mode || dlssCaps.scaling, unavailable("DLSS super resolution"));
    demand(!denoise || dlssCaps.denoising, unavailable("DLSS ray reconstruction"));
    // Mode off, or a switch between plain DLSS and ray reconstruction, keeps
    // the previous NGX feature's memory. Free it once nothing references it.
    const bool releaseScaling = dlssMode && (!mode || denoise) && !denoising;
    const bool releaseDenoising = dlssMode && (!mode || !denoise) && denoising;
    dlssMode = mode;
    dlssWidth = UINT(w);
    dlssHeight = UINT(h);
    denoising = mode && denoise;
    if (!dlssCaps.scaling) return;
    scaling.mode = sl::DLSSMode(denoising ? 0 : mode);
    scaling.outputWidth = dlssWidth;
    scaling.outputHeight = dlssHeight;
    scaling.colorBuffersHDR = hdr ? sl::Boolean::eTrue : sl::Boolean::eFalse;
    slCheck(streamline.scalingOptions(scalingViewport, scaling), "slDLSSSetOptions");
    if (dlssCaps.denoising) {
        denoiser.mode = sl::DLSSMode(denoising ? mode : 0);
        denoiser.outputWidth = dlssWidth;
        denoiser.outputHeight = dlssHeight;
        // Ray reconstruction takes HDR input only (DLSS-RR guide, section 5).
        denoiser.colorBuffersHDR = sl::Boolean::eTrue;
        denoiser.normalRoughnessMode = sl::DLSSDNormalRoughnessMode::ePacked;
        slCheck(streamline.denoiseOptions(scalingViewport, denoiser), "slDLSSDSetOptions");
    }
    if (releaseScaling || releaseDenoising) {
        wait();
        if (releaseScaling) streamline.freeResources(sl::kFeatureDLSS, scalingViewport);
        if (releaseDenoising) streamline.freeResources(sl::kFeatureDLSS_RR, scalingViewport);
        if (!mode) retire(dlssOutput);
    }
}

// WebGL column-major matrices. Streamline's are row-major and multiply row
// vectors, so each Streamline row is one WebGL column: a plain copy.
using Mat = std::array<double, 16>;
static Mat mat(const float* m) {
    Mat r;
    for (int i = 0; i < 16; i++) r[i] = m[i];
    return r;
}
static Mat mul(const Mat& a, const Mat& b) {
    Mat r{};
    for (int c = 0; c < 4; c++)
        for (int row = 0; row < 4; row++)
            for (int k = 0; k < 4; k++) r[c * 4 + row] += a[k * 4 + row] * b[c * 4 + k];
    return r;
}
static Mat invert(const Mat& m) {
    Mat inv;
    inv[0] = m[5]*m[10]*m[15] - m[5]*m[11]*m[14] - m[9]*m[6]*m[15] + m[9]*m[7]*m[14] + m[13]*m[6]*m[11] - m[13]*m[7]*m[10];
    inv[4] = -m[4]*m[10]*m[15] + m[4]*m[11]*m[14] + m[8]*m[6]*m[15] - m[8]*m[7]*m[14] - m[12]*m[6]*m[11] + m[12]*m[7]*m[10];
    inv[8] = m[4]*m[9]*m[15] - m[4]*m[11]*m[13] - m[8]*m[5]*m[15] + m[8]*m[7]*m[13] + m[12]*m[5]*m[11] - m[12]*m[7]*m[9];
    inv[12] = -m[4]*m[9]*m[14] + m[4]*m[10]*m[13] + m[8]*m[5]*m[14] - m[8]*m[6]*m[13] - m[12]*m[5]*m[10] + m[12]*m[6]*m[9];
    inv[1] = -m[1]*m[10]*m[15] + m[1]*m[11]*m[14] + m[9]*m[2]*m[15] - m[9]*m[3]*m[14] - m[13]*m[2]*m[11] + m[13]*m[3]*m[10];
    inv[5] = m[0]*m[10]*m[15] - m[0]*m[11]*m[14] - m[8]*m[2]*m[15] + m[8]*m[3]*m[14] + m[12]*m[2]*m[11] - m[12]*m[3]*m[10];
    inv[9] = -m[0]*m[9]*m[15] + m[0]*m[11]*m[13] + m[8]*m[1]*m[15] - m[8]*m[3]*m[13] - m[12]*m[1]*m[11] + m[12]*m[3]*m[9];
    inv[13] = m[0]*m[9]*m[14] - m[0]*m[10]*m[13] - m[8]*m[1]*m[14] + m[8]*m[2]*m[13] + m[12]*m[1]*m[10] - m[12]*m[2]*m[9];
    inv[2] = m[1]*m[6]*m[15] - m[1]*m[7]*m[14] - m[5]*m[2]*m[15] + m[5]*m[3]*m[14] + m[13]*m[2]*m[7] - m[13]*m[3]*m[6];
    inv[6] = -m[0]*m[6]*m[15] + m[0]*m[7]*m[14] + m[4]*m[2]*m[15] - m[4]*m[3]*m[14] - m[12]*m[2]*m[7] + m[12]*m[3]*m[6];
    inv[10] = m[0]*m[5]*m[15] - m[0]*m[7]*m[13] - m[4]*m[1]*m[15] + m[4]*m[3]*m[13] + m[12]*m[1]*m[7] - m[12]*m[3]*m[5];
    inv[14] = -m[0]*m[5]*m[14] + m[0]*m[6]*m[13] + m[4]*m[1]*m[14] - m[4]*m[2]*m[13] - m[12]*m[1]*m[6] + m[12]*m[2]*m[5];
    inv[3] = -m[1]*m[6]*m[11] + m[1]*m[7]*m[10] + m[5]*m[2]*m[11] - m[5]*m[3]*m[10] - m[9]*m[2]*m[7] + m[9]*m[3]*m[6];
    inv[7] = m[0]*m[6]*m[11] - m[0]*m[7]*m[10] - m[4]*m[2]*m[11] + m[4]*m[3]*m[10] + m[8]*m[2]*m[7] - m[8]*m[3]*m[6];
    inv[11] = -m[0]*m[5]*m[11] + m[0]*m[7]*m[9] + m[4]*m[1]*m[11] - m[4]*m[3]*m[9] - m[8]*m[1]*m[7] + m[8]*m[3]*m[5];
    inv[15] = m[0]*m[5]*m[10] - m[0]*m[6]*m[9] - m[4]*m[1]*m[10] + m[4]*m[2]*m[9] + m[8]*m[1]*m[6] - m[8]*m[2]*m[5];
    const double det = m[0] * inv[0] + m[1] * inv[4] + m[2] * inv[8] + m[3] * inv[12];
    require(std::isfinite(det) && std::abs(det) > 1e-30, "DLSS camera matrix is not invertible");
    for (auto& v : inv) v /= det;
    return inv;
}
static sl::float4x4 slMatrix(const Mat& m) {
    sl::float4x4 out;
    for (int i = 0; i < 4; i++)
        out.row[i] = sl::float4(float(m[i * 4]), float(m[i * 4 + 1]), float(m[i * 4 + 2]), float(m[i * 4 + 3]));
    return out;
}
// Streamline's clip space is Direct3D's: depth 0 to 1 and +Y toward the
// first row of the image it reads. The translated vertex shader negates
// clip Y, so a lower-left origin puts GL row 0 in memory row 0, and +Y in
// Streamline's terms is -Y in GL's. Frame generation reads copies flipped
// to window order, where they agree again. An upper-left origin swaps both.
// A pixel jitter is the shift of the image, +Y down, as in the DLSS
// programming guide: the GL NDC shift 2*jitterY/height maps through the
// same sign.
sl::Constants dlssConstantsFor(const DlssFrame& f, bool windowOrder) const {
    const double sy = (f.upperLeft ? 1 : -1) * (windowOrder ? -1 : 1);
    Mat convert{1, 0, 0, 0, 0, sy, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1};
    if (!f.zeroToOne) convert[10] = convert[14] = .5;
    const Mat projection = mul(convert, mat(f.matrices)), view = mat(f.matrices + 16);
    const Mat previous = mul(mul(convert, mat(f.matrices + 32)), mat(f.matrices + 48));
    const Mat clipToPrevious = mul(previous, invert(mul(projection, view)));
    const Mat world = invert(view);
    sl::Constants c{};
    c.cameraViewToClip = slMatrix(projection);
    c.clipToCameraView = slMatrix(invert(projection));
    c.clipToLensClip = slMatrix({1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1});
    c.clipToPrevClip = slMatrix(clipToPrevious);
    c.prevClipToClip = slMatrix(invert(clipToPrevious));
    c.jitterOffset = sl::float2(f.jitterX, float(-sy * f.jitterY));
    // Motion is already a UV difference: [-1,1] spans the image.
    c.mvecScale = sl::float2(1, 1);
    c.cameraPinholeOffset = sl::float2(0, 0);
    c.cameraPos = sl::float3(float(world[12]), float(world[13]), float(world[14]));
    c.cameraRight = sl::float3(float(world[0]), float(world[1]), float(world[2]));
    c.cameraUp = sl::float3(float(world[4]), float(world[5]), float(world[6]));
    // three.js cameras look down -Z.
    c.cameraFwd = sl::float3(float(-world[8]), float(-world[9]), float(-world[10]));
    c.cameraNear = f.nearZ;
    c.cameraFar = f.farZ;
    c.cameraFOV = f.fov;
    c.cameraAspectRatio = f.matrices[0] ? f.matrices[5] / f.matrices[0] : 1.f;
    c.motionVectorsInvalidValue = 0;
    auto depth = [&](double distance) {
        return (projection[10] * -distance + projection[14]) / (projection[11] * -distance + projection[15]);
    };
    c.depthInverted = depth(f.nearZ) > depth(f.farZ) ? sl::Boolean::eTrue : sl::Boolean::eFalse;
    c.cameraMotionIncluded = sl::Boolean::eTrue;
    c.motionVectors3D = sl::Boolean::eFalse;
    c.reset = f.reset ? sl::Boolean::eTrue : sl::Boolean::eFalse;
    c.orthographicProjection = f.matrices[11] == 0 && f.matrices[15] == 1 ? sl::Boolean::eTrue : sl::Boolean::eFalse;
    c.motionVectorsDilated = sl::Boolean::eFalse;
    c.motionVectorsJittered = sl::Boolean::eFalse;
    return c;
}

Image& dlssImage(int id, const char* role) {
    auto it = images.find(id);
    if ((id <= 0 && id > dlssAliasBase) || it == images.end() || !it->second.resource)
        throw Error(std::string("DLSS ") + role + " must be an allocated texture");
    auto& im = it->second;
    require(im.samples == 1 && (im.target == Tex2D || im.target == Renderbuffer),
            "DLSS inputs and outputs must be single-sampled 2D textures");
    return im;
}
void sampleAll(Image& im) {
    for (UINT i = 0; i < UINT(im.states.size()); i++) transition(im, i, sampled);
}
void ensureTarget(Resource& r, UINT w, UINT h, DXGI_FORMAT format, D3D12_RESOURCE_FLAGS flags,
                  D3D12_RESOURCE_STATES state) {
    if (r) {
        const auto desc = r->GetDesc();
        if (desc.Width == w && desc.Height == h && desc.Format == format) return;
        retire(r);
    }
    r = allocate(device.Get(), D3D12_HEAP_TYPE_DEFAULT, textureDesc(w, h, format, flags), state);
}
// Draws rows 0..h-1 of a view into a w by h target, last row first, scaled
// per channel. The target rests in the sampled state Streamline is told.
void flip(D3D12_CPU_DESCRIPTOR_HANDLE source, Resource& target, UINT index, DXGI_FORMAT format, UINT w, UINT h,
          float scaleY) {
    static constexpr auto vsSource = R"(
        float4 main(uint id : SV_VertexID) : SV_Position {
            float2 uv = float2((id << 1) & 2, id & 2);
            return float4(uv * float2(2,-2) + float2(-1,1), 0, 1);
        })";
    static constexpr auto psSource = R"(
        Texture2D<float4> image : register(t0);
        cbuffer Flip : register(b0) { float4 scale; int rows; };
        float4 main(float4 position : SV_Position) : SV_Target {
            return image.Load(int3(int(position.x), rows - 1 - int(position.y), 0)) * scale;
        })";
    if (!flipProgram.vs) {
        flipProgram.vs = shader(vsSource, "vs_5_1");
        flipProgram.ps = shader(psSource, "ps_5_1");
    }
    if (!flipTargets.heap) flipTargets.create(device.Get(), D3D12_DESCRIPTOR_HEAP_TYPE_RTV, 3);
    State s{};
    s.mode = 4;
    s.colorMask = 15;
    TargetInfo info;
    info.count = 1;
    info.colors[0] = format;
    info.width = w;
    info.height = h;
    auto* pso = pipeline(flipProgram, s, info, nullptr, 0);
    const auto base = reserveViews(kStageTextures);
    device->CopyDescriptorsSimple(1, active->descriptors.cpu(base), source, D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV);
    const struct { float scale[4]; INT rows, pad[3]; } constants{{1, scaleY, 1, 1}, INT(h), {}};
    const auto data = uniformBuffer(&constants, sizeof(constants));
    const auto view = flipTargets.cpu(index);
    device->CreateRenderTargetView(target.Get(), nullptr, view);
    barrier(target.Get(), sampled, renderable);
    cmd->OMSetRenderTargets(1, &view, FALSE, nullptr);
    const D3D12_VIEWPORT vp{0, 0, float(w), float(h), 0, 1};
    const D3D12_RECT rect{0, 0, LONG(w), LONG(h)};
    cmd->RSSetViewports(1, &vp);
    cmd->RSSetScissorRects(1, &rect);
    ID3D12DescriptorHeap* heaps[]{active->descriptors.heap.Get(), active->samplers.heap.Get()};
    cmd->SetDescriptorHeaps(2, heaps);
    cmd->SetGraphicsRootSignature(root.Get());
    cmd->SetGraphicsRootDescriptorTable(PixelSRV, active->descriptors.gpu(base));
    cmd->SetGraphicsRootConstantBufferView(PixelCB, data);
    cmd->SetPipelineState(pso);
    cmd->IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
    cmd->DrawInstanced(3, 1, 0, 0);
    barrier(target.Get(), renderable, sampled);
}
void sendGeneration() {
    slCheck(streamline.generationOptions(generationViewport, generation), "slDLSSGSetOptions");
}
void generationInputs(const DlssFrame& f, int depthId, Image& depth, int motionId, Image& motion) {
    require(depth.target == Tex2D && motion.target == Tex2D,
            "Frame generation samples depth and motion, so both must be textures");
    auto& token = frameToken();
    slCheck(streamline.constants(dlssConstantsFor(f, true), token, generationViewport), "slSetConstants");
    ensureTarget(flippedDepth, f.width, f.height, DXGI_FORMAT_R32_FLOAT, D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET, sampled);
    ensureTarget(flippedMotion, f.width, f.height, DXGI_FORMAT_R16G16_FLOAT, D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET,
                 sampled);
    flip(srvFor(depthId), flippedDepth, 0, DXGI_FORMAT_R32_FLOAT, f.width, f.height, 1);
    // Flipping rows reverses V, so V motion changes sign.
    flip(srvFor(motionId), flippedMotion, 1, DXGI_FORMAT_R16G16_FLOAT, f.width, f.height, -1);
    sl::Resource z(sl::ResourceType::eTex2d, flippedDepth.Get(), sampled);
    sl::Resource mv(sl::ResourceType::eTex2d, flippedMotion.Get(), sampled);
    const sl::Extent extent{0, 0, f.width, f.height};
    sl::ResourceTag tags[]{{&z, sl::kBufferTypeDepth, sl::ResourceLifecycle::eValidUntilPresent, &extent},
                           {&mv, sl::kBufferTypeMotionVectors, sl::ResourceLifecycle::eValidUntilPresent, &extent}};
    slCheck(streamline.tag(token, generationViewport, tags, 2, cmd.Get()), "slSetTagForFrame");
    if (generation.mvecDepthWidth != f.width || generation.mvecDepthHeight != f.height) {
        generation.mvecDepthWidth = f.width;
        generation.mvecDepthHeight = f.height;
        sendGeneration();
    }
}
void dlssEvaluate(const int* ids, const float* data) {
    require(ids != nullptr, "Missing DLSS textures");
    const auto f = dlssFrame(data);
    demand(dlssCaps.scaling, unavailable("DLSS super resolution"));
    require(dlssMode != 0, "DLSS super resolution is off: configure a mode first");
    open();
    auto& color = dlssImage(ids[0], "colour");
    auto& depth = dlssImage(ids[1], "depth");
    auto& motion = dlssImage(ids[2], "motion");
    auto& output = dlssImage(ids[3], "output");
    Image* exposure = ids[4] ? &dlssImage(ids[4], "exposure") : nullptr;
    Image *diffuse = nullptr, *specular = nullptr, *normals = nullptr, *hits = nullptr;
    if (denoising) {
        require(ids[5] && ids[6] && ids[7],
                "Ray reconstruction is configured: frame.surfaces needs diffuseAlbedo, specularAlbedo and normalRoughness");
        diffuse = &dlssImage(ids[5], "diffuse albedo");
        specular = &dlssImage(ids[6], "specular albedo");
        normals = &dlssImage(ids[7], "normal and roughness");
        if (ids[8]) hits = &dlssImage(ids[8], "specular hit distance");
        for (auto* im : {diffuse, specular, normals, hits})
            require(!im || (f.width <= im->width && f.height <= im->height),
                    "Ray reconstruction surfaces are smaller than the render size");
    }
    for (auto* im : {&color, &depth, &motion})
        require(f.width <= im->width && f.height <= im->height, "DLSS inputs are smaller than the render size");
    require(output.width == dlssWidth && output.height == dlssHeight && !output.format.isDepth(),
            "DLSS output must be a colour texture of the configured output size");
    D3D12_FEATURE_DATA_FORMAT_SUPPORT support{output.format.view};
    check(device->CheckFeatureSupport(D3D12_FEATURE_FORMAT_SUPPORT, &support, sizeof(support)), "Format support");
    require(support.Support2 & D3D12_FORMAT_SUPPORT2_UAV_TYPED_STORE,
            "DLSS output format has no typed UAV store; use RGBA8, RGB10_A2, RGBA16F or RGBA32F");
    for (auto* im : {&color, &depth, &motion, exposure, diffuse, specular, normals, hits})
        if (im) sampleAll(*im);
    // NGX writes its output through a UAV, which WebGL textures never have.
    ensureTarget(dlssOutput, dlssWidth, dlssHeight, output.format.view, D3D12_RESOURCE_FLAG_ALLOW_UNORDERED_ACCESS,
                 D3D12_RESOURCE_STATE_UNORDERED_ACCESS);
    auto& token = frameToken();
    slCheck(streamline.constants(dlssConstantsFor(f, false), token, scalingViewport), "slSetConstants");
    const auto automatic = exposure ? sl::Boolean::eFalse : sl::Boolean::eTrue;
    if (denoising) {
        // The camera moves every frame, and ray reconstruction reads the
        // world-space normals and hit distances through these matrices.
        const Mat view = mat(f.matrices + 16);
        denoiser.preExposure = f.preExposure;
        denoiser.worldToCameraView = slMatrix(view);
        denoiser.cameraViewToWorld = slMatrix(invert(view));
        slCheck(streamline.denoiseOptions(scalingViewport, denoiser), "slDLSSDSetOptions");
    } else if (scaling.preExposure != f.preExposure || scaling.useAutoExposure != automatic) {
        scaling.preExposure = f.preExposure;
        scaling.useAutoExposure = automatic;
        slCheck(streamline.scalingOptions(scalingViewport, scaling), "slDLSSSetOptions");
    }
    const sl::Extent render{0, 0, f.width, f.height}, full{0, 0, dlssWidth, dlssHeight}, one{0, 0, 1, 1};
    constexpr auto now = sl::ResourceLifecycle::eValidUntilEvaluate;
    sl::Resource in(sl::ResourceType::eTex2d, color.resource.Get(), sampled);
    sl::Resource z(sl::ResourceType::eTex2d, depth.resource.Get(), sampled);
    sl::Resource mv(sl::ResourceType::eTex2d, motion.resource.Get(), sampled);
    sl::Resource out(sl::ResourceType::eTex2d, dlssOutput.Get(), D3D12_RESOURCE_STATE_UNORDERED_ACCESS);
    sl::Resource ex(sl::ResourceType::eTex2d, exposure ? exposure->resource.Get() : nullptr, sampled);
    sl::ResourceTag tags[]{{&in, sl::kBufferTypeScalingInputColor, now, &render},
                           {&z, sl::kBufferTypeDepth, now, &render},
                           {&mv, sl::kBufferTypeMotionVectors, now, &render},
                           {&out, sl::kBufferTypeScalingOutputColor, now, &full},
                           {&ex, sl::kBufferTypeExposure, now, &one}};
    slCheck(streamline.tag(token, scalingViewport, tags, exposure ? 5 : 4, cmd.Get()), "slSetTagForFrame");
    if (denoising) {
        sl::Resource a(sl::ResourceType::eTex2d, diffuse->resource.Get(), sampled);
        sl::Resource s(sl::ResourceType::eTex2d, specular->resource.Get(), sampled);
        sl::Resource n(sl::ResourceType::eTex2d, normals->resource.Get(), sampled);
        sl::Resource d(sl::ResourceType::eTex2d, hits ? hits->resource.Get() : nullptr, sampled);
        sl::ResourceTag surfaces[]{{&a, sl::kBufferTypeAlbedo, now, &render},
                                   {&s, sl::kBufferTypeSpecularAlbedo, now, &render},
                                   {&n, sl::kBufferTypeNormalRoughness, now, &render},
                                   {&d, sl::kBufferTypeSpecularHitDistance, now, &render}};
        slCheck(streamline.tag(token, scalingViewport, surfaces, hits ? 4 : 3, cmd.Get()), "slSetTagForFrame");
    }
    const sl::BaseStructure* inputs[]{&scalingViewport};
    const auto result = streamline.evaluate(denoising ? sl::kFeatureDLSS_RR : sl::kFeatureDLSS, token, inputs, 1,
                                            cmd.Get());
    // NGX leaves its own heaps, root signature and pipeline bound. Draws,
    // blits and the present pass bind everything else they use each time.
    ID3D12DescriptorHeap* heaps[]{active->descriptors.heap.Get(), active->samplers.heap.Get()};
    cmd->SetDescriptorHeaps(2, heaps);
    cmd->SetGraphicsRootSignature(root.Get());
    slCheck(result, "slEvaluateFeature");
    barrier(dlssOutput.Get(), D3D12_RESOURCE_STATE_UNORDERED_ACCESS, D3D12_RESOURCE_STATE_COPY_SOURCE);
    transition(output, 0, destination);
    auto dst = subresource(output, 0);
    D3D12_TEXTURE_COPY_LOCATION src{};
    src.pResource = dlssOutput.Get();
    src.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
    cmd->CopyTextureRegion(&dst, 0, 0, 0, &src, nullptr);
    barrier(dlssOutput.Get(), D3D12_RESOURCE_STATE_COPY_SOURCE, D3D12_RESOURCE_STATE_UNORDERED_ACCESS);
    if (generating) generationInputs(f, ids[1], depth, ids[2], motion);
}
void dlssConstants(const int* ids, const float* data) {
    require(ids != nullptr, "Missing DLSS textures");
    const auto f = dlssFrame(data);
    if (!generating) return;
    open();
    auto& depth = dlssImage(ids[1], "depth");
    auto& motion = dlssImage(ids[2], "motion");
    for (auto* im : {&depth, &motion})
        require(f.width <= im->width && f.height <= im->height, "DLSS inputs are smaller than the render size");
    generationInputs(f, ids[1], depth, ids[2], motion);
}
void dlssHudless() {
    if (!generating) return;
    open();
    ensureTarget(hudless, width, height, outputFormat, D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET, sampled);
    transition(images.at(-1), 0, sampled);
    flip(screenView.cpu(0), hudless, 2, outputFormat, width, height, 1);
    sl::Resource color(sl::ResourceType::eTex2d, hudless.Get(), sampled);
    const sl::Extent extent{0, 0, width, height};
    sl::ResourceTag tag{&color, sl::kBufferTypeHUDLessColor, sl::ResourceLifecycle::eValidUntilPresent, &extent};
    slCheck(streamline.tag(frameToken(), generationViewport, &tag, 1, cmd.Get()), "slSetTagForFrame");
}
void dlssFrameGeneration(bool on, int count) {
    if (!on && !generating) return;
    demand(dlssCaps.generation, unavailable("DLSS frame generation"));
    if (on != generating) {
        if (!on) {
            generation.mode = sl::DLSSGMode::eOff;
            sendGeneration();
        }
        streamline.generationState = nullptr;
        streamline.generationOptions = nullptr;
        // Recreate the swap chain with the feature loaded only while it runs
        // (DLSS-G programming guide, section 18).
        recreateChain(on);
        generating = on;
        if (on) {
            require(generationFunctions(), "DLSS frame generation did not load");
            sl::DLSSGState state{};
            if (streamline.generationState(generationViewport, state, nullptr) == sl::Result::eOk &&
                state.numFramesToGenerateMax)
                dlssCaps.generatedMax = state.numFramesToGenerateMax;
        }
        applyReflex();
        if (!on) return;
    }
    generation.mode = sl::DLSSGMode::eOn;
    generation.numFramesToGenerate = UINT(std::clamp(count, 1, int(dlssCaps.generatedMax)));
    generation.numBackBuffers = frameCount;
    generation.colorWidth = width;
    generation.colorHeight = height;
    generation.colorBufferFormat = outputFormat;
    if (!generation.mvecDepthWidth) {
        generation.mvecDepthWidth = width;
        generation.mvecDepthHeight = height;
    }
    generation.mvecBufferFormat = DXGI_FORMAT_R16G16_FLOAT;
    generation.depthBufferFormat = DXGI_FORMAT_R32_FLOAT;
    generation.hudLessBufferFormat = outputFormat;
    sendGeneration();
}
// Frame generation must be off while the swap chain changes size.
void generationResize(bool before, UINT w, UINT h) {
    if (!generating) return;
    generation.mode = before ? sl::DLSSGMode::eOff : sl::DLSSGMode::eOn;
    generation.colorWidth = w;
    generation.colorHeight = h;
    sendGeneration();
}
#endif
