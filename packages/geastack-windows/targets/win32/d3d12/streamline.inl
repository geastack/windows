// NVIDIA Streamline (DLSS, DLSS frame generation, Reflex) is optional at
// build and at run time. The SDK headers are only needed to compile; every
// entry point is resolved from sl.interposer.dll beside gea-d3d12.dll, so
// nothing links Streamline and the backend runs unchanged without it.
#if __has_include(<sl.h>)
#define GEA_STREAMLINE 1
#include <sl.h>
#include <sl_consts.h>
#include <sl_dlss.h>
#include <sl_dlss_d.h>
#include <sl_dlss_g.h>
#include <sl_reflex.h>
#include <sl_pcl.h>
#include <sl_helpers.h>
#include <sl_security.h>

namespace {
// Streamline calls this from its own threads too. Keep only the last error.
// GEA_STREAMLINE_LOG=1 (or 2 for verbose) echoes Streamline's log to stderr.
char streamlineLog[512]{};
bool streamlineEcho = false;
void streamlineMessage(sl::LogType type, const char* message) {
    if (!message) return;
    if (type == sl::LogType::eError) std::snprintf(streamlineLog, sizeof(streamlineLog), "%s", message);
    if (streamlineEcho) {
        std::fputs(message, stderr);
        std::fflush(stderr);
    }
}

struct Streamline {
    // Never unloaded: Streamline keeps process-wide hooks and plugin state.
    inline static HMODULE module = nullptr;
    inline static bool stuck = false;
    bool active = false;
    PFun_slInit* init{};
    PFun_slShutdown* shutdown{};
    PFun_slIsFeatureSupported* supported{};
    PFun_slSetFeatureLoaded* setLoaded{};
    PFun_slEvaluateFeature* evaluate{};
    PFun_slFreeResources* freeResources{};
    PFun_slSetTagForFrame* tag{};
    PFun_slSetConstants* constants{};
    PFun_slGetFeatureVersion* version{};
    PFun_slUpgradeInterface* upgrade{};
    PFun_slGetNativeInterface* native{};
    PFun_slGetFeatureFunction* function{};
    PFun_slGetNewFrameToken* token{};
    PFun_slSetD3DDevice* setDevice{};
    // Feature entry points exist only once a device is set.
    PFun_slDLSSGetOptimalSettings* optimal{};
    PFun_slDLSSSetOptions* scalingOptions{};
    PFun_slDLSSDGetOptimalSettings* denoiseOptimal{};
    PFun_slDLSSDSetOptions* denoiseOptions{};
    PFun_slDLSSGGetState* generationState{};
    PFun_slDLSSGSetOptions* generationOptions{};
    PFun_slReflexSetOptions* reflexOptions{};
    PFun_slReflexSleep* reflexSleep{};
    PFun_slPCLSetMarker* marker{};

    template<class F> bool find(const char* name, F*& f) {
        const auto address = GetProcAddress(module, name);
        std::memcpy(&f, &address, sizeof(f));
        return f != nullptr;
    }
    bool load(const std::filesystem::path& path) {
        if (!module) module = LoadLibraryExW(path.c_str(), nullptr,
            LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
        return module && find("slInit", init) && find("slShutdown", shutdown) &&
            find("slIsFeatureSupported", supported) && find("slSetFeatureLoaded", setLoaded) &&
            find("slEvaluateFeature", evaluate) && find("slFreeResources", freeResources) &&
            find("slSetTagForFrame", tag) && find("slSetConstants", constants) &&
            find("slGetFeatureVersion", version) && find("slUpgradeInterface", upgrade) &&
            find("slGetNativeInterface", native) && find("slGetFeatureFunction", function) &&
            find("slGetNewFrameToken", token) && find("slSetD3DDevice", setDevice);
    }
    template<class F> bool feature(sl::Feature f, const char* name, F*& out) const {
        void* p = nullptr;
        out = function && function(f, name, p) == sl::Result::eOk ? reinterpret_cast<F*>(p) : nullptr;
        return out != nullptr;
    }
};
}
#else
#define GEA_STREAMLINE 0
#endif
