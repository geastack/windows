// Included inside Renderer. CPU descriptor slots are reusable immediately,
// because the scene pass copies descriptors into a fence-owned visible heap.
// Resource destruction goes through retire() for the same lifetime guarantee.
#include "texture-formats.inl"

static constexpr UINT maxViews = 32768;
static constexpr D3D12_RESOURCE_STATES sampled =
    D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE | D3D12_RESOURCE_STATE_NON_PIXEL_SHADER_RESOURCE;
struct Image {
    Resource resource;
    ImageFormat format{};
    UINT target = Tex2D, width = 1, height = 1, depth = 1, levels = 1, samples = 1, slot = 0;
    UINT components = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
    UINT64 serial = 0;
    bool renderable = false, readyToSample = false;
    std::vector<D3D12_RESOURCE_STATES> states;
    UINT w(UINT level) const { return std::max(1u, width >> level); }
    UINT h(UINT level) const { return std::max(1u, height >> level); }
    UINT d(UINT level) const { return target == Tex3D ? std::max(1u, depth >> level) : depth; }
    UINT layers() const { return target == Tex3D ? 1 : depth; }
    UINT index(UINT level, UINT z) const { return level + (target == Tex3D ? 0 : z * levels); }
    bool contains(UINT level, UINT z) const { return level < levels && z < d(level); }
};
struct Filter {
    UINT mag = 0x2601, min = 0x2702;
    D3D12_TEXTURE_ADDRESS_MODE s = D3D12_TEXTURE_ADDRESS_MODE_WRAP, t = s, r = s;
    UINT anisotropy = 1, comparison = 0, function = 0x0203;
    float minLod = 0, maxLod = D3D12_FLOAT32_MAX;
    UINT baseLevel = 0, lastLevel = 1000;
    UINT sampler = UINT_MAX;
};
struct Attachment {
    int id = 0;
    UINT level = 0, layer = 0;
};
struct Framebuffer {
    Attachment colors[8]{}, depth{};
    UINT mask = 1, read = 0;
};
std::unordered_map<int, Image> images;
std::unordered_map<int, Filter> filters;
std::unordered_map<int, Framebuffer> framebuffers;
std::unordered_map<std::string, UINT> samplerSlots;
std::vector<UINT> availableViews;
Heap textureViews, textureSamplers, colorViews, depthViews;
UINT64 viewRevision = 0;
int drawing = 0, reading = 0;
UINT viewHead = 1;

