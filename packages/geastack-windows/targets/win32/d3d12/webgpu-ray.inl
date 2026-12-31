// gea-ray-query: acceleration structures over triangles in GPUBuffers, bound
// as RaytracingAccelerationStructure SRVs for WGSL ray queries (naga writes
// RayQuery<> for HLSL, Shader Model 6.5). Included inside Renderer.
struct WgAccel {
    Resource bottom, top;
    UINT triangles = 0;
};
std::unordered_map<int, WgAccel> wgAccels;

// u32 [geometryCount, then per geometry: vertexBuffer, vertexOffset lo, hi,
//      vertexStride, vertexCount, indexBuffer, indexOffset lo, hi,
//      indexFormat (0, 16, 32), indexCount, opaque]
// One bottom level with every geometry, one identity instance on top.
void wgCreateAccel(int id, const UINT* w, int count) {
    require(raySupport(), "gea-ray-query needs DirectX inline ray queries");
    require(count >= 1 && w[0] >= 1 && UINT(count) == 1 + w[0] * 11, "Malformed acceleration structure descriptor");
    open();
    std::vector<D3D12_RAYTRACING_GEOMETRY_DESC> geometries(w[0]);
    UINT triangles = 0;
    for (UINT i = 0; i < w[0]; ++i) {
        const UINT* g = w + 1 + i * 11;
        auto& vb = wgFind(wgBuffers, int(g[0]), "vertex buffer");
        const UINT64 vo = g[1] | (UINT64(g[2]) << 32), stride = g[3], vertices = g[4];
        require(stride >= 12 && stride % 4 == 0, "Acceleration structure vertex stride must be a multiple of 4, at least 12");
        require(vertices >= 3 && vo % 4 == 0 && vo + (vertices - 1) * stride + 12 <= vb.size,
            "Acceleration structure vertices are outside their buffer");
        wgUse(vb, D3D12_RESOURCE_STATE_NON_PIXEL_SHADER_RESOURCE);
        auto& d = geometries[i];
        d.Type = D3D12_RAYTRACING_GEOMETRY_TYPE_TRIANGLES;
        d.Flags = g[10] ? D3D12_RAYTRACING_GEOMETRY_FLAG_OPAQUE : D3D12_RAYTRACING_GEOMETRY_FLAG_NONE;
        d.Triangles.VertexFormat = DXGI_FORMAT_R32G32B32_FLOAT;
        d.Triangles.VertexBuffer = {vb.res->GetGPUVirtualAddress() + vo, stride};
        d.Triangles.VertexCount = UINT(vertices);
        UINT corners = UINT(vertices);
        if (g[8]) {
            auto& ib = wgFind(wgBuffers, int(g[5]), "index buffer");
            const UINT64 io = g[6] | (UINT64(g[7]) << 32), bytes = g[8] / 8;
            require(g[8] == 16 || g[8] == 32, "Acceleration structure index format must be uint16 or uint32");
            require(io % bytes == 0 && io + UINT64(g[9]) * bytes <= ib.size, "Acceleration structure indices are outside their buffer");
            wgUse(ib, D3D12_RESOURCE_STATE_NON_PIXEL_SHADER_RESOURCE);
            d.Triangles.IndexFormat = g[8] == 16 ? DXGI_FORMAT_R16_UINT : DXGI_FORMAT_R32_UINT;
            d.Triangles.IndexBuffer = ib.res->GetGPUVirtualAddress() + io;
            d.Triangles.IndexCount = g[9];
            corners = g[9];
        }
        require(corners % 3 == 0 && corners >= 3, "Acceleration structure geometry must be a triangle list");
        triangles += corners / 3;
    }
    D3D12_BUILD_RAYTRACING_ACCELERATION_STRUCTURE_DESC bottom{}, top{};
    bottom.Inputs.Type = D3D12_RAYTRACING_ACCELERATION_STRUCTURE_TYPE_BOTTOM_LEVEL;
    bottom.Inputs.Flags = D3D12_RAYTRACING_ACCELERATION_STRUCTURE_BUILD_FLAG_PREFER_FAST_TRACE;
    bottom.Inputs.NumDescs = UINT(geometries.size());
    bottom.Inputs.DescsLayout = D3D12_ELEMENTS_LAYOUT_ARRAY;
    bottom.Inputs.pGeometryDescs = geometries.data();
    auto instances = stage(sizeof(D3D12_RAYTRACING_INSTANCE_DESC), D3D12_RAYTRACING_INSTANCE_DESCS_BYTE_ALIGNMENT);
    top.Inputs.Type = D3D12_RAYTRACING_ACCELERATION_STRUCTURE_TYPE_TOP_LEVEL;
    top.Inputs.Flags = bottom.Inputs.Flags;
    top.Inputs.NumDescs = 1;
    top.Inputs.DescsLayout = D3D12_ELEMENTS_LAYOUT_ARRAY;
    top.Inputs.InstanceDescs = instances.address;
    D3D12_RAYTRACING_ACCELERATION_STRUCTURE_PREBUILD_INFO low{}, high{};
    rayDevice->GetRaytracingAccelerationStructurePrebuildInfo(&bottom.Inputs, &low);
    rayDevice->GetRaytracingAccelerationStructurePrebuildInfo(&top.Inputs, &high);
    require(low.ResultDataMaxSizeInBytes && high.ResultDataMaxSizeInBytes, "Unsupported acceleration structure geometry");
    constexpr auto state = D3D12_RESOURCE_STATE_RAYTRACING_ACCELERATION_STRUCTURE;
    constexpr auto flags = D3D12_RESOURCE_FLAG_ALLOW_UNORDERED_ACCESS;
    WgAccel fresh;
    fresh.triangles = triangles;
    fresh.bottom = buffer(device.Get(), low.ResultDataMaxSizeInBytes, D3D12_HEAP_TYPE_DEFAULT, state, flags);
    fresh.top = buffer(device.Get(), high.ResultDataMaxSizeInBytes, D3D12_HEAP_TYPE_DEFAULT, state, flags);
    Resource scratch = buffer(device.Get(), std::max<UINT64>(std::max(low.ScratchDataSizeInBytes, high.ScratchDataSizeInBytes), 256),
                              D3D12_HEAP_TYPE_DEFAULT, D3D12_RESOURCE_STATE_UNORDERED_ACCESS, flags);
    bottom.DestAccelerationStructureData = fresh.bottom->GetGPUVirtualAddress();
    top.DestAccelerationStructureData = fresh.top->GetGPUVirtualAddress();
    bottom.ScratchAccelerationStructureData = top.ScratchAccelerationStructureData = scratch->GetGPUVirtualAddress();
    D3D12_RAYTRACING_INSTANCE_DESC instance{};
    instance.Transform[0][0] = instance.Transform[1][1] = instance.Transform[2][2] = 1;
    instance.InstanceMask = 255;
    instance.AccelerationStructure = bottom.DestAccelerationStructureData;
    std::memcpy(instances.data, &instance, sizeof(instance));
    rayCommands->BuildRaytracingAccelerationStructure(&bottom, 0, nullptr);
    D3D12_RESOURCE_BARRIER order{};
    order.Type = D3D12_RESOURCE_BARRIER_TYPE_UAV;
    cmd->ResourceBarrier(1, &order);
    rayCommands->BuildRaytracingAccelerationStructure(&top, 0, nullptr);
    order.UAV.pResource = fresh.top.Get();
    cmd->ResourceBarrier(1, &order);
    retire(scratch);
    auto old = wgAccels.find(id);
    if (old != wgAccels.end()) {
        retire(old->second.bottom);
        retire(old->second.top);
    }
    wgAccels[id] = std::move(fresh);
    finishList();
}
void wgAccelView(int id, D3D12_CPU_DESCRIPTOR_HANDLE at) {
    auto& a = wgFind(wgAccels, id, "acceleration structure");
    D3D12_SHADER_RESOURCE_VIEW_DESC s{};
    s.ViewDimension = D3D12_SRV_DIMENSION_RAYTRACING_ACCELERATION_STRUCTURE;
    s.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
    s.RaytracingAccelerationStructure.Location = a.top->GetGPUVirtualAddress();
    device->CreateShaderResourceView(nullptr, &s, at);
}
void wgReleaseAccel(int id) {
    auto it = wgAccels.find(id);
    if (it == wgAccels.end()) return;
    retire(it->second.bottom);
    retire(it->second.top);
    wgAccels.erase(it);
}
