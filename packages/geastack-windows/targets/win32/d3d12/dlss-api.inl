// GEA_dlss. Texture ids are [colour, depth, motion, output, exposure or 0,
// diffuse albedo, specular albedo, normal+roughness, hit distance or 0];
// frame data is the layout dlss.mjs packs (see DlssFrame in dlss.inl).
EXPORT const char* dxDlssInfo() {
    const char* result = "";
    invoke([&]{ result = api().dlssInfo(); });
    return result;
}
EXPORT int dxDlssRenderSize(int width, int height, int mode, int denoise, UINT* out) {
    return invoke([&]{ api().dlssRenderSize(width, height, mode, denoise != 0, out); });
}
EXPORT int dxDlssConfigure(int mode, int width, int height, int hdr, int denoise) {
    return invoke([&]{ api().dlssConfigure(mode, width, height, hdr != 0, denoise != 0); });
}
EXPORT int dxDlssEvaluate(const int* ids, const float* data) {
    return invoke([&]{ api().dlssEvaluate(ids, data); });
}
EXPORT int dxDlssConstants(const int* ids, const float* data) {
    return invoke([&]{ api().dlssConstants(ids, data); });
}
EXPORT int dxDlssFrameGeneration(int enabled, int frames) {
    return invoke([&]{ api().dlssFrameGeneration(enabled != 0, frames); });
}
EXPORT int dxDlssHudless() { return invoke([&]{ api().dlssHudless(); }); }
EXPORT int dxDlssReflex(int mode) { return invoke([&]{ api().dlssReflex(mode); }); }
EXPORT int dxDlssMarker(int marker) { return invoke([&]{ api().dlssMarker(marker); }); }
EXPORT int dxDlssStatistics(double* out) { return invoke([&]{ api().dlssStatistics(out); }); }