void textureInit() {
    textureViews.create(device.Get(), D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV, maxViews);
    textureSamplers.create(device.Get(), D3D12_DESCRIPTOR_HEAP_TYPE_SAMPLER, samplerCount);
    colorViews.create(device.Get(), D3D12_DESCRIPTOR_HEAP_TYPE_RTV, 9);
    depthViews.create(device.Get(), D3D12_DESCRIPTOR_HEAP_TYPE_DSV, 2);
    D3D12_SHADER_RESOURCE_VIEW_DESC empty{};
    empty.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
    empty.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2D;
    empty.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
    empty.Texture2D.MipLevels = 1;
    device->CreateShaderResourceView(nullptr, &empty, textureViews.cpu(0));
    // Internal negative IDs cannot alias a host-generated texture name.
    auto& output = images[-1];
    output.resource = screen;
    output.width = width;
    output.height = height;
    output.format = imageFormat(0x8058);
    output.states = {renderable};
    output.renderable = true;
    textureStorage(-2, Renderbuffer, 1, 0x88f0, width, height, 1, 1);
    framebuffers[0].colors[0] = {-1};
    framebuffers[0].depth = {-2};
}
void textureBegin() {}
void textureEnd() {
    transition(images.at(-1), 0, renderable);
}
void transition(Image& image, UINT index, D3D12_RESOURCE_STATES state) {
    const auto old = image.states.at(index);
    if (old == state) return;
    const UINT planes = image.format.stencil ? 2 : 1;
    D3D12_RESOURCE_BARRIER barriers[2]{};
    for (UINT plane = 0; plane < planes; plane++) {
        auto& b = barriers[plane].Transition;
        b.pResource = image.resource.Get();
        b.Subresource = index + plane * image.levels * image.layers();
        b.StateBefore = old;
        b.StateAfter = state;
    }
    cmd->ResourceBarrier(planes, barriers);
    image.states[index] = state;
    if (state != sampled) image.readyToSample = false;
}
static D3D12_TEXTURE_ADDRESS_MODE addressMode(UINT mode) {
    if (mode == 0x2901) return D3D12_TEXTURE_ADDRESS_MODE_WRAP;
    if (mode == 0x8370) return D3D12_TEXTURE_ADDRESS_MODE_MIRROR;
    if (mode == 0x812f) return D3D12_TEXTURE_ADDRESS_MODE_CLAMP;
    throw Error("Unknown texture wrap mode");
}
void texParameter(int id, UINT pname, float value) {
    require(id > 0 && std::isfinite(value), "Invalid texture parameter");
    auto& f = filters[id];
    const UINT u = UINT(std::clamp(value, 0.f, 65535.f));
    switch (pname) {
        case 0x2800: f.mag = u; break;
        case 0x2801: f.min = u; break;
        case 0x2802: f.s = addressMode(u); break;
        case 0x2803: f.t = addressMode(u); break;
        case 0x8072: f.r = addressMode(u); break;
        case 0x84fe: f.anisotropy = std::clamp(u, 1u, 16u); break;
        case 0x884c: f.comparison = u; break;
        case 0x884d:
            require(u >= 0x200 && u <= 0x207, "Invalid comparison mode");
            f.function = u;
            break;
        case 0x813a: f.minLod = value; break;
        case 0x813b: f.maxLod = value; break;
        case 0x813c: f.baseLevel = u; break;
        case 0x813d: f.lastLevel = u; break;
        default: throw Error("Unsupported texture parameter " + std::to_string(pname));
    }
    if ((pname == 0x813c || pname == 0x813d) && images.count(id)) makeView(images.at(id), f);
    f.sampler = UINT_MAX;
}
UINT64 samplerStamp(int id) {
    auto& f = filters[id];
    if (f.sampler != UINT_MAX) return f.sampler;
    D3D12_SAMPLER_DESC desc{};
    desc.AddressU = f.s;
    desc.AddressV = f.t;
    desc.AddressW = f.r;
    desc.ComparisonFunc = D3D12_COMPARISON_FUNC(f.function - 0x200 + 1);
    desc.MaxAnisotropy = f.anisotropy;
    desc.MinLOD = f.minLod;
    desc.MaxLOD = std::max(f.minLod, f.min < 0x2700 ? 0.f : f.maxLod);
    const UINT bits =
        (f.min == 0x2702 || f.min == 0x2703 ? 1 : 0) | (f.mag == 0x2601 ? 4 : 0) | ((f.min & 1) ? 16 : 0);
    desc.Filter = D3D12_FILTER((f.anisotropy > 1 ? 0x55 : bits) | (f.comparison ? 0x80 : 0));
    const std::string key(reinterpret_cast<const char*>(&desc), sizeof(desc));
    auto it = samplerSlots.find(key);
    if (it != samplerSlots.end()) return f.sampler = it->second;
    const auto next = UINT(samplerSlots.size());
    require(next < samplerCount, "Too many distinct texture samplers");
    samplerSlots.emplace(key, next);
    device->CreateSampler(&desc, textureSamplers.cpu(next));
    return f.sampler = next;
}
D3D12_CPU_DESCRIPTOR_HANDLE samplerFor(int id) {
    return textureSamplers.cpu(UINT(samplerStamp(id)));
}
void makeView(Image& im, const Filter& f) {
    im.serial = ++viewRevision;
    im.readyToSample = false;
    if (im.target == Renderbuffer) return;
    D3D12_SHADER_RESOURCE_VIEW_DESC d{};
    d.Shader4ComponentMapping = im.components;
    d.Format = im.format.view;
    UINT first = std::min(f.baseLevel, im.levels - 1);
    UINT count = std::max(first, std::min(f.lastLevel, im.levels - 1)) - first + 1;
    // SM5.1 provides integer Load on Texture2DArray, but not TextureCube.
    // The shader translator selects the face for integer cube samplers.
    const UINT viewTarget = im.target == TexCube && im.format.pixels.integer ? TexArray : im.target;
    switch (viewTarget) {
        case TexCube:
            d.ViewDimension = D3D12_SRV_DIMENSION_TEXTURECUBE;
            d.TextureCube.MostDetailedMip = first;
            d.TextureCube.MipLevels = count;
            break;
        case TexArray:
            d.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2DARRAY;
            d.Texture2DArray.MostDetailedMip = first;
            d.Texture2DArray.MipLevels = count;
            d.Texture2DArray.ArraySize = im.depth;
            break;
        case Tex3D:
            d.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE3D;
            d.Texture3D.MostDetailedMip = first;
            d.Texture3D.MipLevels = count;
            break;
        default:
            d.ViewDimension = D3D12_SRV_DIMENSION_TEXTURE2D;
            d.Texture2D.MostDetailedMip = first;
            d.Texture2D.MipLevels = count;
    }
    device->CreateShaderResourceView(im.resource.Get(), &d, textureViews.cpu(im.slot));
}
D3D12_CPU_DESCRIPTOR_HANDLE srvFor(int id) {
    if (!id) return textureViews.cpu(0);
    auto it = images.find(id);
    if (it == images.end()) return textureViews.cpu(0);
    auto& im = it->second;
    if (!im.readyToSample) {
        const auto& f = filters.at(id);
        const auto base = std::min(f.baseLevel, im.levels - 1);
        const auto last = std::max(base, std::min(f.lastLevel, im.levels - 1));
        if (!base && last == im.levels - 1 &&
            std::all_of(im.states.begin(), im.states.end(), [&](auto s) { return im.states.front() == s; })) {
            // A whole upload normally transitions together. One barrier
            // covers every mip, layer and depth/stencil plane.
            if (im.states.front() != sampled) {
                barrier(im.resource.Get(), im.states.front(), sampled);
                std::fill(im.states.begin(), im.states.end(), sampled);
            }
        } else
            for (UINT layer = 0; layer < im.layers(); layer++)
                for (UINT level = base; level <= last; level++)
                    transition(im, im.index(level, layer), sampled);
        im.readyToSample = true;
    }
    return textureViews.cpu(im.slot);
}
void deleteTexture(int id) {
    require(id > 0, "Invalid texture deletion");
    filters.erase(id);
    auto it = images.find(id);
    if (it == images.end()) return;
    ++viewRevision;
    if (it->second.slot) availableViews.push_back(it->second.slot);
    retire(it->second.resource);
    images.erase(it);
    for (auto& entry : framebuffers) {
        auto& fb = entry.second;
        for (auto& color : fb.colors)
            if (color.id == id) color = {};
        if (fb.depth.id == id) fb.depth = {};
    }
}
UINT maxSamples(UINT format) {
    auto fmt = imageFormat(format);
    for (UINT n = 8; n > 1; n /= 2) {
        D3D12_FEATURE_DATA_MULTISAMPLE_QUALITY_LEVELS q{};
        q.Format = fmt.isDepth() ? fmt.depth : fmt.view;
        q.SampleCount = n;
        if (SUCCEEDED(device->CheckFeatureSupport(D3D12_FEATURE_MULTISAMPLE_QUALITY_LEVELS, &q, sizeof(q))) &&
            q.NumQualityLevels)
            return n;
    }
    return 1;
}
void textureStorage(int id, UINT target, UINT levels, UINT internal, UINT w, UINT h, UINT d, UINT samples) {
    require(id != 0 && w && h && d && w <= 16384 && h <= 16384 && d <= 2048 && levels > 0 && levels <= 15,
            "Invalid Direct3D texture dimensions");
    require((target == Tex2D && d == 1) || (target == TexCube && w == h && d == 6) || target == Tex3D ||
                target == TexArray || (target == Renderbuffer && d == 1 && levels == 1),
            "Invalid texture target");
    require(samples <= 1 || target == Renderbuffer, "Only renderbuffers can have multisample storage");
    // Keep existing attachments valid if new storage cannot be allocated.
    Image im;
    im.format = imageFormat(internal);
    constexpr UINT zero = D3D12_SHADER_COMPONENT_MAPPING_FORCE_VALUE_0,
                   one = D3D12_SHADER_COMPONENT_MAPPING_FORCE_VALUE_1;
    switch (internal) {
        case 0x1906:
            im.components = D3D12_ENCODE_SHADER_4_COMPONENT_MAPPING(zero, zero, zero, 0);
            break; // ALPHA
        case 0x1909:
            im.components = D3D12_ENCODE_SHADER_4_COMPONENT_MAPPING(0, 0, 0, one);
            break; // LUMINANCE
        case 0x190a:
            im.components = D3D12_ENCODE_SHADER_4_COMPONENT_MAPPING(0, 0, 0, 1);
            break; // LUMINANCE_ALPHA
        case 0x1907:
        case 0x8051:
        case 0x8d62:
        case 0x8c41:
        case 0x8f96:
        case 0x8054:
        case 0x8f9a:
        case 0x881b:
        case 0x8815:
        case 0x8d8f:
        case 0x8d7d:
        case 0x8d89:
        case 0x8d77:
        case 0x8d83:
        case 0x8d71: im.format.opaque = true; break;
    }
    if (im.format.opaque) im.components = D3D12_ENCODE_SHADER_4_COMPONENT_MAPPING(0, 1, 2, one);
    // RGB9_E5 cannot be a DXGI render target. Use RGBA16F for mip chains
    // so hardware linear filtering can write the next level on the GPU.
    if (levels > 1 && im.format.view == DXGI_FORMAT_R9G9B9E5_SHAREDEXP) im.format = imageFormat(0x881a);
    im.target = target;
    im.width = w;
    im.height = h;
    im.depth = d;
    im.levels = levels;
    im.samples = std::max(1u, samples);
    D3D12_FEATURE_DATA_FORMAT_SUPPORT support{im.format.view};
    check(device->CheckFeatureSupport(D3D12_FEATURE_FORMAT_SUPPORT, &support, sizeof(support)),
          "Texture format support");
    im.renderable = im.format.isDepth() || (support.Support1 & D3D12_FORMAT_SUPPORT1_RENDER_TARGET) != 0;
    auto desc = textureDesc(w, h, im.format.isDepth() ? im.format.resource : im.format.view,
                            im.format.isDepth() ? D3D12_RESOURCE_FLAG_ALLOW_DEPTH_STENCIL
                            : im.renderable     ? D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET
                                                : D3D12_RESOURCE_FLAG_NONE);
    desc.DepthOrArraySize = UINT16(d);
    desc.MipLevels = UINT16(levels);
    desc.SampleDesc.Count = im.samples;
    if (target == Tex3D) desc.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE3D;
    im.states.assign(levels * im.layers(), destination);
    im.resource = allocate(device.Get(), D3D12_HEAP_TYPE_DEFAULT, desc, destination);
    auto& previous = images[id];
    im.slot = previous.slot;
    if (target != Renderbuffer) {
        if (!im.slot) {
            if (availableViews.empty()) {
                require(viewHead < maxViews, "Too many texture views");
                im.slot = viewHead++;
            } else {
                im.slot = availableViews.back();
                availableViews.pop_back();
            }
        }
    }
    if (target == Renderbuffer)
        im.serial = ++viewRevision;
    else
        makeView(im, filters[id]);
    retire(previous.resource);
    previous = std::move(im);
}
static D3D12_TEXTURE_COPY_LOCATION subresource(Image& im, UINT sub) {
    D3D12_TEXTURE_COPY_LOCATION loc{};
    loc.pResource = im.resource.Get();
    loc.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
    loc.SubresourceIndex = sub;
    return loc;
}
static D3D12_TEXTURE_COPY_LOCATION linearLocation(ID3D12Resource* resource, UINT64 offset, DXGI_FORMAT format,
                                                  UINT w, UINT h, UINT d, UINT pitch) {
    D3D12_TEXTURE_COPY_LOCATION loc{};
    loc.pResource = resource;
    loc.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
    loc.PlacedFootprint = {offset, {format, w, h, d, pitch}};
    return loc;
}
// WebGL interleaves depth and stencil. D3D copies separate typeless planes,
// each with its own aligned row pitch and subresource index.
void packedDepthPixels(Image& im, UINT sub, UINT w, UINT h, const BYTE* src, UINT srcPitch) {
    const bool floating = im.format.pixels.type == Packed328;
    const UINT pixelBytes = floating ? 8 : 4;
    const UINT depthPitch = (w * 4 + 255) & ~255u, stencilPitch = (w + 255) & ~255u;
    const UINT64 split = (UINT64(depthPitch) * h + 511) & ~UINT64(511);
    auto storage = stage(split + UINT64(stencilPitch) * h);
    for (UINT y = 0; y < h; y++, src += srcPitch) {
        auto* depth = storage.data + UINT64(y) * depthPitch;
        auto* stencil = storage.data + split + UINT64(y) * stencilPitch;
        for (UINT x = 0; x < w; x++) {
            const auto* p = src + x * pixelBytes;
            const auto word = readComponent<UINT>(p);
            storeComponent(depth + 4 * x, floating ? word : word >> 8);
            stencil[x] = floating ? p[4] : BYTE(word);
        }
    }
    transition(im, sub, destination);
    auto depth =
        linearLocation(storage.resource, storage.offset, DXGI_FORMAT_R32_TYPELESS, w, h, 1, depthPitch);
    auto stencil = linearLocation(storage.resource, storage.offset + split, DXGI_FORMAT_R8_TYPELESS, w, h, 1,
                                  stencilPitch);
    auto dest = subresource(im, sub);
    cmd->CopyTextureRegion(&dest, 0, 0, 0, &depth, nullptr);
    dest.SubresourceIndex += im.levels * im.layers();
    cmd->CopyTextureRegion(&dest, 0, 0, 0, &stencil, nullptr);
}
void pixels(int id, UINT level, UINT x, UINT y, UINT z, UINT w, UINT h, UINT d, UINT format, UINT type,
            UINT alignment, const BYTE* src) {
    if (!src || !w || !h || !d) return;
    auto& im = images.at(id);
    require(!im.format.decode, "Compressed texture requires block data");
    uploadPixels(im, level, x, y, z, w, h, d, format, type, alignment, src);
}
void uploadPixels(Image& im, UINT level, UINT x, UINT y, UINT z, UINT w, UINT h, UINT d, UINT format,
                  UINT type, UINT alignment, const BYTE* src) {
    require(!im.format.blockBytes, "Compressed texture requires block data");
    require(im.contains(level, z) && d <= im.d(level) - z && w <= im.w(level) && h <= im.h(level) &&
                x <= im.w(level) - w && y <= im.h(level) - h && im.samples == 1,
            "Invalid texture upload region");
    const auto input = clientFormat(format, type), output = im.format.pixels;
    const auto srcPitch = pixelPitch(w, input, alignment);
    const UINT rowPitch = (w * output.bytes() + 255) & ~255u;
    if (im.format.isDepth()) {
        if (x || y || im.w(level) != w || im.h(level) != h) {
            // D3D12 depth/stencil copies require the entire subresource.
            // A cropped upload goes into a small temporary texture and is
            // then drawn into the destination without touching its neighbors.
            Image patch;
            patch.width = w;
            patch.height = h;
            patch.format = im.format;
            patch.states = {destination};
            const auto desc = textureDesc(w, h, im.format.resource, D3D12_RESOURCE_FLAG_ALLOW_DEPTH_STENCIL);
            patch.resource = allocate(device.Get(), D3D12_HEAP_TYPE_DEFAULT, desc, destination);
            open();
            active->retired.push_back(patch.resource);
            for (UINT layer = 0; layer < d; layer++) {
                uploadPixels(patch, 0, 0, 0, 0, w, h, 1, format, type, alignment,
                             src + UINT64(layer) * srcPitch * h);
                Surface from{patch, 0, 0, 0, w, h};
                Surface to{im, im.index(level, z + layer), level, 0, im.w(level), im.h(level)};
                drawBlit(from, to, 0, 0, w, h, x, y, x + w, y + h, false);
                if (im.format.stencil) drawBlit(from, to, 0, 0, w, h, x, y, x + w, y + h, false, 0, true);
            }
            return;
        }
        if (im.format.stencil) {
            require(type == output.type && format == 0x84f9, "Packed depth/stencil type mismatch");
            for (UINT layer = 0; layer < d; layer++)
                packedDepthPixels(im, im.index(level, z + layer), w, h, src + UINT64(layer) * srcPitch * h,
                                  srcPitch);
            return;
        }
    }
    const bool volume = im.target == Tex3D;
    for (UINT slice = 0; slice < (volume ? 1 : d); slice++) {
        const UINT slices = volume ? d : 1;
        auto staging = stage(UINT64(rowPitch) * h * slices);
        if (srcPitch == rowPitch && rowPitch == w * input.bytes() && output.type == input.type &&
            output.integer == input.integer && output.count == input.count) {
            // Tightly packed rows that also satisfy D3D pitch alignment can
            // stream straight into the upload page with one copy.
            const auto bytes = UINT64(rowPitch) * h * slices;
            std::memcpy(staging.data, src, bytes);
            src += bytes;
        } else
            for (UINT row = 0; row < h * slices; row++, src += srcPitch)
                convertRow(staging.data + UINT64(row) * rowPitch, output, src, input, w);
        auto source =
            linearLocation(staging.resource, staging.offset, im.format.view, w, h, slices, rowPitch);
        const UINT sub = im.index(level, z + slice);
        auto dest = subresource(im, sub);
        transition(im, sub, destination);
        cmd->CopyTextureRegion(&dest, x, y, volume ? z : 0, &source, nullptr);
    }
}
void compressed(int id, UINT level, UINT x, UINT y, UINT z, UINT w, UINT h, UINT d, UINT size,
                const BYTE* src) {
    auto& im = images.at(id);
    if (im.format.decode) return decodedUpload(im, level, x, y, z, w, h, d, size, src);
    require(im.format.blockBytes && im.target != Tex3D && im.target != Renderbuffer,
            "Block compression requires a 2D, array, or cube texture");
    require(src && w && h && d && im.contains(level, z) && d <= im.d(level) - z && w <= im.w(level) &&
                h <= im.h(level) && x <= im.w(level) - w && y <= im.h(level) - h && !(x % 4) && !(y % 4) &&
                (!(w % 4) || x + w == im.w(level)) && (!(h % 4) || y + h == im.h(level)),
            "Invalid compressed image extent or block alignment");
    const UINT rowBytes = ((w + 3) / 4) * im.format.blockBytes, rows = (h + 3) / 4;
    const UINT rowPitch = (rowBytes + 255) & ~255u;
    require(size == UINT64(rowBytes) * rows * d, "Compressed image size mismatch");
    for (UINT layer = 0; layer < d; layer++) {
        auto staging = stage(UINT64(rowPitch) * rows);
        for (UINT row = 0; row < rows; row++, src += rowBytes)
            std::memcpy(staging.data + UINT64(row) * rowPitch, src, rowBytes);
        const auto sub = im.index(level, z + layer);
        transition(im, sub, destination);
        auto dest = subresource(im, sub);
        auto source = linearLocation(staging.resource, staging.offset, im.format.view, w, h, 1, rowPitch);
        cmd->CopyTextureRegion(&dest, x, y, 0, &source, nullptr);
    }
}

#include "texture-targets.inl"
#include "texture-blit.inl"
#include "texture-read.inl"
#include "texture-decode.inl"
