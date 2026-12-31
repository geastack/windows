// Included inside Renderer by webgpu.inl. Replays the command stream that
// webgpu-encoder.mts records (opcodes: WgOp there and here) into the shared
// command list. Barriers come from tracked buffer and subresource states;
// a mid-pass heap flush restores the full pass state on the new list.
enum WgOp : UINT { WgBeginRender = 1, WgEndRender, WgBeginCompute, WgEndCompute, WgSetRender, WgSetCompute,
    WgSetGroup, WgSetVertex, WgSetIndex, WgViewport, WgScissor, WgBlendConstant, WgStencilReference, WgDraw,
    WgDrawIndexed, WgDrawIndirect, WgDrawIndexedIndirect, WgDispatch, WgDispatchIndirect, WgBeginOcclusion,
    WgEndOcclusion, WgCopyBuffer, WgCopyBufferToTexture, WgCopyTextureToBuffer, WgCopyTexture, WgClearBuffer,
    WgResolveQuery, WgWriteTimestamp };
struct WgBound {
    int group = 0;
    UINT offsets[16]{}, count = 0;
    bool dirty = false;
};
UINT wgSliceRtvs = UINT_MAX;
struct WgPass {
    bool render = false, compute = false;
    int pipeline = 0, layout = 0;
    ID3D12RootSignature* root = nullptr;
    WgBound groups[4];
    struct Vertex { int buffer = 0; UINT64 offset = 0, size = 0; } vertices[8];
    int index = 0;
    DXGI_FORMAT indexFormat = DXGI_FORMAT_R16_UINT;
    UINT64 indexOffset = 0, indexSize = 0;
    bool verticesDirty = false, indexDirty = false;
    D3D12_CPU_DESCRIPTOR_HANDLE colors[8]{}, depth{};
    UINT colorCount = 0;
    bool hasDepth = false;
    D3D12_VIEWPORT viewport{};
    D3D12_RECT scissor{};
    float blend[4]{};
    UINT stencil = 0, width = 0, height = 0;
    UINT64 serial = 0;
    int occlusion = 0, timestamps = 0;
    UINT timestampEnd = UINT_MAX;
    struct Resolve { int from = 0, to = 0; } resolves[8];
} wgPass;
ComPtr<ID3D12CommandSignature> wgDrawSignature, wgIndexedSignature, wgDispatchSignature;
Resource wgZeros;
UINT64 wgZeroBytes = 0;

struct WgReader {
    const UINT* w;
    UINT at, count;
    UINT u() {
        if (at >= count) throw Error("Truncated WebGPU command stream");
        return w[at++];
    }
    int i() { return int(u()); }
    float f() {
        const UINT bits = u();
        float value;
        std::memcpy(&value, &bits, 4);
        return value;
    }
    UINT64 q() {
        const UINT64 lo = u();
        return lo | (UINT64(u()) << 32);
    }
};

