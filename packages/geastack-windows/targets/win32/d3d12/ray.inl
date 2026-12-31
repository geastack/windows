// Included inside Renderer. One scene is one opaque indexed (or unindexed)
// triangle list, preserving primitive indices and vertex order. Build and
// traversal are recorded on the same graphics queue as ordinary rendering.
struct RayScene {
    Resource bottom, top;
};
ComPtr<ID3D12Device5> rayDevice;
ComPtr<ID3D12GraphicsCommandList4> rayCommands;
std::unordered_map<int, RayScene> rayScenes;
int boundRayId = 0;
bool compilerProbed = false, rayCompiler = false;

void initRays() {
    if (!toolchain.compiler) return;
    D3D12_FEATURE_DATA_SHADER_MODEL model{D3D_SHADER_MODEL_6_5};
    D3D12_FEATURE_DATA_D3D12_OPTIONS5 options{};
    if (FAILED(device->CheckFeatureSupport(D3D12_FEATURE_SHADER_MODEL, &model, sizeof(model))) ||
        model.HighestShaderModel < D3D_SHADER_MODEL_6_5 ||
        FAILED(device->CheckFeatureSupport(D3D12_FEATURE_D3D12_OPTIONS5, &options, sizeof(options))) ||
        options.RaytracingTier < D3D12_RAYTRACING_TIER_1_1) return;
    if (FAILED(device.As(&rayDevice)) || FAILED(cmd.As(&rayCommands))) {
        rayDevice.Reset();
        rayCommands.Reset();
    }
}

bool raySupport() noexcept {
    if (!rayCommands) return false;
    if (!compilerProbed) {
        compilerProbed = true;
        // An older app-local compiler can coexist with a newer DXR driver.
        // Confirm that both the compiler and validator handle inline queries.
        try {
            toolchain.compile(R"(
                RaytracingAccelerationStructure scene : register(t0, space1);
                float main() : SV_Target {
                    RayDesc ray = {float3(0,0,0), 0.01, float3(0,0,1), 1.0};
                    RayQuery<RAY_FLAG_FORCE_OPAQUE> q;
                    q.TraceRayInline(scene, RAY_FLAG_NONE, 255, ray);
                    while (q.Proceed()) {}
                    return q.CommittedStatus() == COMMITTED_TRIANGLE_HIT ? 1 : 0;
                })", "ps_6_5");
            rayCompiler = true;
        } catch (...) {
            rayCompiler = false;
        }
    }
    return rayCompiler;
}

static bool declaresRayScene(std::string_view text) {
    constexpr std::string_view token = "RaytracingAccelerationStructure";
    if (text.find(token) == text.npos) return false;
    auto word = [](char c) {
        return c == '_' || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9');
    };
    for (size_t i = 0; i < text.size();) {
        if (text.compare(i, 2, "//") == 0) {
            i = text.find('\n', i + 2);
            if (i == text.npos) break;
        } else if (text.compare(i, 2, "/*") == 0) {
            i = text.find("*/", i + 2);
            if (i == text.npos) break;
            i += 2;
        } else if (word(text[i])) {
            const size_t start = i;
            while (i < text.size() && word(text[i])) ++i;
            if (text.substr(start, i - start) == token) return true;
        } else ++i;
    }
    return false;
}

void bindRayScene(int id) {
    require(!id || rayScenes.count(id), "No such ray scene");
    boundRayId = id;
}
void deleteRayScene(int id) {
    auto entry = rayScenes.find(id);
    if (entry == rayScenes.end()) return;
    retire(entry->second.bottom);
    retire(entry->second.top);
    rayScenes.erase(entry);
    if (boundRayId == id) boundRayId = 0;
}

