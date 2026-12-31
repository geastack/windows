// Included inside Renderer. WebGL2 query objects backed by D3D12 query
// heaps. Occlusion queries must begin and end in one command list, so an
// active occlusion query is split into one segment per submitted list and
// the segment results are ORed. Timer queries are pairs of queue timestamps,
// which stay comparable across command lists on the same queue.
// Every heap index is resolved into its readback slot by the list that
// wrote it, and is reused only after that list's fence has completed.
struct QueryPool {
    D3D12_QUERY_HEAP_TYPE type;
    std::vector<ComPtr<ID3D12QueryHeap>> heaps;
    std::vector<Resource> readbacks;
    std::vector<UINT> ready;
    std::vector<std::pair<UINT, UINT64>> released;
};
struct QueryObject {
    UINT kind = 0; // 1 occlusion, 2 elapsed time, 3 timestamp
    std::vector<UINT> samples;
    UINT64 resolvedBy = 0; // fence of the list that resolves the final sample
    bool active = false, ready = false;
    double value = 0;
};
static constexpr UINT queryChunk = 1024, queryChunks = 64;
QueryPool occlusionPool{D3D12_QUERY_HEAP_TYPE_OCCLUSION}, stampPool{D3D12_QUERY_HEAP_TYPE_TIMESTAMP};
std::unordered_map<int, QueryObject> queryObjects;
std::vector<int> activeOcclusion;