void wgHeaps() {
    ID3D12DescriptorHeap* heaps[]{active->descriptors.heap.Get(), active->samplers.heap.Get()};
    cmd->SetDescriptorHeaps(2, heaps);
}
// Full pass state on a fresh list after a heap overflow flushed mid-pass.
void wgRestore() {
    auto& p = wgPass;
    p.serial = wgListSerial;
    wgHeaps();
    if (p.render) {
        cmd->OMSetRenderTargets(p.colorCount, p.colors, FALSE, p.hasDepth ? &p.depth : nullptr);
        cmd->RSSetViewports(1, &p.viewport);
        cmd->RSSetScissorRects(1, &p.scissor);
        cmd->OMSetBlendFactor(p.blend);
        cmd->OMSetStencilRef(p.stencil);
        p.verticesDirty = p.indexDirty = true;
    }
    p.root = nullptr;
    if (p.pipeline) {
        if (p.render) cmd->SetPipelineState(wgRenders.at(p.pipeline).pso.Get());
        else cmd->SetPipelineState(wgComputes.at(p.pipeline).pso.Get());
    }
    for (auto& g : p.groups) g.dirty = g.group != 0;
}
void wgBindRoot() {
    auto& p = wgPass;
    if (!p.layout) throw Error("No pipeline is set");
    auto* signature = wgPipelineLayouts.at(p.layout).root.Get();
    if (p.root == signature) return;
    p.root = signature;
    if (p.render) cmd->SetGraphicsRootSignature(signature);
    else cmd->SetComputeRootSignature(signature);
    for (auto& g : p.groups) g.dirty = g.group != 0;
}
void wgBindGroups() {
    auto& p = wgPass;
    // Reserve visible descriptors first: a flush here resets every binding.
    UINT views = 0, samplers = 0;
    for (auto& b : p.groups) {
        if (!b.group) continue;
        const auto& g = wgGroups.at(b.group);
        if (g.serial != wgListSerial) {
            views += g.viewCount;
            samplers += g.samplerCount;
        }
    }
    if (descriptorHead + views > active->viewCapacity || samplerHead + samplers > samplerCount) {
        flush();
        wgRestore();
    }
    if (p.serial != wgListSerial) wgRestore();
    wgBindRoot();
    const auto& layout = wgPipelineLayouts.at(p.layout);
    for (UINT index = 0; index < 4; ++index) {
        auto& b = p.groups[index];
        if (!b.group) continue;
        auto& g = wgGroups.at(b.group);
        // Every sync scope (draw or dispatch) sees each resource in one state.
        for (const auto& use : g.uses) {
            if (use.buffer) wgUse(wgBuffers.at(use.buffer), use.state);
            else {
                auto state = use.state;
                const auto& view = wgViews.at(use.view);
                const auto& texture = wgTextures.at(view.texture);
                // A read-only depth attachment may be sampled in the same pass.
                if (state == wgShaderRead && texture.planes && (texture.usage & 0x10) && view.dsv[0] != UINT_MAX)
                    state |= D3D12_RESOURCE_STATE_DEPTH_READ;
                wgUse(view, state);
            }
        }
        if (!b.dirty) continue;
        b.dirty = false;
        require(index < layout.groups.size(), "Bind group index outside the pipeline layout");
        if (g.serial != wgListSerial) {
            g.serial = wgListSerial;
            if (g.viewCount) {
                g.viewBase = descriptorHead;
                descriptorHead += g.viewCount;
                device->CopyDescriptorsSimple(g.viewCount, active->descriptors.cpu(g.viewBase),
                    wgViewHeap.cpu(g.views), D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV);
            }
            if (g.samplerCount) {
                // One visible table per distinct sampler list and command list.
                auto [table, added] = wgSamplerTables.try_emplace(g.samplerSlots, samplerHead);
                if (added) {
                    std::vector<D3D12_CPU_DESCRIPTOR_HANDLE> sources;
                    for (UINT slot : g.samplerSlots) sources.push_back(wgSamplerHeap.cpu(slot));
                    const std::vector<UINT> ones(sources.size(), 1);
                    const auto start = active->samplers.cpu(table->second);
                    device->CopyDescriptors(1, &start, &g.samplerCount, g.samplerCount, sources.data(), ones.data(),
                        D3D12_DESCRIPTOR_HEAP_TYPE_SAMPLER);
                    samplerHead += g.samplerCount;
                }
                g.samplerBase = table->second;
            }
        }
        auto table = [&](int param, D3D12_GPU_DESCRIPTOR_HANDLE handle) {
            if (param < 0) return;
            if (p.render) cmd->SetGraphicsRootDescriptorTable(UINT(param), handle);
            else cmd->SetComputeRootDescriptorTable(UINT(param), handle);
        };
        table(layout.viewParam[index], active->descriptors.gpu(g.viewBase));
        table(layout.samplerParam[index], active->samplers.gpu(g.samplerBase));
        require(b.count == g.dynamic.size(), "Dynamic offset count does not match the bind group layout");
        for (UINT d = 0; d < b.count; ++d) {
            const UINT param = UINT(layout.dynamicParam[index]) + d;
            const auto address = g.dynamic[d].first + b.offsets[d];
            switch (g.dynamic[d].second) {
                case WgUniform:
                    if (p.render) cmd->SetGraphicsRootConstantBufferView(param, address);
                    else cmd->SetComputeRootConstantBufferView(param, address);
                    break;
                case WgStorage:
                    if (p.render) cmd->SetGraphicsRootUnorderedAccessView(param, address);
                    else cmd->SetComputeRootUnorderedAccessView(param, address);
                    break;
                default:
                    if (p.render) cmd->SetGraphicsRootShaderResourceView(param, address);
                    else cmd->SetComputeRootShaderResourceView(param, address);
            }
        }
    }
}
void wgDrawState(UINT firstVertex, UINT firstInstance) {
    auto& p = wgPass;
    require(p.render && p.pipeline, "Draw needs a render pipeline");
    wgBindGroups();
    const auto& r = wgRenders.at(p.pipeline);
    if (p.verticesDirty) {
        p.verticesDirty = false;
        D3D12_VERTEX_BUFFER_VIEW views[8]{};
        for (UINT i = 0; i < r.buffers; ++i) {
            const auto& v = p.vertices[i];
            if (!v.buffer) continue;
            auto& b = wgBuffers.at(v.buffer);
            wgUse(b, D3D12_RESOURCE_STATE_VERTEX_AND_CONSTANT_BUFFER);
            views[i] = {b.res->GetGPUVirtualAddress() + v.offset, UINT(v.size), r.strides[i]};
        }
        if (r.buffers) cmd->IASetVertexBuffers(0, r.buffers, views);
    }
    if (p.indexDirty && p.index) {
        p.indexDirty = false;
        auto& b = wgBuffers.at(p.index);
        wgUse(b, D3D12_RESOURCE_STATE_INDEX_BUFFER);
        const D3D12_INDEX_BUFFER_VIEW view{b.res->GetGPUVirtualAddress() + p.indexOffset, UINT(p.indexSize), p.indexFormat};
        cmd->IASetIndexBuffer(&view);
    }
    const UINT special[2]{firstVertex, firstInstance};
    cmd->SetGraphicsRoot32BitConstants(wgPipelineLayouts.at(p.layout).special, 2, special, 0);
}
void wgDispatchState(UINT x, UINT y, UINT z) {
    auto& p = wgPass;
    require(p.compute && p.pipeline, "Dispatch needs a compute pipeline");
    wgBindGroups();
    const UINT special[3]{x, y, z};
    cmd->SetComputeRoot32BitConstants(wgPipelineLayouts.at(p.layout).special, 3, special, 0);
}
void wgUavBarrier() {
    D3D12_RESOURCE_BARRIER b{};
    b.Type = D3D12_RESOURCE_BARRIER_TYPE_UAV;
    cmd->ResourceBarrier(1, &b);
}
ID3D12CommandSignature* wgSignature(D3D12_INDIRECT_ARGUMENT_TYPE type) {
    auto& held = type == D3D12_INDIRECT_ARGUMENT_TYPE_DRAW ? wgDrawSignature :
        type == D3D12_INDIRECT_ARGUMENT_TYPE_DRAW_INDEXED ? wgIndexedSignature : wgDispatchSignature;
    if (!held) {
        D3D12_INDIRECT_ARGUMENT_DESC arg{};
        arg.Type = type;
        const UINT stride = type == D3D12_INDIRECT_ARGUMENT_TYPE_DRAW ? 16 :
            type == D3D12_INDIRECT_ARGUMENT_TYPE_DRAW_INDEXED ? 20 : 12;
        D3D12_COMMAND_SIGNATURE_DESC desc{stride, 1, &arg, 0};
        check(device->CreateCommandSignature(&desc, nullptr, IID_PPV_ARGS(&held)), "CreateCommandSignature");
    }
    return held.Get();
}
void wgIndirect(D3D12_INDIRECT_ARGUMENT_TYPE type, int buffer, UINT64 offset) {
    auto& b = wgFind(wgBuffers, buffer, "indirect buffer");
    wgUse(b, D3D12_RESOURCE_STATE_INDIRECT_ARGUMENT);
    cmd->ExecuteIndirect(wgSignature(type), 1, b.res.Get(), offset, nullptr, 0);
}

