// Query objects are named by the WebGL context. Results are returned in
// GL units: 0/1 for occlusion and nanoseconds for timer queries.
EXPORT UINT dxQuerySupport() {
    if (!renderer) return 0;
    return 1u | (renderer->frequency ? 2u : 0u);
}
EXPORT int dxQueryBegin(int id, UINT kind) { return invoke([&]{ api().queryBegin(id, kind); }); }
EXPORT int dxQueryEnd(int id) { return invoke([&]{ api().queryEnd(id); }); }
EXPORT int dxQueryCounter(int id) { return invoke([&]{ api().queryCounter(id); }); }
EXPORT int dxQueryResult(int id, int block, double* out) {
    int result = 0;
    invoke([&]{ result = api().queryResult(id, block != 0, out); });
    return result;
}
EXPORT int dxQueryDelete(int id) { return invoke([&]{ api().queryDelete(id); }); }
EXPORT double dxQueryClock() {
    double result = -1;
    invoke([&]{ result = api().queryClock(); });
    return result;
}
EXPORT UINT dxQueryDisjoint() {
    return renderer && renderer->device->GetDeviceRemovedReason() != S_OK ? 1u : 0u;
}