void buildRayScene(int id, int vertexCount, const float* xyz, int indexCount, const UINT* indices) {
    require(raySupport(), "DirectX inline ray queries are unavailable");
    require(id > 0 && vertexCount >= 3 && xyz, "Invalid ray vertex stream or scene id");
    require(indexCount >= 0 && (!indexCount || indices), "Invalid ray index stream");
    const auto corners = indexCount ? indexCount : vertexCount;
    require(corners % 3 == 0 && corners / 3 <= D3D12_RAYTRACING_MAX_PRIMITIVES_PER_BOTTOM_LEVEL_ACCELERATION_STRUCTURE,
        "Expected a ray triangle list within DXR primitive limits");

    // One allocation avoids a staging flush between referenced slices. All
    // addresses point to GPU-readable memory retained through submission.
    const UINT64 vertexBytes = UINT64(vertexCount) * 3 * sizeof(float);
    const UINT64 indexBytes = UINT64(indexCount) * sizeof(UINT);
    constexpr UINT64 alignment = D3D12_RAYTRACING_INSTANCE_DESCS_BYTE_ALIGNMENT;
    const UINT64 instanceOffset = (vertexBytes + indexBytes + alignment - 1) & ~(alignment - 1);
    auto upload = stage(instanceOffset + sizeof(D3D12_RAYTRACING_INSTANCE_DESC), alignment);
    auto* out = reinterpret_cast<float*>(upload.data);
    for (size_t i = 0; i < size_t(vertexCount) * 3; ++i) {
        const float value = xyz[i];
        require(std::isfinite(value), "Non-finite ray vertex");
        out[i] = value;
    }
    auto* indexOut = reinterpret_cast<UINT*>(upload.data + vertexBytes);
    for (int i = 0; i < indexCount; ++i) {
        const UINT index = indices[i];
        require(index < UINT(vertexCount), "Ray triangle index out of bounds");
        indexOut[i] = index;
    }

    D3D12_RAYTRACING_GEOMETRY_DESC geometry{};
    geometry.Type = D3D12_RAYTRACING_GEOMETRY_TYPE_TRIANGLES;
    geometry.Flags = D3D12_RAYTRACING_GEOMETRY_FLAG_OPAQUE;
    geometry.Triangles.VertexFormat = DXGI_FORMAT_R32G32B32_FLOAT;
    geometry.Triangles.VertexBuffer = {upload.address, 3 * sizeof(float)};
    geometry.Triangles.VertexCount = vertexCount;
    geometry.Triangles.IndexFormat = indexCount ? DXGI_FORMAT_R32_UINT : DXGI_FORMAT_UNKNOWN;
    geometry.Triangles.IndexBuffer = indexCount ? upload.address + vertexBytes : 0;
    geometry.Triangles.IndexCount = indexCount;

    D3D12_BUILD_RAYTRACING_ACCELERATION_STRUCTURE_DESC bottom{}, top{};
    bottom.Inputs.Type = D3D12_RAYTRACING_ACCELERATION_STRUCTURE_TYPE_BOTTOM_LEVEL;
    bottom.Inputs.Flags = D3D12_RAYTRACING_ACCELERATION_STRUCTURE_BUILD_FLAG_PREFER_FAST_TRACE;
    bottom.Inputs.NumDescs = 1;
    bottom.Inputs.DescsLayout = D3D12_ELEMENTS_LAYOUT_ARRAY;
    bottom.Inputs.pGeometryDescs = &geometry;
    top.Inputs.Type = D3D12_RAYTRACING_ACCELERATION_STRUCTURE_TYPE_TOP_LEVEL;
    top.Inputs.Flags = bottom.Inputs.Flags;
    top.Inputs.NumDescs = 1;
    top.Inputs.DescsLayout = D3D12_ELEMENTS_LAYOUT_ARRAY;
    top.Inputs.InstanceDescs = upload.address + instanceOffset;
    D3D12_RAYTRACING_ACCELERATION_STRUCTURE_PREBUILD_INFO low{}, high{};
    rayDevice->GetRaytracingAccelerationStructurePrebuildInfo(&bottom.Inputs, &low);
    rayDevice->GetRaytracingAccelerationStructurePrebuildInfo(&top.Inputs, &high);
    require(low.ResultDataMaxSizeInBytes && high.ResultDataMaxSizeInBytes, "Unsupported DXR geometry");
    constexpr auto state = D3D12_RESOURCE_STATE_RAYTRACING_ACCELERATION_STRUCTURE;
    constexpr auto flags = D3D12_RESOURCE_FLAG_ALLOW_UNORDERED_ACCESS;
    RayScene fresh;
    fresh.bottom = buffer(device.Get(), low.ResultDataMaxSizeInBytes, D3D12_HEAP_TYPE_DEFAULT, state, flags);
    fresh.top = buffer(device.Get(), high.ResultDataMaxSizeInBytes, D3D12_HEAP_TYPE_DEFAULT, state, flags);
    const UINT64 scratchSize = std::max(low.ScratchDataSizeInBytes, high.ScratchDataSizeInBytes);
    Resource scratch = buffer(device.Get(), std::max<UINT64>(scratchSize, 256), D3D12_HEAP_TYPE_DEFAULT,
                              D3D12_RESOURCE_STATE_UNORDERED_ACCESS, flags);
    bottom.DestAccelerationStructureData = fresh.bottom->GetGPUVirtualAddress();
    top.DestAccelerationStructureData = fresh.top->GetGPUVirtualAddress();
    bottom.ScratchAccelerationStructureData = top.ScratchAccelerationStructureData = scratch->GetGPUVirtualAddress();
    D3D12_RAYTRACING_INSTANCE_DESC instance{};
    instance.Transform[0][0] = instance.Transform[1][1] = instance.Transform[2][2] = 1;
    instance.InstanceMask = 255;
    instance.AccelerationStructure = bottom.DestAccelerationStructureData;
    std::memcpy(upload.data + instanceOffset, &instance, sizeof(instance));

    // Allocate and validate first. A failed replacement leaves the old
    // binding intact, and earlier draws keep their resources until fenced.
    active->retired.reserve(active->retired.size() + 3);
    auto& scene = rayScenes[id];
    retire(scene.bottom);
    retire(scene.top);
    retire(scratch);
    scene = std::move(fresh);
    rayCommands->BuildRaytracingAccelerationStructure(&bottom, 0, nullptr);
    D3D12_RESOURCE_BARRIER order{};
    order.Type = D3D12_RESOURCE_BARRIER_TYPE_UAV;
    // Order both the BLAS write and shared scratch reuse before the TLAS.
    cmd->ResourceBarrier(1, &order);
    rayCommands->BuildRaytracingAccelerationStructure(&top, 0, nullptr);
    order.UAV.pResource = scene.top.Get();
    cmd->ResourceBarrier(1, &order);
    // Queue the build before a graphics list can traverse the new TLAS.
    // The upload pages and scratch allocation remain fence-owned.
    finishList();
}