void wgBeginRender(WgReader& in) {
    auto& p = wgPass;
    p = {};
    p.render = true;
    p.colorCount = in.u();
    require(p.colorCount <= 8, "At most eight colour attachments");
    struct Clear { D3D12_CPU_DESCRIPTOR_HANDLE rtv; float color[4]; };
    std::vector<Clear> clears;
    for (UINT i = 0; i < p.colorCount; ++i) {
        const int viewId = in.i(), resolveId = in.i();
        const UINT depthSlice = in.u();
        const UINT load = in.u();
        in.u();  // storeOp: discard is not applied
        Clear c{};
        for (auto& v : c.color) v = in.f();
        if (!viewId) {
            p.colors[i] = {};
            continue;
        }
        auto& v = wgFind(wgViews, viewId, "texture view");
        require(v.rtv != UINT_MAX, "Colour attachment view needs RENDER_ATTACHMENT usage and a renderable format");
        wgUse(v, renderable);
        const auto& t = wgTextures.at(v.texture);
        p.width = std::max(1u, t.width >> v.baseMip);
        p.height = std::max(1u, t.height >> v.baseMip);
        p.colors[i] = wgRtvHeap.cpu(v.rtv);
        if (depthSlice != UINT_MAX) {
            // One slice of a 3D texture: a transient RTV per attachment index.
            require(t.dimension == 3, "depthSlice needs a 3D attachment");
            require(depthSlice < std::max(1u, t.depth >> v.baseMip), "depthSlice is outside the texture");
            if (wgSliceRtvs == UINT_MAX) wgSliceRtvs = wgRtvHeap.take(8);
            D3D12_RENDER_TARGET_VIEW_DESC r{};
            r.Format = v.rtvFormat;
            r.ViewDimension = D3D12_RTV_DIMENSION_TEXTURE3D;
            r.Texture3D = {v.baseMip, depthSlice, 1};
            p.colors[i] = wgRtvHeap.cpu(wgSliceRtvs + i);
            device->CreateRenderTargetView(t.res.Get(), &r, p.colors[i]);
        }
        if (load) {
            c.rtv = p.colors[i];
            clears.push_back(c);
        }
        p.resolves[i] = {viewId, resolveId};
    }
    // D3D12 needs a descriptor in every slot below the highest one used.
    for (UINT i = 0; i < p.colorCount; ++i) if (!p.colors[i].ptr) {
        p.colorCount = i;
        break;
    }
    const int depthId = in.i();
    const UINT depthLoad = in.u();
    in.u();
    const float depthClear = in.f();
    const UINT depthReadOnly = in.u(), stencilLoad = in.u();
    in.u();
    const UINT stencilClear = in.u(), stencilReadOnly = in.u();
    p.occlusion = in.i();
    p.timestamps = in.i();
    const UINT begin = in.u();
    p.timestampEnd = in.u();
    if (depthId) {
        auto& v = wgFind(wgViews, depthId, "texture view");
        require(v.dsv[0] != UINT_MAX, "Depth attachment view needs RENDER_ATTACHMENT usage and a depth format");
        const auto& t = wgTextures.at(v.texture);
        const UINT flags = (depthReadOnly ? 1u : 0u) | (stencilReadOnly || t.planes == 1 ? 2u : 0u);
        const bool readOnly = depthReadOnly && (stencilReadOnly || t.planes == 1);
        wgUse(v, readOnly ? D3D12_RESOURCE_STATE_DEPTH_READ | wgShaderRead : D3D12_RESOURCE_STATE_DEPTH_WRITE);
        p.depth = wgDsvHeap.cpu(v.dsv[flags]);
        p.hasDepth = true;
        p.width = std::max(1u, t.width >> v.baseMip);
        p.height = std::max(1u, t.height >> v.baseMip);
        D3D12_CLEAR_FLAGS clear{};
        if (depthLoad && !depthReadOnly) clear |= D3D12_CLEAR_FLAG_DEPTH;
        if (stencilLoad && !stencilReadOnly && t.planes == 2) clear |= D3D12_CLEAR_FLAG_STENCIL;
        if (clear) cmd->ClearDepthStencilView(p.depth, clear, depthClear, UINT8(stencilClear), 0, nullptr);
    }
    for (auto& c : clears) cmd->ClearRenderTargetView(c.rtv, c.color, 0, nullptr);
    if (p.timestamps && begin != UINT_MAX)
        cmd->EndQuery(wgQueries.at(p.timestamps).heap.Get(), D3D12_QUERY_TYPE_TIMESTAMP, begin);
    p.viewport = {0, 0, float(p.width), float(p.height), 0, 1};
    p.scissor = {0, 0, LONG(p.width), LONG(p.height)};
    wgRestore();
}
void wgEndRender() {
    auto& p = wgPass;
    require(p.render, "end() without a render pass");
    for (UINT i = 0; i < 8; ++i) {
        const auto& r = p.resolves[i];
        if (!r.from || !r.to) continue;
        auto& from = wgViews.at(r.from);
        auto& to = wgFind(wgViews, r.to, "resolve target");
        wgUse(from, D3D12_RESOURCE_STATE_RESOLVE_SOURCE);
        wgUse(to, D3D12_RESOURCE_STATE_RESOLVE_DEST);
        auto& a = wgTextures.at(from.texture);
        auto& b = wgTextures.at(to.texture);
        cmd->ResolveSubresource(b.res.Get(), b.sub(to.baseMip, to.baseLayer, 0), a.res.Get(),
            a.sub(from.baseMip, from.baseLayer, 0), from.rtvFormat);
    }
    if (p.timestamps && p.timestampEnd != UINT_MAX)
        cmd->EndQuery(wgQueries.at(p.timestamps).heap.Get(), D3D12_QUERY_TYPE_TIMESTAMP, p.timestampEnd);
    p = {};
}