UINT queryIndex(QueryPool& pool) {
    if (pool.ready.empty() && !pool.released.empty()) {
        const UINT64 done = fence->GetCompletedValue();
        auto& list = pool.released;
        for (size_t i = 0; i < list.size();) {
            if (list[i].second > done) { ++i; continue; }
            pool.ready.push_back(list[i].first);
            list[i] = list.back();
            list.pop_back();
        }
    }
    if (pool.ready.empty()) {
        require(pool.heaps.size() < queryChunks, "Too many outstanding queries");
        D3D12_QUERY_HEAP_DESC desc{pool.type, queryChunk, 0};
        ComPtr<ID3D12QueryHeap> heap;
        check(device->CreateQueryHeap(&desc, IID_PPV_ARGS(&heap)), "CreateQueryHeap");
        pool.readbacks.push_back(buffer(device.Get(), queryChunk * sizeof(UINT64), D3D12_HEAP_TYPE_READBACK, destination));
        pool.heaps.push_back(std::move(heap));
        const UINT base = UINT(pool.heaps.size() - 1) * queryChunk;
        for (UINT i = queryChunk; i--;) pool.ready.push_back(base + i);
    }
    const UINT index = pool.ready.back();
    pool.ready.pop_back();
    return index;
}
void queryResolve(QueryPool& pool, D3D12_QUERY_TYPE type, UINT index) {
    cmd->ResolveQueryData(pool.heaps[index / queryChunk].Get(), type, index % queryChunk, 1,
        pool.readbacks[index / queryChunk].Get(), (index % queryChunk) * sizeof(UINT64));
}
UINT64 queryRead(QueryPool& pool, UINT index) {
    const SIZE_T offset = (index % queryChunk) * sizeof(UINT64);
    D3D12_RANGE read{offset, offset + sizeof(UINT64)};
    void* mapped = nullptr;
    auto* res = pool.readbacks[index / queryChunk].Get();
    check(res->Map(0, &read, &mapped), "Read query result");
    UINT64 value;
    std::memcpy(&value, static_cast<const BYTE*>(mapped) + offset, sizeof(value));
    D3D12_RANGE noWrite{};
    res->Unmap(0, &noWrite);
    return value;
}
void occlusionBegin(QueryObject& q) {
    const UINT index = queryIndex(occlusionPool);
    q.samples.push_back(index);
    cmd->BeginQuery(occlusionPool.heaps[index / queryChunk].Get(), D3D12_QUERY_TYPE_BINARY_OCCLUSION,
        index % queryChunk);
}
void occlusionEnd(QueryObject& q) {
    const UINT index = q.samples.back();
    cmd->EndQuery(occlusionPool.heaps[index / queryChunk].Get(), D3D12_QUERY_TYPE_BINARY_OCCLUSION,
        index % queryChunk);
    queryResolve(occlusionPool, D3D12_QUERY_TYPE_BINARY_OCCLUSION, index);
}
void queryStamp(QueryObject& q) {
    const UINT index = queryIndex(stampPool);
    q.samples.push_back(index);
    cmd->EndQuery(stampPool.heaps[index / queryChunk].Get(), D3D12_QUERY_TYPE_TIMESTAMP, index % queryChunk);
    queryResolve(stampPool, D3D12_QUERY_TYPE_TIMESTAMP, index);
}
// submit() closes the open occlusion segments before Close; resetList()
// opens a fresh segment for each still-active query in the next list.
void suspendQueries() {
    for (const int id : activeOcclusion) occlusionEnd(queryObjects.at(id));
}
void resumeQueries() {
    for (const int id : activeOcclusion) occlusionBegin(queryObjects.at(id));
}
void releaseQuery(QueryObject& q) {
    auto& pool = q.kind == 1 ? occlusionPool : stampPool;
    // Any sample written into the open list completes with its fence.
    const UINT64 last = std::max(q.resolvedBy, completed + (active ? 1 : 0));
    for (const UINT index : q.samples) pool.released.emplace_back(index, last);
    q.samples.clear();
}
double queryNs(UINT64 ticks) const {
    return double(ticks / frequency) * 1e9 + double(ticks % frequency) * 1e9 / double(frequency);
}
void queryBegin(int id, UINT kind) {
    require(id > 0 && (kind == 1 || kind == 2), "Invalid query");
    require(kind == 1 || frequency, "Queue timestamps are unavailable");
    open();
    auto& q = queryObjects[id];
    require(!q.active, "Query is already active");
    releaseQuery(q);
    q = QueryObject{};
    q.kind = kind;
    q.active = true;
    if (kind == 1) {
        occlusionBegin(q);
        activeOcclusion.push_back(id);
    } else queryStamp(q);
}
void queryEnd(int id) {
    auto& q = queryObjects.at(id);
    require(q.active, "Query is not active");
    open();
    if (q.kind == 1) {
        occlusionEnd(q);
        activeOcclusion.erase(std::find(activeOcclusion.begin(), activeOcclusion.end(), id));
    } else queryStamp(q);
    q.active = false;
    q.resolvedBy = completed + 1;
}
void queryCounter(int id) {
    require(id > 0 && frequency, "Queue timestamps are unavailable");
    open();
    auto& q = queryObjects[id];
    require(!q.active, "Query is active");
    releaseQuery(q);
    q = QueryObject{};
    q.kind = 3;
    queryStamp(q);
    q.resolvedBy = completed + 1;
}
// 1: available, 2: submitted but pending, 3: not yet submitted. Only a
// blocking call submits the open list or waits on the queue.
int queryResult(int id, bool block, double* out) {
    auto it = queryObjects.find(id);
    require(it != queryObjects.end() && it->second.kind && !it->second.active && out, "Query has no result");
    auto& q = it->second;
    if (!q.ready) {
        if (q.resolvedBy > completed) {
            if (!block) return 3;
            finishList();
        }
        if (block) waitFor(q.resolvedBy);
        const UINT64 done = fence->GetCompletedValue();
        if (done == UINT64_MAX) check(device->GetDeviceRemovedReason(), "D3D12 device removed");
        if (done < q.resolvedBy) return 2;
        if (q.kind == 1) {
            q.value = 0;
            for (const UINT index : q.samples) if (queryRead(occlusionPool, index)) q.value = 1;
        } else {
            const UINT64 t0 = queryRead(stampPool, q.samples[0]);
            if (q.kind == 3) q.value = queryNs(t0);
            else {
                const UINT64 t1 = queryRead(stampPool, q.samples[1]);
                q.value = t1 > t0 ? queryNs(t1 - t0) : 0;
            }
        }
        q.ready = true;
        releaseQuery(q);
    }
    *out = q.value;
    return 1;
}
void queryDelete(int id) {
    auto it = queryObjects.find(id);
    if (it == queryObjects.end()) return;
    if (it->second.active) queryEnd(id);
    releaseQuery(it->second);
    queryObjects.erase(it);
}
double queryClock() {
    require(frequency != 0, "Queue timestamps are unavailable");
    UINT64 gpu = 0, cpu = 0;
    check(queue->GetClockCalibration(&gpu, &cpu), "GetClockCalibration");
    return queryNs(gpu);
}
