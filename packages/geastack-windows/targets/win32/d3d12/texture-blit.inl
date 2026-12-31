// Hardware blits for color resolves and copies. The filtered path draws a
// triangle into one subresource and binds only the disjoint source level.
// Mapping each cube face through an array SRV avoids seams from accidentally
// sampling outside the source face in edge texels.
ComPtr<ID3D12RootSignature> blitRoot;
std::unordered_map<UINT, ComPtr<ID3D12PipelineState>> blitStates;
void makeBlitRoot() {
    D3D12_DESCRIPTOR_RANGE range{D3D12_DESCRIPTOR_RANGE_TYPE_SRV, 1, 0, 0, 0};
    D3D12_ROOT_PARAMETER params[2]{};
    params[0].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    params[0].DescriptorTable = {1, &range};
    params[0].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;
    params[1].ParameterType = D3D12_ROOT_PARAMETER_TYPE_32BIT_CONSTANTS;
    params[1].Constants = {0, 0, 8};
    D3D12_STATIC_SAMPLER_DESC ss[2]{};
    for (UINT i = 0; i < 2; i++) {
        auto& s = ss[i];
        s.Filter = i ? D3D12_FILTER_MIN_MAG_MIP_POINT : D3D12_FILTER_MIN_MAG_LINEAR_MIP_POINT;
        s.AddressU = s.AddressV = s.AddressW = D3D12_TEXTURE_ADDRESS_MODE_CLAMP;
        s.MaxLOD = D3D12_FLOAT32_MAX;
        s.MaxAnisotropy = 1;
        s.ComparisonFunc = D3D12_COMPARISON_FUNC_ALWAYS;
        s.ShaderRegister = i;
        s.ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;
    }
    D3D12_ROOT_SIGNATURE_DESC d{2, params, 2, ss, D3D12_ROOT_SIGNATURE_FLAG_NONE};
    ComPtr<ID3DBlob> blob, errors;
    check(D3D12SerializeRootSignature(&d, D3D_ROOT_SIGNATURE_VERSION_1, &blob, &errors),
          "Serialize blit root");
    check(device->CreateRootSignature(0, blob->GetBufferPointer(), blob->GetBufferSize(),
                                      IID_PPV_ARGS(&blitRoot)),
          "Create blit root");
}
// Copy variants encode 2D, array, 3D, or multisample in their low two bits.
enum : UINT {
    ClearFloat = 5,
    ClearInt = 6,
    ClearUint = 7,
    ClearStencil = 8,
    CopyDepth = 12,
    CopyStencil = 16,
    CopyInt = 20,
    CopyUint = 24
};
ID3D12PipelineState* blitPipeline(UINT kind, const Image& target,
                                  UINT writeMask = D3D12_COLOR_WRITE_ENABLE_ALL) {
    if (!blitRoot) makeBlitRoot();
    const auto format = target.format.isDepth() ? target.format.depth : target.format.view;
    const UINT key = UINT(format) | (kind << 10) | (target.samples << 16) | (writeMask << 24);
    auto& pso = blitStates[key];
    if (pso) return pso.Get();
    static const char shader[] = R"hlsl(
#if KIND>=5 && KIND<=8
cbuffer Params:register(b0){uint4 value;}
#else
cbuffer Params:register(b0){float4 transform;float4 region;}
#endif
SamplerState bilinear:register(s0);
SamplerState nearest:register(s1);
float4 vs(uint id:SV_VertexID):SV_Position {
    return float4(id==1 ? 3 : -1,id==2 ? 3 : -1,0,1);
}
#if KIND>=12
// Integer attachments and depth/stencil resolves use an exact sample. In
// particular, resolving stencil by averaging adjacent samples is undefined.
#if KIND>=24
#define T uint4
#elif KIND>=20
#define T int4
#elif KIND>=16
#define T uint2
#else
#define T float
#endif
#if DIMENSION==3
Texture2DMS<T> source:register(t0);
T fetch(int2 p) { return source.Load(p,0); }
#elif DIMENSION==2
Texture3D<T> source:register(t0);
T fetch(int2 p) { return source.Load(int4(p,int(region.x),0)); }
#elif DIMENSION==1
Texture2DArray<T> source:register(t0);
T fetch(int2 p) { return source.Load(int4(p,0,0)); }
#else
Texture2D<T> source:register(t0);
T fetch(int2 p) { return source.Load(int3(p,0)); }
#endif
#if KIND>=20
T ps(float4 p:SV_Position):SV_Target {
#elif KIND>=16
void ps(float4 p:SV_Position) {
#else
float ps(float4 p:SV_Position):SV_Depth {
#endif
    float2 uv=p.xy*transform.xy+transform.zw;
    if(any(uv<0)||any(uv>=1))discard;
    T value=fetch(int2(uv*region.zw));
#if KIND>=16 && KIND<20
    if(region.y!=0 && (value.y & uint(region.y))==0)discard;
#else
    return value;
#endif
}
#elif KIND==8
void ps(){}
#elif KIND==7
uint4 ps():SV_Target { return value; }
#elif KIND==6
int4 ps():SV_Target { return asint(value); }
#elif KIND==5
float4 ps():SV_Target { return asfloat(value); }
#elif KIND==3
Texture2DMS<float4> source:register(t0);
float4 ps(float4 p:SV_Position):SV_Target {
    float2 uv=p.xy*transform.xy+transform.zw;
    if(any(uv<0)||any(uv>=1))discard;
    int2 pixel=int2(uv*region.zw);
    uint width,height,n;
    source.GetDimensions(width,height,n);
    float4 color=0;
    for(uint i=0;i<n;++i)color+=source.Load(pixel,i);
    return color/n;
}
#else
#if KIND==2
Texture3D<float4> source:register(t0);
#elif KIND==1
Texture2DArray<float4> source:register(t0);
#else
Texture2D<float4> source:register(t0);
#endif
float4 ps(float4 p:SV_Position):SV_Target {
    float2 uv=p.xy*transform.xy+transform.zw;
    if(any(uv<0)||any(uv>=1))discard;
#if KIND==0
    float2 coord=uv;
#else
    float3 coord=float3(uv,region.x);
#endif
    if(region.y==0)return source.SampleLevel(nearest,coord,0);
    return source.SampleLevel(bilinear,coord,0);
}
#endif
)hlsl";
    const std::string variant = std::to_string(kind), dimension = std::to_string(kind % 4);
    D3D_SHADER_MACRO defs[] = {
        {"KIND", variant.c_str()}, {"DIMENSION", dimension.c_str()}, {nullptr, nullptr}};
    auto build = [&](const char* entry, const char* profile) {
        ComPtr<ID3DBlob> blob, errors;
        const HRESULT hr = D3DCompile(shader, sizeof(shader) - 1, "D3D12 blit", defs, nullptr, entry, profile,
                                      D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &blob, &errors);
        if (FAILED(hr) && errors) throw Error(static_cast<const char*>(errors->GetBufferPointer()));
        check(hr, "Compile blit shader");
        return blob;
    };
    auto vs = build("vs", "vs_5_1"), ps = build("ps", "ps_5_1");
    D3D12_GRAPHICS_PIPELINE_STATE_DESC p{};
    p.pRootSignature = blitRoot.Get();
    p.VS = {vs->GetBufferPointer(), vs->GetBufferSize()};
    p.PS = {ps->GetBufferPointer(), ps->GetBufferSize()};
    p.RasterizerState.FillMode = D3D12_FILL_MODE_SOLID;
    p.RasterizerState.CullMode = D3D12_CULL_MODE_NONE;
    p.RasterizerState.DepthClipEnable = TRUE;
    p.SampleMask = UINT_MAX;
    p.SampleDesc.Count = target.samples;
    p.PrimitiveTopologyType = D3D12_PRIMITIVE_TOPOLOGY_TYPE_TRIANGLE;
    if (kind == ClearStencil || (kind >= CopyStencil && kind < CopyInt)) {
        p.DepthStencilState.StencilEnable = TRUE;
        p.DepthStencilState.StencilWriteMask = BYTE(writeMask);
        p.DepthStencilState.FrontFace =
            p.DepthStencilState.BackFace = {D3D12_STENCIL_OP_KEEP, D3D12_STENCIL_OP_KEEP,
                                            D3D12_STENCIL_OP_REPLACE, D3D12_COMPARISON_FUNC_ALWAYS};
        p.DSVFormat = format;
    } else if (target.format.isDepth()) {
        p.DepthStencilState.DepthEnable = TRUE;
        p.DepthStencilState.DepthFunc = D3D12_COMPARISON_FUNC_ALWAYS;
        p.DepthStencilState.DepthWriteMask = D3D12_DEPTH_WRITE_MASK_ALL;
        p.DSVFormat = format;
    } else {
        p.BlendState.RenderTarget[0].RenderTargetWriteMask = BYTE(writeMask);
        p.NumRenderTargets = 1;
        p.RTVFormats[0] = format;
    }
    check(device->CreateGraphicsPipelineState(&p, IID_PPV_ARGS(&pso)), "Create blit pipeline");
    return pso.Get();
}
// D3D12 ClearRenderTargetView cannot preserve disabled color channels and
// takes only floats. Draw for masked clears and exact 32-bit integer clears.
void drawClear(Surface dest, D3D12_RECT rect, const void* rgba, UINT type, UINT stencil, UINT writeMask) {
    if (!writeMask) return;
    const bool stencilOnly = dest.image.format.isDepth();
    const UINT kind = stencilOnly   ? ClearStencil
                      : type == I32 ? ClearInt
                      : type == U32 ? ClearUint
                                    : ClearFloat;
    auto pso = blitPipeline(kind, dest.image, writeMask);
    if (stencilOnly) {
        auto view = depthView(dest);
        cmd->OMSetRenderTargets(0, nullptr, FALSE, &view);
        cmd->OMSetStencilRef(stencil);
    } else {
        auto view = colorView(dest, 8);
        cmd->OMSetRenderTargets(1, &view, FALSE, nullptr);
    }
    const D3D12_VIEWPORT vp{0, 0, float(dest.w), float(dest.h), 0, 1};
    cmd->RSSetViewports(1, &vp);
    cmd->RSSetScissorRects(1, &rect);
    cmd->SetGraphicsRootSignature(blitRoot.Get());
    cmd->SetPipelineState(pso);
    if (!stencilOnly) cmd->SetGraphicsRoot32BitConstants(1, 4, rgba, 0);
    cmd->IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
    cmd->DrawInstanced(3, 1, 0, 0);
}
void drawBlit(Surface source, Surface dest, int sx0, int sy0, int sx1, int sy1, int dx0, int dy0, int dx1,
              int dy1, bool linear, float volumeZ = 0, bool stencilOnly = false,
              const D3D12_RECT* scissor = nullptr) {
    auto& src = source.image;
    auto& dst = dest.image;
    const bool integer = src.format.pixels.integer;
    require(src.format.isDepth() == dst.format.isDepth() && integer == dst.format.pixels.integer,
            "Incompatible framebuffer blit formats");
    require(!linear || (!integer && !src.format.isDepth()),
            "Depth and integer blits require nearest filtering");
    require(&src != &dst || source.sub != dest.sub, "Blit requires disjoint source and destination");
    D3D12_RECT rect{std::max(0, std::min(dx0, dx1)), std::max(0, std::min(dy0, dy1)),
                    std::min(int(dest.w), std::max(dx0, dx1)), std::min(int(dest.h), std::max(dy0, dy1))};
    if (scissor) {
        rect.left = std::max(rect.left, scissor->left);
        rect.top = std::max(rect.top, scissor->top);
        rect.right = std::min(rect.right, scissor->right);
        rect.bottom = std::min(rect.bottom, scissor->bottom);
    }
    if (rect.right <= rect.left || rect.bottom <= rect.top) return;
    const UINT base = reserveViews(1);
    D3D12_SHADER_RESOURCE_VIEW_DESC d{};
    d.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
    d.Format = src.format.view;
    if (stencilOnly) {
        require(src.format.stencil && dst.format.stencil, "Stencil blit requires stencil attachments");
        d.Format = src.format.depth == DXGI_FORMAT_D24_UNORM_S8_UINT ? DXGI_FORMAT_X24_TYPELESS_G8_UINT
                                                                     : DXGI_FORMAT_X32_TYPELESS_G8X24_UINT;
    }
    UINT kind = 0;
    if (src.samples > 1) {
        kind = 3;
        d.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2DMS;
    } else if (src.target == Tex3D) {
        kind = 2;
        d.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE3D;
        d.Texture3D.MostDetailedMip = source.level;
        d.Texture3D.MipLevels = 1;
    } else if (src.target == TexArray || src.target == TexCube) {
        kind = 1;
        d.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2DARRAY;
        d.Texture2DArray.MostDetailedMip = source.level;
        d.Texture2DArray.FirstArraySlice = source.sub / src.levels;
        d.Texture2DArray.ArraySize = d.Texture2DArray.MipLevels = 1;
        d.Texture2DArray.PlaneSlice = stencilOnly;
    } else {
        d.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2D;
        d.Texture2D.MostDetailedMip = source.level;
        d.Texture2D.MipLevels = 1;
        d.Texture2D.PlaneSlice = stencilOnly;
    }
    if (stencilOnly)
        kind += CopyStencil;
    else if (src.format.isDepth())
        kind += CopyDepth;
    else if (integer) {
        auto isSigned = [](UINT type) { return type == I8 || type == I16 || type == I32; };
        const bool sign = isSigned(src.format.pixels.type);
        require(sign == isSigned(dst.format.pixels.type), "Integer blit signedness mismatch");
        kind += sign ? CopyInt : CopyUint;
        volumeZ = float(source.z);
    }
    device->CreateShaderResourceView(src.resource.Get(), &d, active->descriptors.cpu(base));
    auto pso = blitPipeline(kind, dst, stencilOnly ? 255 : 15);
    transition(src, source.sub, sampled);
    if (dst.format.isDepth()) {
        auto view = depthView(dest);
        cmd->OMSetRenderTargets(0, nullptr, FALSE, &view);
    } else {
        auto view = colorView(dest, 8);
        cmd->OMSetRenderTargets(1, &view, FALSE, nullptr);
    }
    const D3D12_VIEWPORT vp{0, 0, float(dest.w), float(dest.h), 0, 1};
    cmd->RSSetViewports(1, &vp);
    cmd->RSSetScissorRects(1, &rect);
    cmd->SetGraphicsRootSignature(blitRoot.Get());
    cmd->SetPipelineState(pso);
    ID3D12DescriptorHeap* heaps[] = {active->descriptors.heap.Get()};
    cmd->SetDescriptorHeaps(1, heaps);
    cmd->SetGraphicsRootDescriptorTable(0, active->descriptors.gpu(base));
    const float du = (float(sx1) - sx0) / (float(dx1) - dx0) / source.w;
    const float dv = (float(sy1) - sy0) / (float(dy1) - dy0) / source.h;
    float params[] = {du,
                      dv,
                      float(sx0) / source.w - du * dx0,
                      float(sy0) / source.h - dv * dy0,
                      volumeZ,
                      float(linear),
                      float(source.w),
                      float(source.h)};
    cmd->SetGraphicsRoot32BitConstants(1, 8, params, 0);
    cmd->IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
    // PS-specified stencil references are optional even on modern GPUs.
    // For scaled and MSAA stencil resolves, initialize the clipped region
    // and transfer one bit per pass with a matching hardware write mask.
    if (stencilOnly) cmd->OMSetStencilRef(0);
    cmd->DrawInstanced(3, 1, 0, 0);
    if (stencilOnly) {
        cmd->OMSetStencilRef(255);
        for (UINT bit = 1; bit < 256; bit <<= 1) {
            params[5] = float(bit);
            cmd->SetGraphicsRoot32BitConstants(1, 1, params + 5, 5);
            cmd->SetPipelineState(blitPipeline(kind, dst, bit));
            cmd->DrawInstanced(3, 1, 0, 0);
        }
    }
}
void generateMipmaps(int id) {
    auto& im = images.at(id);
    const auto& f = filters[id];
    require(!im.format.blockBytes && !im.format.isDepth() && !im.format.pixels.integer && im.samples == 1,
            "Invalid mipmap format");
    for (UINT level = f.baseLevel + 1; level < im.levels && level <= f.lastLevel; level++) {
        const UINT d = im.d(level);
        for (UINT z = 0; z < d; z++) {
            const auto source = surfaceOf({id, level - 1, z}), dest = surfaceOf({id, level, z});
            const float volumeZ = im.target == Tex3D ? (float(z) + .5f) / d : 0;
            drawBlit(source, dest, 0, 0, source.w, source.h, 0, 0, dest.w, dest.h, true, volumeZ);
        }
    }
}
void copyRegion(Surface src, Surface dst, int x, int y, int sx, int sy, UINT w, UINT h,
                UINT mask = ColorBit) {
    if (!w || !h) return;
    require(x >= 0 && y >= 0 && sx >= 0 && sy >= 0 && UINT64(x) + w <= dst.w && UINT64(y) + h <= dst.h &&
                UINT64(sx) + w <= src.w && UINT64(sy) + h <= src.h,
            "Copy outside image");
    require(src.image.format.view == dst.image.format.view && src.image.samples == dst.image.samples,
            "Texture copy requires compatible source and destination");
    require(&src.image != &dst.image || src.sub != dst.sub, "Overlapping texture subresources");
    open();
    transition(src.image, src.sub, D3D12_RESOURCE_STATE_COPY_SOURCE);
    transition(dst.image, dst.sub, destination);
    D3D12_BOX box{UINT(sx), UINT(sy), src.z, UINT(sx) + w, UINT(sy) + h, src.z + 1};
    const bool whole = src.image.format.isDepth() || src.image.samples > 1;
    if (whole)
        require(w == src.w && h == src.h && w == dst.w && h == dst.h,
                "Depth or MSAA copy requires full extent");
    const UINT planes = src.image.format.stencil ? 2 : 1;
    for (UINT i = 0; i < planes; i++) {
        if (src.image.format.isDepth() && !(mask & (i ? StencilBit : DepthBit))) continue;
        auto source = subresource(src.image, src.sub + i * src.image.levels * src.image.layers());
        auto dest = subresource(dst.image, dst.sub + i * dst.image.levels * dst.image.layers());
        cmd->CopyTextureRegion(&dest, x, y, dst.z, &source, whole ? nullptr : &box);
    }
}
void blit(int sx0, int sy0, int sx1, int sy1, int dx0, int dy0, int dx1, int dy1, UINT mask, UINT filter,
          const D3D12_RECT* scissor = nullptr) {
    if (sx0 == sx1 || sy0 == sy1 || dx0 == dx1 || dy0 == dy1) return;
    open();
    const auto& to = framebuffers.at(drawing);
    auto transfer = [&](Surface src, Surface dst) {
        const bool clipped =
            scissor && (scissor->left > std::min(dx0, dx1) || scissor->top > std::min(dy0, dy1) ||
                        scissor->right < std::max(dx0, dx1) || scissor->bottom < std::max(dy0, dy1));
        const bool direct = !clipped && src.image.format.view == dst.image.format.view;
        const bool full = sx0 == 0 && sy0 == 0 && dx0 == 0 && dy0 == 0 && sx1 == int(src.w) &&
                          sy1 == int(src.h) && dx1 == int(dst.w) && dy1 == int(dst.h) && src.w == dst.w &&
                          src.h == dst.h;
        if (direct && full && src.image.samples > 1 && dst.image.samples == 1 &&
            !src.image.format.isDepth() && !src.image.format.pixels.integer) {
            transition(src.image, src.sub, D3D12_RESOURCE_STATE_RESOLVE_SOURCE);
            transition(dst.image, dst.sub, D3D12_RESOURCE_STATE_RESOLVE_DEST);
            cmd->ResolveSubresource(dst.image.resource.Get(), dst.sub, src.image.resource.Get(), src.sub,
                                    src.image.format.view);
        } else if (direct && src.image.samples == dst.image.samples &&
                   (full ||
                    (!src.image.format.isDepth() && src.image.samples == 1 && sx0 >= 0 && sy0 >= 0 &&
                     dx0 >= 0 && dy0 >= 0 && sx1 <= int(src.w) && sy1 <= int(src.h) && dx1 <= int(dst.w) &&
                     dy1 <= int(dst.h) && sx1 > sx0 && sy1 > sy0 &&
                     int64_t(sx1) - sx0 == int64_t(dx1) - dx0 && int64_t(sy1) - sy0 == int64_t(dy1) - dy0))) {
            copyRegion(src, dst, dx0, dy0, sx0, sy0, UINT(sx1 - sx0), UINT(sy1 - sy0), mask);
        } else {
            const float z = src.image.target == Tex3D ? (float(src.z) + .5f) / src.image.d(src.level) : 0.f;
            if (!src.image.format.isDepth() || (mask & DepthBit))
                drawBlit(src, dst, sx0, sy0, sx1, sy1, dx0, dy0, dx1, dy1, filter == 0x2601, z, false,
                         scissor);
            if ((mask & StencilBit) && src.image.format.stencil && dst.image.format.stencil)
                drawBlit(src, dst, sx0, sy0, sx1, sy1, dx0, dy0, dx1, dy1, false, z, true, scissor);
        }
    };
    if (mask & ColorBit)
        for (UINT i = 0; i < 8; i++) {
            if ((to.mask & (1u << i)) && to.colors[i].id) transfer(readColor(), surfaceOf(to.colors[i]));
        }
    if (mask & (DepthBit | StencilBit)) {
        const auto& from = framebuffers.at(reading);
        if (from.depth.id && to.depth.id) transfer(surfaceOf(from.depth), surfaceOf(to.depth));
    }
}
void copyTexture(int id, UINT level, int x, int y, UINT z, int sx, int sy, UINT w, UINT h) {
    auto src = readColor(), dst = surfaceOf({id, level, z});
    if (src.image.format.view == dst.image.format.view)
        copyRegion(src, dst, x, y, sx, sy, w, h);
    else
        drawBlit(src, dst, sx, sy, sx + int(w), sy + int(h), x, y, x + int(w), y + int(h), false);
}