// Placed footprints need 512-byte offsets and 256-byte row pitches. Other
// layouts go through an aligned scratch buffer, one row copy per row.
struct WgRegion {
    int texture;
    UINT mip, x, y, z, aspect, w, h, d;
};
D3D12_PLACED_SUBRESOURCE_FOOTPRINT wgFootprint(WgImage& t, const WgRegion& r, UINT subresource, UINT pitch, UINT64 offset,
                                               UINT& blockW, UINT& blockH, UINT& rowBytes) {
    D3D12_RESOURCE_DESC desc = t.res->GetDesc();
    D3D12_PLACED_SUBRESOURCE_FOOTPRINT layout{};
    UINT rows = 0;
    UINT64 row = 0;
    device->GetCopyableFootprints(&desc, subresource, 1, 0, &layout, &rows, &row, nullptr);
    // BC1-BC7 are the block-compressed formats WebGPU exposes here: 4x4 blocks.
    const DXGI_FORMAT format = desc.Format;
    const bool block = (format >= DXGI_FORMAT_BC1_TYPELESS && format <= DXGI_FORMAT_BC5_SNORM) ||
        (format >= DXGI_FORMAT_BC6H_TYPELESS && format <= DXGI_FORMAT_BC7_UNORM_SRGB);
    blockW = block ? 4 : 1;
    blockH = blockW;
    rowBytes = UINT(row) / std::max(1u, (layout.Footprint.Width + blockW - 1) / blockW) *
        ((r.w + blockW - 1) / blockW);
    D3D12_PLACED_SUBRESOURCE_FOOTPRINT f{};
    f.Offset = offset;
    f.Footprint = {layout.Footprint.Format, (r.w + blockW - 1) / blockW * blockW, (r.h + blockH - 1) / blockH * blockH,
        t.dimension == 3 ? r.d : 1, pitch};
    return f;
}
Resource wgScratch(UINT64 bytes) {
    auto res = buffer(device.Get(), std::max<UINT64>(bytes, 256), D3D12_HEAP_TYPE_DEFAULT, destination);
    Resource keep = res;
    retire(keep);
    return res;
}
void wgBufferTexture(bool toTexture, int bufferId, UINT64 offset, UINT bytesPerRow, UINT rowsPerImage, const WgRegion& r) {
    auto& b = wgFind(wgBuffers, bufferId, "buffer");
    auto& t = wgFind(wgTextures, r.texture, "texture");
    require(r.mip < t.levels, "Copy mip level outside texture");
    const UINT plane = t.planes == 2 && r.aspect == 1 ? 1 : 0;
    const bool volume = t.dimension == 3;
    const UINT layers = volume ? 1 : r.d;
    for (UINT layer = 0; layer < layers; ++layer) {
        const UINT sub = t.sub(r.mip, volume ? 0 : r.z + layer, plane);
        UINT blockW, blockH, rowBytes;
        auto f = wgFootprint(t, r, sub, 0, 0, blockW, blockH, rowBytes);
        const UINT blockRows = (r.h + blockH - 1) / blockH;
        const UINT pitch = bytesPerRow ? bytesPerRow : rowBytes;
        const UINT slices = volume ? r.d : 1;
        const UINT imageRows = rowsPerImage ? rowsPerImage : blockRows;
        const UINT64 base = offset + UINT64(layer) * pitch * imageRows;
        const bool direct = base % D3D12_TEXTURE_DATA_PLACEMENT_ALIGNMENT == 0 && pitch % 256 == 0 &&
            (slices == 1 || imageRows == blockRows);
        ID3D12Resource* source = b.res.Get();
        UINT64 at = base;
        UINT alignedPitch = pitch;
        Resource scratch;
        if (!direct) {
            alignedPitch = (rowBytes + 255) & ~255u;
            scratch = wgScratch(UINT64(alignedPitch) * blockRows * slices);
            source = scratch.Get();
            at = 0;
            if (toTexture) {
                wgUse(b, D3D12_RESOURCE_STATE_COPY_SOURCE);
                for (UINT z = 0; z < slices; ++z)
                    for (UINT y = 0; y < blockRows; ++y)
                        cmd->CopyBufferRegion(source, (UINT64(z) * blockRows + y) * alignedPitch, b.res.Get(),
                            base + (UINT64(z) * imageRows + y) * pitch, rowBytes);
                barrier(source, destination, D3D12_RESOURCE_STATE_COPY_SOURCE);
            }
        }
        f.Offset = at;
        f.Footprint.RowPitch = alignedPitch;
        f.Footprint.Depth = slices;
        D3D12_TEXTURE_COPY_LOCATION texture{t.res.Get(), D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX};
        texture.SubresourceIndex = sub;
        D3D12_TEXTURE_COPY_LOCATION linear{source, D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT};
        linear.PlacedFootprint = f;
        const bool whole = t.samples > 1 || t.planes == 2 || (DXGI_FORMAT(f.Footprint.Format) == DXGI_FORMAT_D32_FLOAT) ||
            DXGI_FORMAT(f.Footprint.Format) == DXGI_FORMAT_D16_UNORM;
        const D3D12_BOX box{r.x, r.y, volume ? r.z : 0, r.x + f.Footprint.Width, r.y + f.Footprint.Height,
            (volume ? r.z : 0) + slices};
        if (toTexture) {
            if (direct) wgUse(b, D3D12_RESOURCE_STATE_COPY_SOURCE);
            wgUse(t, r.mip, 1, volume ? 0 : r.z + layer, 1, 1u << plane, destination);
            cmd->CopyTextureRegion(&texture, whole ? 0 : r.x, whole ? 0 : r.y, whole ? 0 : (volume ? r.z : 0), &linear, nullptr);
        } else {
            wgUse(t, r.mip, 1, volume ? 0 : r.z + layer, 1, 1u << plane, D3D12_RESOURCE_STATE_COPY_SOURCE);
            if (direct) wgUse(b, destination);
            cmd->CopyTextureRegion(&linear, 0, 0, 0, &texture, whole ? nullptr : &box);
            if (!direct) {
                barrier(source, destination, D3D12_RESOURCE_STATE_COPY_SOURCE);
                wgUse(b, destination);
                for (UINT z = 0; z < slices; ++z)
                    for (UINT y = 0; y < blockRows; ++y)
                        cmd->CopyBufferRegion(b.res.Get(), base + (UINT64(z) * imageRows + y) * pitch, source,
                            (UINT64(z) * blockRows + y) * alignedPitch, rowBytes);
            }
        }
    }
}
void wgCopyTextures(const WgRegion& a, const WgRegion& b) {
    auto& s = wgFind(wgTextures, a.texture, "texture");
    auto& d = wgFind(wgTextures, b.texture, "texture");
    const bool volume = s.dimension == 3;
    const UINT layers = volume ? 1 : a.d;
    for (UINT layer = 0; layer < layers; ++layer)
        for (UINT plane = 0; plane < s.planes; ++plane) {
            if (s.planes == 2 && a.aspect && plane != (a.aspect == 1 ? 1u : 0u)) continue;
            wgUse(s, a.mip, 1, volume ? 0 : a.z + layer, 1, 1u << plane, D3D12_RESOURCE_STATE_COPY_SOURCE);
            wgUse(d, b.mip, 1, d.dimension == 3 ? 0 : b.z + layer, 1, 1u << plane, destination);
            D3D12_TEXTURE_COPY_LOCATION from{s.res.Get(), D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX};
            from.SubresourceIndex = s.sub(a.mip, volume ? 0 : a.z + layer, plane);
            D3D12_TEXTURE_COPY_LOCATION to{d.res.Get(), D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX};
            to.SubresourceIndex = d.sub(b.mip, d.dimension == 3 ? 0 : b.z + layer, plane);
            const bool whole = s.samples > 1 || s.planes == 2 || (s.usage & 0x10 && d.planes != 1);
            const D3D12_BOX box{a.x, a.y, volume ? a.z : 0, a.x + a.w, a.y + a.h, (volume ? a.z : 0) + (volume ? a.d : 1)};
            cmd->CopyTextureRegion(&to, whole ? 0 : b.x, whole ? 0 : b.y, d.dimension == 3 ? b.z : 0, &from, whole ? nullptr : &box);
        }
}
void wgClearBuffer(int id, UINT64 offset, UINT64 size) {
    auto& b = wgFind(wgBuffers, id, "buffer");
    if (size == UINT64(-1)) size = b.size - offset;
    require(offset + size <= b.size && offset % 4 == 0 && size % 4 == 0, "clearBuffer range invalid");
    if (!size) return;
    if (wgZeroBytes < size) {
        retire(wgZeros);
        wgZeroBytes = std::max<UINT64>(size, 1 << 20);
        wgZeros = buffer(device.Get(), wgZeroBytes, D3D12_HEAP_TYPE_DEFAULT, D3D12_RESOURCE_STATE_COMMON);
    }
    wgUse(b, destination);
    cmd->CopyBufferRegion(b.res.Get(), offset, wgZeros.Get(), 0, size);
}
WgRegion wgRegion(WgReader& in) {
    WgRegion r{};
    r.texture = in.i();
    r.mip = in.u();
    r.x = in.u();
    r.y = in.u();
    r.z = in.u();
    r.aspect = in.u();
    return r;
}
void wgSize(WgReader& in, WgRegion& r) {
    r.w = in.u();
    r.h = in.u();
    r.d = in.u();
}

