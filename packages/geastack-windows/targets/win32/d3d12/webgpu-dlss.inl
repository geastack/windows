// gea-dlss: WebGPU textures lent to the DLSS path. Each texture of a frame
// becomes an alias entry in `images` (ids dlssAliasBase - role) that shares
// its resource and state for the length of one call, so dlss.inl runs
// unchanged for both front ends. Included inside Renderer after webgpu.inl.
static DXGI_FORMAT wgDlssView(const WgImage& t) {
    switch (t.format) {
        case DXGI_FORMAT_D32_FLOAT: return DXGI_FORMAT_R32_FLOAT;
        case DXGI_FORMAT_D32_FLOAT_S8X24_UINT: return DXGI_FORMAT_R32_FLOAT_X8X24_TYPELESS;
        case DXGI_FORMAT_D24_UNORM_S8_UINT: return DXGI_FORMAT_R24_UNORM_X8_TYPELESS;
        case DXGI_FORMAT_D16_UNORM: return DXGI_FORMAT_R16_UNORM;
        default: return t.format;
    }
}
void wgDlssLend(const int* in, int* out) {
    for (int role = 0; role < 9; ++role) {
        out[role] = 0;
        if (!in[role]) continue;
        auto& t = wgFind(wgTextures, in[role], "texture");
        require(t.dimension == 2 && t.layers() == 1 && t.samples == 1,
                "DLSS textures must be single-sampled 2D textures with one layer");
        const bool depth = wgDlssView(t) != t.format;
        require(!depth || (t.usage & 0x04), "A DLSS depth texture needs TEXTURE_BINDING usage");
        const int id = dlssAliasBase - role;
        auto& im = images[id];
        filters.try_emplace(id);
        if (!im.slot) {
            if (availableViews.empty()) {
                require(viewHead < maxViews, "Too many texture views");
                im.slot = viewHead++;
            } else {
                im.slot = availableViews.back();
                availableViews.pop_back();
            }
        }
        // The DLSS path tracks one state per mip, both planes together.
        for (UINT s = 0; s < UINT(t.states.size()); ++s) {
            if (t.states[s] == sampled) continue;
            D3D12_RESOURCE_BARRIER b{};
            b.Transition = {t.res.Get(), s, t.states[s], sampled};
            cmd->ResourceBarrier(1, &b);
            t.states[s] = sampled;
        }
        im.resource = t.res;
        im.target = Tex2D;
        im.width = t.width;
        im.height = t.height;
        im.depth = 1;
        im.levels = t.levels;
        im.samples = 1;
        im.format = ImageFormat{wgDlssView(t), {}, t.res->GetDesc().Format, depth ? t.format : DXGI_FORMAT_UNKNOWN,
                                t.planes == 2};
        im.states.assign(t.levels, sampled);
        im.readyToSample = false;
        D3D12_SHADER_RESOURCE_VIEW_DESC d{};
        d.Format = im.format.view;
        d.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2D;
        d.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
        d.Texture2D.MipLevels = t.levels;
        device->CreateShaderResourceView(t.res.Get(), &d, textureViews.cpu(im.slot));
        out[role] = id;
    }
}
void wgDlssReturn(const int* in) {
    for (int role = 0; role < 9; ++role) {
        if (!in[role]) continue;
        auto& im = images.at(dlssAliasBase - role);
        auto it = wgTextures.find(in[role]);
        if (it != wgTextures.end() && im.resource) {
            auto& t = it->second;
            for (UINT p = 0; p < t.planes; ++p)
                for (UINT m = 0; m < t.levels; ++m) t.states[t.sub(m, 0, p)] = im.states[m];
        }
        im.resource = nullptr;
    }
}
void wgDlss(const int* ids, const float* data, bool evaluate) {
    require(ids && data, "Missing DLSS frame");
    open();
    int lent[9];
    wgDlssLend(ids, lent);
    try {
        if (evaluate) dlssEvaluate(lent, data);
        else dlssConstants(lent, data);
    } catch (...) {
        wgDlssReturn(ids);
        throw;
    }
    wgDlssReturn(ids);
}
