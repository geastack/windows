// Separate READ and DRAW bindings. GL y=0 corresponds to D3D row zero
// throughout, including readPixels. Presentation flips the final image.
void bindFramebuffer(UINT target, int id) {
    require(id >= 0 && (target == FBO || target == DrawFBO || target == ReadFBO),
            "Invalid framebuffer binding");
    framebuffers.try_emplace(id);
    if (target != ReadFBO) drawing = id;
    if (target != DrawFBO) reading = id;
}
void deleteFramebuffer(int id) {
    if (id <= 0) return;
    if (drawing == id) drawing = 0;
    if (reading == id) reading = 0;
    framebuffers.erase(id);
}
void attach(UINT target, UINT attachment, int id, UINT level, UINT layer) {
    auto f = target == ReadFBO ? reading : drawing;
    require(f > 0 && id >= 0, "Invalid framebuffer attachment");
    auto& fb = framebuffers.at(f);
    if (attachment == Depth || attachment == Stencil || attachment == DepthStencil)
        fb.depth = {id, level, layer};
    else {
        require(attachment >= Color0 && attachment < Color0 + 8, "Invalid color attachment");
        fb.colors[attachment - Color0] = {id, level, layer};
    }
}
void drawBuffers(UINT count, const UINT* list) {
    require(count <= 8 && (!count || list), "Invalid draw buffers");
    UINT mask = 0;
    for (UINT i = 0; i < count; i++) {
        require(!list[i] || list[i] == (drawing ? Color0 + i : 0x405), "Invalid draw buffer");
        if (list[i]) mask |= 1u << i;
    }
    framebuffers.at(drawing).mask = mask;
}
void readBuffer(UINT source) {
    require(!source || (reading ? (source >= Color0 && source < Color0 + 8) : source == 0x405),
            "Invalid read buffer");
    framebuffers.at(reading).read = !source ? UINT_MAX : (reading ? source - Color0 : 0);
}
UINT checkFramebuffer(UINT target) {
    const auto& fb = framebuffers.at(target == ReadFBO ? reading : drawing);
    UINT samples = 0;
    for (UINT i = 0; i <= 8; i++) {
        const auto& a = i == 8 ? fb.depth : fb.colors[i];
        if (!a.id) continue;
        if (!images.count(a.id)) return 0x8cd6;
        const auto& im = images.at(a.id);
        if (!im.renderable || !im.contains(a.level, a.layer) || im.format.isDepth() != (i == 8))
            return 0x8cd6;
        if (samples && samples != im.samples) return 0x8d56;
        samples = im.samples;
    }
    return samples ? 0x8cd5 : 0x8cd7;
}
struct Surface {
    Image& image;
    UINT sub, level, z, w, h;
};
// RTV and DSV descriptors are consumed at record time. Cache each slot
// independently, and invalidate by resource serial on storage replacement.
struct ViewKey {
    UINT64 serial = 0;
    UINT sub = 0, z = 0;
    bool reuse(Surface s) {
        if (serial == s.image.serial && sub == s.sub && z == s.z) return true;
        serial = s.image.serial;
        sub = s.sub;
        z = s.z;
        return false;
    }
};
ViewKey colorKeys[9]{}, depthKey{};
Surface surfaceOf(Attachment a) {
    require(a.id && images.count(a.id), "Missing framebuffer attachment");
    auto& im = images.at(a.id);
    require(im.contains(a.level, a.layer), "Invalid framebuffer layer or mip level");
    return {
        im,           im.index(a.level, a.layer), a.level, im.target == Tex3D ? a.layer : 0, im.w(a.level),
        im.h(a.level)};
}
Surface readColor() {
    auto& fb = framebuffers.at(reading);
    require(fb.read < 8, "No read attachment");
    return surfaceOf(fb.colors[fb.read]);
}
D3D12_CPU_DESCRIPTOR_HANDLE colorView(Surface s, UINT index) {
    auto& im = s.image;
    require(im.renderable && !im.format.isDepth(), "Color target format unsupported");
    transition(im, s.sub, renderable);
    if (im.resource.Get() == screen.Get()) return rtv.cpu(frameCount);
    auto handle = colorViews.cpu(index);
    if (colorKeys[index].reuse(s)) return handle;
    D3D12_RENDER_TARGET_VIEW_DESC desc{};
    desc.Format = im.format.view;
    if (im.samples > 1)
        desc.ViewDimension = D3D12_RTV_DIMENSION_TEXTURE2DMS;
    else if (im.target == Tex3D) {
        desc.ViewDimension = D3D12_RTV_DIMENSION_TEXTURE3D;
        desc.Texture3D = {s.level, s.z, 1};
    } else if (im.target == TexCube || im.target == TexArray) {
        desc.ViewDimension = D3D12_RTV_DIMENSION_TEXTURE2DARRAY;
        desc.Texture2DArray = {s.level, s.sub / im.levels, 1, 0};
    } else {
        desc.ViewDimension = D3D12_RTV_DIMENSION_TEXTURE2D;
        desc.Texture2D = {s.level, 0};
    }
    device->CreateRenderTargetView(im.resource.Get(), &desc, handle);
    return handle;
}
D3D12_CPU_DESCRIPTOR_HANDLE depthView(Surface s) {
    auto& im = s.image;
    require(im.format.isDepth(), "Depth attachment requires a depth format");
    transition(im, s.sub, D3D12_RESOURCE_STATE_DEPTH_WRITE);
    auto handle = depthViews.cpu(0);
    if (depthKey.reuse(s)) return handle;
    D3D12_DEPTH_STENCIL_VIEW_DESC desc{};
    desc.Format = im.format.depth;
    if (im.samples > 1)
        desc.ViewDimension = D3D12_DSV_DIMENSION_TEXTURE2DMS;
    else if (im.target == TexCube || im.target == TexArray) {
        desc.ViewDimension = D3D12_DSV_DIMENSION_TEXTURE2DARRAY;
        desc.Texture2DArray = {s.level, s.sub / im.levels, 1};
    } else {
        desc.ViewDimension = D3D12_DSV_DIMENSION_TEXTURE2D;
        desc.Texture2D = {s.level};
    }
    device->CreateDepthStencilView(im.resource.Get(), &desc, handle);
    return handle;
}
TargetInfo targets() {
    open();
    const auto& fb = framebuffers.at(drawing);
    D3D12_CPU_DESCRIPTOR_HANDLE outputsRT[8]{}, dsv{};
    TargetInfo info{};
    auto dims = [&](Surface s) {
        if (!info.width) {
            info.width = s.w;
            info.height = s.h;
            info.samples = s.image.samples;
        } else {
            info.width = std::min(info.width, s.w);
            info.height = std::min(info.height, s.h);
            require(info.samples == s.image.samples, "Mismatched framebuffer sample counts");
        }
    };
    if (fb.depth.id) {
        auto s = surfaceOf(fb.depth);
        dims(s);
        dsv = depthView(s);
        info.depth = s.image.format.depth;
    }
    for (UINT i = 0; i < 8; i++) {
        if (!(fb.mask & (1u << i)) || !fb.colors[i].id) continue;
        auto s = surfaceOf(fb.colors[i]);
        dims(s);
        outputsRT[i] = colorView(s, i);
        info.colors[i] = s.image.format.view;
        info.count = i + 1;
    }
    require(info.width != 0, "Framebuffer has no enabled attachments");
    // Discard outputs at masked MRT locations without renumbering SV_Target.
    for (UINT i = 0; i < info.count; i++)
        if (!outputsRT[i].ptr) {
            D3D12_RENDER_TARGET_VIEW_DESC empty{};
            empty.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
            empty.ViewDimension =
                info.samples > 1 ? D3D12_RTV_DIMENSION_TEXTURE2DMS : D3D12_RTV_DIMENSION_TEXTURE2D;
            outputsRT[i] = colorViews.cpu(i);
            colorKeys[i] = {};
            device->CreateRenderTargetView(nullptr, &empty, outputsRT[i]);
            info.colors[i] = empty.Format;
        }
    cmd->OMSetRenderTargets(info.count, outputsRT, FALSE, dsv.ptr ? &dsv : nullptr);
    return info;
}
void clearFramebuffer(UINT mask, const void* color, float depth, UINT stencil, int index, int x, int y, int w,
                      int h, UINT type = F32, UINT channels = 15, UINT stencilMask = 255) {
    require(color && (type == F32 || type == I32 || type == U32), "Invalid clear color");
    stencilMask &= 255;
    channels &= 15;
    open();
    const auto& fb = framebuffers.at(drawing);
    const UINT rectCount = w >= 0 && h >= 0;
    D3D12_RECT rect{};
    auto clipped = [&](Surface s) {
        if (!rectCount) {
            rect = {0, 0, LONG(s.w), LONG(s.h)};
            return false;
        }
        rect = {std::max(0, x), std::max(0, y), LONG(std::min<int64_t>(s.w, int64_t(x) + w)),
                LONG(std::min<int64_t>(s.h, int64_t(y) + h))};
        return rect.left >= rect.right || rect.top >= rect.bottom;
    };
    if (mask & ColorBit)
        for (UINT i = 0; i < 8; i++) {
            if ((index >= 0 && index != int(i)) || !(fb.mask & (1u << i)) || !fb.colors[i].id) continue;
            auto s = surfaceOf(fb.colors[i]);
            if (clipped(s)) continue;
            if (channels == 15 && type == F32)
                cmd->ClearRenderTargetView(colorView(s, i), static_cast<const float*>(color), rectCount,
                                           rectCount ? &rect : nullptr);
            else
                drawClear(s, rect, color, type, 0, channels);
        }
    if (fb.depth.id && (mask & (DepthBit | StencilBit))) {
        auto s = surfaceOf(fb.depth);
        if (clipped(s)) return;
        if ((mask & StencilBit) && s.image.format.stencil && stencilMask != 255) {
            drawClear(s, rect, nullptr, type, stencil, stencilMask);
            mask &= ~StencilBit;
        }
        auto flags = D3D12_CLEAR_FLAGS(
            ((mask & DepthBit) ? D3D12_CLEAR_FLAG_DEPTH : 0) |
            (((mask & StencilBit) && s.image.format.stencil) ? D3D12_CLEAR_FLAG_STENCIL : 0));
        if (flags)
            cmd->ClearDepthStencilView(depthView(s), flags, depth, BYTE(stencil), rectCount,
                                       rectCount ? &rect : nullptr);
    }
}