UINT64 wgSubmit(const UINT* w, UINT count) {
    require(wgReady, "WebGPU is not attached");
    open();
    wgPass = {};
    wgHeaps();
    wgPass.serial = wgListSerial;
    WgReader in{w, 0, count};
    while (in.at < count) {
        const UINT op = in.u();
        auto& p = wgPass;
        if ((p.render || p.compute) && p.serial != wgListSerial) wgRestore();
        switch (op) {
            case WgBeginRender: wgBeginRender(in); break;
            case WgEndRender: wgEndRender(); break;
            case WgBeginCompute: {
                p = {};
                p.compute = true;
                p.timestamps = in.i();
                const UINT begin = in.u();
                p.timestampEnd = in.u();
                if (p.timestamps && begin != UINT_MAX)
                    cmd->EndQuery(wgQueries.at(p.timestamps).heap.Get(), D3D12_QUERY_TYPE_TIMESTAMP, begin);
                wgRestore();
                break;
            }
            case WgEndCompute:
                if (p.timestamps && p.timestampEnd != UINT_MAX)
                    cmd->EndQuery(wgQueries.at(p.timestamps).heap.Get(), D3D12_QUERY_TYPE_TIMESTAMP, p.timestampEnd);
                p = {};
                break;
            case WgSetRender: {
                const int id = in.i();
                auto& r = wgFind(wgRenders, id, "render pipeline");
                p.pipeline = id;
                p.layout = r.layout;
                cmd->SetPipelineState(r.pso.Get());
                cmd->IASetPrimitiveTopology(r.topology);
                p.verticesDirty = true;
                wgBindRoot();
                break;
            }
            case WgSetCompute: {
                const int id = in.i();
                auto& c = wgFind(wgComputes, id, "compute pipeline");
                p.pipeline = id;
                p.layout = c.layout;
                cmd->SetPipelineState(c.pso.Get());
                wgBindRoot();
                break;
            }
            case WgSetGroup: {
                const UINT index = in.u();
                require(index < 4, "Bind group index must be below 4");
                auto& b = p.groups[index];
                b.group = in.i();
                if (b.group) wgFind(wgGroups, b.group, "bind group");
                b.count = in.u();
                require(b.count <= 16, "Too many dynamic offsets");
                for (UINT i = 0; i < b.count; ++i) b.offsets[i] = in.u();
                b.dirty = b.group != 0;
                break;
            }
            case WgSetVertex: {
                const UINT at = in.u();
                require(at < 8, "Vertex buffer slot must be below 8");
                auto& v = p.vertices[at];
                v.buffer = in.i();
                v.offset = in.q();
                v.size = in.q();
                if (v.buffer) {
                    auto& b = wgFind(wgBuffers, v.buffer, "vertex buffer");
                    if (v.size == UINT64(-1)) v.size = b.size - v.offset;
                    require(v.offset + v.size <= b.size, "Vertex buffer range outside buffer");
                }
                p.verticesDirty = true;
                break;
            }
            case WgSetIndex: {
                p.index = in.i();
                p.indexFormat = in.u() == 32 ? DXGI_FORMAT_R32_UINT : DXGI_FORMAT_R16_UINT;
                p.indexOffset = in.q();
                p.indexSize = in.q();
                auto& b = wgFind(wgBuffers, p.index, "index buffer");
                if (p.indexSize == UINT64(-1)) p.indexSize = b.size - p.indexOffset;
                require(p.indexOffset + p.indexSize <= b.size, "Index buffer range outside buffer");
                p.indexDirty = true;
                break;
            }
            case WgViewport:
                p.viewport = {in.f(), in.f(), in.f(), in.f(), in.f(), in.f()};
                cmd->RSSetViewports(1, &p.viewport);
                break;
            case WgScissor: {
                const LONG x = LONG(in.u()), y = LONG(in.u()), sw = LONG(in.u()), sh = LONG(in.u());
                p.scissor = {x, y, x + sw, y + sh};
                cmd->RSSetScissorRects(1, &p.scissor);
                break;
            }
            case WgBlendConstant:
                for (auto& v : p.blend) v = in.f();
                cmd->OMSetBlendFactor(p.blend);
                break;
            case WgStencilReference:
                p.stencil = in.u();
                cmd->OMSetStencilRef(p.stencil);
                break;
            case WgDraw: {
                const UINT vertices = in.u(), instances = in.u(), first = in.u(), firstInstance = in.u();
                wgDrawState(first, firstInstance);
                if (vertices && instances) cmd->DrawInstanced(vertices, instances, first, firstInstance);
                break;
            }
            case WgDrawIndexed: {
                const UINT indices = in.u(), instances = in.u(), first = in.u();
                const INT base = in.i();
                const UINT firstInstance = in.u();
                require(p.index != 0, "drawIndexed needs an index buffer");
                wgDrawState(UINT(base), firstInstance);
                if (indices && instances) cmd->DrawIndexedInstanced(indices, instances, first, base, firstInstance);
                break;
            }
            case WgDrawIndirect: case WgDrawIndexedIndirect: {
                const int buffer = in.i();
                const UINT64 offset = in.q();
                if (op == WgDrawIndexedIndirect) require(p.index != 0, "drawIndexedIndirect needs an index buffer");
                wgDrawState(0, 0);
                wgIndirect(op == WgDrawIndirect ? D3D12_INDIRECT_ARGUMENT_TYPE_DRAW : D3D12_INDIRECT_ARGUMENT_TYPE_DRAW_INDEXED,
                    buffer, offset);
                break;
            }
            case WgDispatch: {
                const UINT x = in.u(), y = in.u(), z = in.u();
                wgDispatchState(x, y, z);
                if (x && y && z) cmd->Dispatch(x, y, z);
                wgUavBarrier();
                break;
            }
            case WgDispatchIndirect: {
                const int buffer = in.i();
                const UINT64 offset = in.q();
                wgDispatchState(0, 0, 0);
                wgIndirect(D3D12_INDIRECT_ARGUMENT_TYPE_DISPATCH, buffer, offset);
                wgUavBarrier();
                break;
            }
            case WgBeginOcclusion:
                require(p.occlusion != 0, "Render pass has no occlusionQuerySet");
                cmd->BeginQuery(wgQueries.at(p.occlusion).heap.Get(), D3D12_QUERY_TYPE_OCCLUSION, in.u());
                break;
            case WgEndOcclusion:
                cmd->EndQuery(wgQueries.at(p.occlusion).heap.Get(), D3D12_QUERY_TYPE_OCCLUSION, in.u());
                break;
            case WgCopyBuffer: {
                const int from = in.i();
                const UINT64 fromOffset = in.q();
                const int to = in.i();
                const UINT64 toOffset = in.q(), size = in.q();
                auto& a = wgFind(wgBuffers, from, "buffer");
                auto& b = wgFind(wgBuffers, to, "buffer");
                require(fromOffset + size <= a.size && toOffset + size <= b.size, "copyBufferToBuffer range outside buffer");
                if (!size) break;
                wgUse(a, D3D12_RESOURCE_STATE_COPY_SOURCE);
                wgUse(b, destination);
                cmd->CopyBufferRegion(b.res.Get(), toOffset, a.res.Get(), fromOffset, size);
                break;
            }
            case WgCopyBufferToTexture: {
                const int buffer = in.i();
                const UINT64 offset = in.q();
                const UINT bytesPerRow = in.u(), rowsPerImage = in.u();
                auto r = wgRegion(in);
                wgSize(in, r);
                if (r.w && r.h && r.d) wgBufferTexture(true, buffer, offset, bytesPerRow, rowsPerImage, r);
                break;
            }
            case WgCopyTextureToBuffer: {
                auto r = wgRegion(in);
                const int buffer = in.i();
                const UINT64 offset = in.q();
                const UINT bytesPerRow = in.u(), rowsPerImage = in.u();
                wgSize(in, r);
                if (r.w && r.h && r.d) wgBufferTexture(false, buffer, offset, bytesPerRow, rowsPerImage, r);
                break;
            }
            case WgCopyTexture: {
                auto a = wgRegion(in);
                auto b = wgRegion(in);
                wgSize(in, a);
                b.w = a.w;
                b.h = a.h;
                b.d = a.d;
                if (a.w && a.h && a.d) wgCopyTextures(a, b);
                break;
            }
            case WgClearBuffer: {
                const int id = in.i();
                const UINT64 offset = in.q(), size = in.q();
                wgClearBuffer(id, offset, size);
                break;
            }
            case WgResolveQuery: {
                auto& q = wgFind(wgQueries, in.i(), "query set");
                const UINT first = in.u(), n = in.u();
                auto& b = wgFind(wgBuffers, in.i(), "buffer");
                const UINT64 offset = in.q();
                require(first + n <= q.count && offset + UINT64(n) * 8 <= b.size, "resolveQuerySet range invalid");
                wgUse(b, destination);
                cmd->ResolveQueryData(q.heap.Get(), q.type ? D3D12_QUERY_TYPE_TIMESTAMP : D3D12_QUERY_TYPE_OCCLUSION,
                    first, n, b.res.Get(), offset);
                if (q.type) wgTicksToNanoseconds(b, offset, n);
                break;
            }
            case WgWriteTimestamp: {
                auto& q = wgFind(wgQueries, in.i(), "query set");
                cmd->EndQuery(q.heap.Get(), D3D12_QUERY_TYPE_TIMESTAMP, in.u());
                break;
            }
            default: throw Error("Unknown WebGPU command " + std::to_string(op));
        }
    }
    require(!wgPass.render && !wgPass.compute, "Command buffer ended inside a pass");
    finishList();
    return completed;
}

// WebGPU timestamps are nanoseconds. Scale queue ticks in place when the
// queue clock is not already 1 GHz.
ComPtr<ID3D12RootSignature> wgTickRoot;
ComPtr<ID3D12PipelineState> wgTickPSO;
void wgTicksToNanoseconds(WgBuffer& b, UINT64 offset, UINT count) {
    if (frequency == 1000000000ull || !count) return;
    if (!wgTickPSO) {
        static constexpr auto source = R"(
            RWByteAddressBuffer data : register(u0);
            cbuffer Scale : register(b0) { uint offset; uint count; float scale; };
            [numthreads(64, 1, 1)] void main(uint3 id : SV_DispatchThreadID) {
                if (id.x >= count) return;
                const uint at = offset + id.x * 8;
                uint2 v = data.Load2(at);
                double ticks = double(v.x) + double(v.y) * 4294967296.0;
                double ns = ticks * double(scale);
                uint hi = uint(ns / 4294967296.0);
                data.Store2(at, uint2(uint(ns - double(hi) * 4294967296.0), hi));
            })";
        D3D12_DESCRIPTOR_RANGE range{D3D12_DESCRIPTOR_RANGE_TYPE_UAV, 1, 0, 0, 0};
        D3D12_ROOT_PARAMETER params[2]{};
        params[0].ParameterType = D3D12_ROOT_PARAMETER_TYPE_UAV;
        params[0].Descriptor = {0, 0};
        params[1].ParameterType = D3D12_ROOT_PARAMETER_TYPE_32BIT_CONSTANTS;
        params[1].Constants = {0, 0, 3};
        (void)range;
        D3D12_ROOT_SIGNATURE_DESC desc{2, params, 0, nullptr, D3D12_ROOT_SIGNATURE_FLAG_NONE};
        ComPtr<ID3DBlob> blob, errors;
        check(D3D12SerializeRootSignature(&desc, D3D_ROOT_SIGNATURE_VERSION_1, &blob, &errors), "Serialize tick root");
        check(device->CreateRootSignature(0, blob->GetBufferPointer(), blob->GetBufferSize(), IID_PPV_ARGS(&wgTickRoot)),
            "CreateRootSignature");
        WgModule m;
        m.source = source;
        auto cs = wgCompile(m, "main", "cs_6_0");
        D3D12_COMPUTE_PIPELINE_STATE_DESC pso{};
        pso.pRootSignature = wgTickRoot.Get();
        pso.CS = {cs->GetBufferPointer(), cs->GetBufferSize()};
        check(device->CreateComputePipelineState(&pso, IID_PPV_ARGS(&wgTickPSO)), "Tick pipeline");
    }
    wgUse(b, D3D12_RESOURCE_STATE_UNORDERED_ACCESS);
    cmd->SetComputeRootSignature(wgTickRoot.Get());
    cmd->SetPipelineState(wgTickPSO.Get());
    cmd->SetComputeRootUnorderedAccessView(0, b.res->GetGPUVirtualAddress());
    const float scale = float(1e9 / double(frequency));
    UINT constants[3]{UINT(offset), count, 0};
    std::memcpy(constants + 2, &scale, 4);
    cmd->SetComputeRoot32BitConstants(1, 3, constants, 0);
    cmd->Dispatch((count + 63) / 64, 1, 1);
    wgUavBarrier();
    wgPass.root = nullptr;
}

// Rows of about 1 MiB per part: a 1024x1024 RGBA8 image is four parts, a
// 4096x4096 one sixty-four.
UINT wgRowsPerPart(UINT64 rowBytes) { return UINT(std::max<UINT64>(1, (1ull << 20) / std::max<UINT64>(1, rowBytes))); }
// Runs rows(begin, end) over count rows: on the calling thread for less
// than 1 MiB, else split across the copy workers with this thread helping;
// returns once every row is written.
void wgCopyRowsNow(UINT count, UINT64 rowBytes, std::function<void(UINT, UINT)> rows) {
    const UINT step = wgRowsPerPart(rowBytes);
    uploadCounters.sync++;
    uploadCounters.bytes += UINT64(count) * rowBytes;
    if (count <= step) {
        rows(0, count);
        return;
    }
    auto task = std::make_shared<CopyTask>();
    task->rows = std::move(rows);
    task->count = count;
    task->step = step;
    task->bytes = UINT64(count) * rowBytes;
    task->stat = currentEntry;
    copyWorkers.push(task);
    copyWorkers.finish(*task);
}

// Upload rows into a texture region, as queue.writeTexture. The source is a
// JavaScript array the caller may change after the call, so its rows are in
// the upload page before the call returns (split across the copy workers).
// u32 [texture, mip, x, y, z, aspect, w, h, d, bytesPerRow, rowsPerImage]
void wgWriteTexture(const UINT* d, const BYTE* data, double bytes) {
    WgRegion r{int(d[0]), d[1], d[2], d[3], d[4], d[5], d[6], d[7], d[8]};
    if (!r.w || !r.h || !r.d) return;
    auto& t = wgFind(wgTextures, r.texture, "texture");
    const bool volume = t.dimension == 3;
    const UINT plane = t.planes == 2 && r.aspect == 1 ? 1 : 0;
    UINT blockW, blockH, rowBytes;
    auto f = wgFootprint(t, r, t.sub(r.mip, 0, plane), 0, 0, blockW, blockH, rowBytes);
    const UINT blockRows = (r.h + blockH - 1) / blockH;
    const UINT pitch = d[9] ? d[9] : rowBytes, imageRows = d[10] ? d[10] : blockRows;
    const UINT aligned = (rowBytes + 255) & ~255u;
    const UINT layers = volume ? 1 : r.d, count = volume ? r.d : 1;
    require((UINT64(layers - 1 + count - 1) * imageRows + blockRows - 1) * pitch + rowBytes <= UINT64(bytes),
        "writeTexture data too small");
    for (UINT layer = 0; layer < layers; ++layer) {
        auto slice = wgStage(UINT64(aligned) * blockRows * count);
        BYTE* const out = slice.data;
        wgCopyRowsNow(count * blockRows, rowBytes, [=](UINT begin, UINT end) {
            for (UINT i = begin; i < end; ++i) {
                const UINT z = i / blockRows, y = i % blockRows;
                std::memcpy(out + UINT64(i) * aligned, data + (UINT64(layer + z) * imageRows + y) * pitch, rowBytes);
            }
        });
        const UINT sub = t.sub(r.mip, volume ? 0 : r.z + layer, plane);
        wgUse(t, r.mip, 1, volume ? 0 : r.z + layer, 1, 1u << plane, destination);
        f.Offset = slice.offset;
        f.Footprint.RowPitch = aligned;
        f.Footprint.Depth = count;
        D3D12_TEXTURE_COPY_LOCATION texture{t.res.Get(), D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX};
        texture.SubresourceIndex = sub;
        D3D12_TEXTURE_COPY_LOCATION linear{slice.resource, D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT};
        linear.PlacedFootprint = f;
        const bool whole = t.planes == 2 || f.Footprint.Format == DXGI_FORMAT_D32_FLOAT ||
            f.Footprint.Format == DXGI_FORMAT_D16_UNORM;
        cmd->CopyTextureRegion(&texture, whole ? 0 : r.x, whole ? 0 : r.y, volume ? r.z : 0, &linear, nullptr);
    }
}

// copyExternalImageToTexture into an RGBA8 / BGRA8 texture, straight from
// the source's straight-alpha RGBA8 rows into the upload slice. d: texture,
// mip, x, y, w, h, source stride (bytes), source x, source y, flags (1 flipY,
// 2 premultiply alpha, 4 swap red and blue, 8 unpremultiply a premultiplied
// source, 16 the source never changes), array layer.
// The texture copy is recorded at once. With flag 16 the rows are converted
// by the copy workers after the call returns, reading the source directly;
// the answer is the fence value of the list holding the copy, and the caller
// keeps the source alive until the queue reaches it (the list executes only
// once its rows are written). Without it the rows are written before the call
// returns (split across the workers) and the answer is 0.
double wgCopyImage(const UINT* d, const BYTE* data, double bytes) {
    const int id = int(d[0]);
    const UINT mip = d[1], x = d[2], y = d[3], w = d[4], h = d[5], stride = d[6], ox = d[7], oy = d[8], flags = d[9], layer = d[10];
    if (!w || !h) return 0;
    auto& t = wgFind(wgTextures, id, "texture");
    require(t.dimension != 3 && t.planes == 1 && layer < t.layers(), "copyExternalImageToTexture needs a layer of a 2D colour texture");
    require(UINT64(oy + h - 1) * stride + UINT64(ox + w) * 4 <= UINT64(bytes), "copyExternalImageToTexture source too small");
    WgRegion r{id, mip, x, y, 0, 0, w, h, 1};
    UINT blockW, blockH, rowBytes;
    auto f = wgFootprint(t, r, t.sub(mip, layer, 0), 0, 0, blockW, blockH, rowBytes);
    require(rowBytes == w * 4, "copyExternalImageToTexture needs a 4-byte format");
    const UINT aligned = (rowBytes + 255) & ~255u;
    auto slice = wgStage(UINT64(aligned) * h);
    const bool flip = flags & 1, premultiply = flags & 2, swap = flags & 4, unpremultiply = (flags & 8) && !premultiply;
    const bool owned = (flags & 16) != 0;
    // round(c * a / 255) for every (a, c).
    static const auto table = [] {
        std::vector<BYTE> v(256 * 256);
        for (UINT a = 0; a < 256; ++a) for (UINT c = 0; c < 256; ++c) v[a * 256 + c] = BYTE((c * a + 127) / 255);
        return v;
    }();
    // round(c * 255 / a), at most 255, for every (a, c); 0 where a is 0.
    static const auto inverse = [] {
        std::vector<BYTE> v(256 * 256);
        for (UINT a = 1; a < 256; ++a) for (UINT c = 0; c < 256; ++c) v[a * 256 + c] = BYTE(std::min(255u, (c * 255 + a / 2) / a));
        return v;
    }();
    const BYTE* scale = premultiply ? table.data() : unpremultiply ? inverse.data() : nullptr;
    BYTE* const out = slice.data;
    const auto rows = [=](UINT begin, UINT end) {
        std::vector<UINT> row(scale || swap ? w : 0);
        for (UINT i = begin; i < end; ++i) {
            const BYTE* from = data + UINT64(flip ? oy + h - 1 - i : oy + i) * stride + UINT64(ox) * 4;
            BYTE* to = out + UINT64(i) * aligned;
            if (row.empty()) {
                std::memcpy(to, from, rowBytes);
                continue;
            }
            // Rewritten in cached memory, then one copy into the write-combined upload heap.
            std::memcpy(row.data(), from, rowBytes);
            if (!scale) {
                // The swap alone: bit operations the compiler vectorizes.
                for (UINT& v : row) v = (v & 0xff00ff00u) | ((v >> 16) & 0xffu) | ((v & 0xffu) << 16);
                std::memcpy(to, row.data(), rowBytes);
                continue;
            }
            for (UINT& v : row) {
                UINT r0 = v & 0xff, g = (v >> 8) & 0xff, b = (v >> 16) & 0xff;
                const UINT a = v >> 24;
                if (scale && a != 255) {
                    const BYTE* m = scale + a * 256;
                    r0 = m[r0], g = m[g], b = m[b];
                }
                v = swap ? (b | g << 8 | r0 << 16 | a << 24) : (r0 | g << 8 | b << 16 | a << 24);
            }
            std::memcpy(to, row.data(), rowBytes);
        }
    };
    double held = 0;
    if (owned) {
        auto task = std::make_shared<CopyTask>();
        task->rows = rows;
        task->count = h;
        task->step = wgRowsPerPart(rowBytes);
        task->bytes = UINT64(rowBytes) * h;
        task->stat = currentEntry;
        uploadCounters.async++;
        uploadCounters.bytes += task->bytes;
        active->uploads.push_back(task);
        copyWorkers.push(task);
        // The open list gets the next fence value when it closes.
        held = double(completed + 1);
    } else {
        GEA_STEP("native.copyImageRows")
        wgCopyRowsNow(h, rowBytes, rows);
    }
    wgUse(t, mip, 1, layer, 1, 1, destination);
    f.Offset = slice.offset;
    f.Footprint.RowPitch = aligned;
    f.Footprint.Depth = 1;
    D3D12_TEXTURE_COPY_LOCATION texture{t.res.Get(), D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX};
    texture.SubresourceIndex = t.sub(mip, layer, 0);
    D3D12_TEXTURE_COPY_LOCATION linear{slice.resource, D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT};
    linear.PlacedFootprint = f;
    cmd->CopyTextureRegion(&texture, x, y, 0, &linear, nullptr);
    return held;
}

// The canvas texture is flipped into the shared screen image, which the
// existing present path shows in the window (or keeps, when hidden).
void wgPresent(int textureId) {
    auto& t = wgFind(wgTextures, textureId, "texture");
    if (t.width != width || t.height != height) resize(int(t.width), int(t.height));
    open();
    wgUse(t, 0, 1, 0, 1, 1, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
    const auto base = reserveViews(kStageTextures);
    D3D12_SHADER_RESOURCE_VIEW_DESC s{};
    s.Format = t.format;
    s.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
    s.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2D;
    s.Texture2D.MipLevels = 1;
    device->CreateShaderResourceView(t.res.Get(), &s, active->descriptors.cpu(base));
    auto& output = images.at(-1);
    transition(output, 0, renderable);
    const auto color = rtv.cpu(frameCount);
    cmd->OMSetRenderTargets(1, &color, FALSE, nullptr);
    const D3D12_VIEWPORT vp{0, 0, float(width), float(height), 0, 1};
    const D3D12_RECT rect{0, 0, LONG(width), LONG(height)};
    cmd->RSSetViewports(1, &vp);
    cmd->RSSetScissorRects(1, &rect);
    ID3D12DescriptorHeap* heaps[]{active->descriptors.heap.Get()};
    cmd->SetDescriptorHeaps(1, heaps);
    cmd->SetGraphicsRootSignature(root.Get());
    cmd->SetGraphicsRootDescriptorTable(PixelSRV, active->descriptors.gpu(base));
    if (!presentPSO) setupPresentation();
    cmd->SetPipelineState(presentPSO.Get());
    cmd->IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
    cmd->DrawInstanced(3, 1, 0, 0);
    // Later WebGL draws expect their own heaps and root signature.
    viewsByStage[0].revision = viewsByStage[1].revision = UINT64_MAX;
    present();
}
