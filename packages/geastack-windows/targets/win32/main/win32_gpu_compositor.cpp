// SPDX-License-Identifier: Apache-2.0
// DirectComposition owns a transparent plane over the client's swap chain.
// No capture of the scene, staging texture, CPU pixel upload or second Present.
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include "win32_gpu_compositor.h"

#include <d2d1_1.h>
#include <d2d1effects.h>
#include <d3d11.h>
#include <dcomp.h>
#include <dwrite_3.h>
#include <wrl/client.h>
#include <algorithm>
#include <charconv>
#include <cmath>

#pragma comment(lib, "d3d11.lib")
#pragma comment(lib, "d2d1.lib")
#pragma comment(lib, "dwrite.lib")
#pragma comment(lib, "dxgi.lib")
#pragma comment(lib, "dxguid.lib")
#pragma comment(lib, "dcomp.lib")

namespace gea::win32 {
namespace {

using Microsoft::WRL::ComPtr;
constexpr auto format = DXGI_FORMAT_B8G8R8A8_UNORM;

D2D1_COLOR_F colour(const std::string &value, float opacity)
{
	if ((value.size() == 7 || value.size() == 9) && value.front() == '#') {
		unsigned hex = 0;
		const char *end = value.data() + value.size();
		const auto parsed = std::from_chars(value.data() + 1, end, hex, 16);
		if (parsed.ptr == end && parsed.ec == std::errc{}) {
			if (value.size() == 9) {
				opacity *= (hex & 255) / 255.f;
				hex >>= 8;
			}
			return D2D1::ColorF(hex, opacity);
		}
	}
	return D2D1::ColorF(0u, 0.f);
}

std::wstring wide(const std::string &text)
{
	const int count = MultiByteToWideChar(CP_UTF8, 0, text.data(), int(text.size()), nullptr, 0);
	std::wstring result(count, 0);
	if (count) MultiByteToWideChar(CP_UTF8, 0, text.data(), int(text.size()), result.data(), count);
	return result;
}

// GDI's FR_PRIVATE registration doesn't make a face visible in DirectWrite's
// system collection. Match the family-before-dash convention of
// win32_font_registry, while taking weight, stretch and style from the face.
// A font named Oswald-500.ttf can report its family as "Oswald Medium".
ComPtr<IDWriteFontCollection1> privateFonts(IDWriteFactory3 *factory)
{
	std::wstring path(32768, 0);
	const DWORD n = GetModuleFileNameW(nullptr, path.data(), DWORD(path.size()));
	if (!n || n >= path.size()) return {};
	path.resize(n);
	path.resize(path.find_last_of(L"\\/") + 1);
	path += L"Resources\\Fonts\\";
	ComPtr<IDWriteFontSetBuilder> builder;
	if (FAILED(factory->CreateFontSetBuilder(&builder))) return {};
	WIN32_FIND_DATAW entry{};
	HANDLE search = FindFirstFileW((path + L"*").c_str(), &entry);
	if (search == INVALID_HANDLE_VALUE) return {};
	do {
		const wchar_t *extension = wcsrchr(entry.cFileName, L'.');
		if (!extension || (_wcsicmp(extension, L".ttf") && _wcsicmp(extension, L".otf"))) continue;
		ComPtr<IDWriteFontFaceReference> reference;
		ComPtr<IDWriteFontFace3> face;
		if (FAILED(factory->CreateFontFaceReference((path + entry.cFileName).c_str(), nullptr, 0,
		           DWRITE_FONT_SIMULATIONS_NONE, &reference)) || FAILED(reference->CreateFontFace(&face))) continue;
		std::wstring family(entry.cFileName, extension - entry.cFileName);
		const auto dash = family.find(L'-');
		if (dash != std::wstring::npos) family.resize(dash);
		const auto weight = std::to_wstring(face->GetWeight());
		const auto stretch = std::to_wstring(face->GetStretch());
		const auto style = std::to_wstring(face->GetStyle());
		const DWRITE_FONT_PROPERTY properties[] = {
			{DWRITE_FONT_PROPERTY_ID_WEIGHT_STRETCH_STYLE_FAMILY_NAME, family.c_str(), L"en-us"},
			{DWRITE_FONT_PROPERTY_ID_WEIGHT, weight.c_str(), nullptr},
			{DWRITE_FONT_PROPERTY_ID_STRETCH, stretch.c_str(), nullptr},
			{DWRITE_FONT_PROPERTY_ID_STYLE, style.c_str(), nullptr}
		};
		builder->AddFontFaceReference(reference.Get(), properties, _countof(properties));
	} while (FindNextFileW(search, &entry));
	FindClose(search);
	ComPtr<IDWriteFontSet> set;
	ComPtr<IDWriteFontCollection1> fonts;
	if (SUCCEEDED(builder->CreateFontSet(&set)) && set->GetFontCount())
		factory->CreateFontCollectionFromFontSet(set.Get(), &fonts);
	return fonts;
}

struct Painter {
	ComPtr<ID2D1DeviceContext> context, shadow;
	ComPtr<ID2D1SolidColorBrush> brush;
	ComPtr<IDWriteFactory3> write;
	ComPtr<IDWriteFontCollection1> fonts;
	ComPtr<ID2D1Effect> blur;

	bool initialize(IDXGIDevice *dxgi)
	{
		ComPtr<ID2D1Device> device;
		if (FAILED(D2D1CreateDevice(dxgi, nullptr, &device)) ||
		    FAILED(device->CreateDeviceContext(D2D1_DEVICE_CONTEXT_OPTIONS_NONE, &context)) ||
		    FAILED(device->CreateDeviceContext(D2D1_DEVICE_CONTEXT_OPTIONS_NONE, &shadow)) ||
		    FAILED(context->CreateSolidColorBrush(D2D1::ColorF(0u), &brush)) ||
		    FAILED(DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED, __uuidof(IDWriteFactory3),
		                              reinterpret_cast<IUnknown **>(write.GetAddressOf())))) return false;
		// Subpixel ClearType assumes an opaque background. DWM composites this
		// plane later, so only grayscale antialiasing has the right coverage.
		context->SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE);
		shadow->SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE);
		fonts = privateFonts(write.Get());
		return true;
	}

	bool gradient(const OverlayItem &item, const D2D1_ROUNDED_RECT &box, float opacity)
	{
		std::vector<D2D1_GRADIENT_STOP> stops;
		for (const auto &stop : item.gradient) {
			const float low = stops.empty() ? 0.f : stops.back().position;
			stops.push_back({std::clamp(stop.offset, low, 1.f), colour(stop.color, opacity)});
		}
		ComPtr<ID2D1GradientStopCollection> colours;
		if (FAILED(context->CreateGradientStopCollection(stops.data(), UINT(stops.size()), &colours))) return false;
		const auto centre = D2D1::Point2F(item.x + item.width * .5f, item.y + item.height * .5f);
		if (item.radial) {
			const float radius = std::hypot(item.width, item.height) * .5f;
			ComPtr<ID2D1RadialGradientBrush> radial;
			if (FAILED(context->CreateRadialGradientBrush(D2D1::RadialGradientBrushProperties(
			    centre, D2D1::Point2F(), radius, radius), colours.Get(), &radial))) return false;
			context->FillRoundedRectangle(box, radial.Get());
		} else {
			const float angle = item.gradientAngle * .01745329252f;
			const float x = std::sin(angle), y = -std::cos(angle);
			const float r = .5f * (std::abs(x) * item.width + std::abs(y) * item.height);
			const auto start = D2D1::Point2F(centre.x - x * r, centre.y - y * r);
			const auto end = D2D1::Point2F(centre.x + x * r, centre.y + y * r);
			ComPtr<ID2D1LinearGradientBrush> linear;
			if (FAILED(context->CreateLinearGradientBrush(D2D1::LinearGradientBrushProperties(start, end),
			    colours.Get(), &linear))) return false;
			context->FillRoundedRectangle(box, linear.Get());
		}
		return true;
	}

	bool layout(const OverlayItem &item, IDWriteTextLayout **result)
	{
		auto family = wide(item.fontFamily);
		const auto comma = family.find(L',');
		if (comma != std::wstring::npos) family.resize(comma);
		const auto first = family.find_first_not_of(L" \t\"'");
		family = first == std::wstring::npos ? L"Segoe UI" : family.substr(first, family.find_last_not_of(L" \t\"'") - first + 1);
		UINT32 index = 0;
		BOOL found = FALSE;
		if (fonts) fonts->FindFamilyName(family.c_str(), &index, &found);
		ComPtr<IDWriteTextFormat> style;
		if (FAILED(write->CreateTextFormat(family.c_str(), found ? fonts.Get() : nullptr,
		     static_cast<DWRITE_FONT_WEIGHT>(std::clamp(item.fontWeight, 1, 999)), DWRITE_FONT_STYLE_NORMAL,
		     DWRITE_FONT_STRETCH_NORMAL, item.fontSize, L"en-us", &style))) return false;
		const auto align = item.textAlign == "center" ? DWRITE_TEXT_ALIGNMENT_CENTER :
		                   item.textAlign == "right" ? DWRITE_TEXT_ALIGNMENT_TRAILING : DWRITE_TEXT_ALIGNMENT_LEADING;
		style->SetTextAlignment(align);
		style->SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER);
		style->SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP);
		const auto text = wide(item.text);
		if (FAILED(write->CreateTextLayout(text.c_str(), UINT32(text.size()), style.Get(), item.width, item.height, result))) return false;
		if (item.letterSpacing != 0) {
			ComPtr<IDWriteTextLayout1> spacing;
			if (FAILED((*result)->QueryInterface(IID_PPV_ARGS(&spacing))) ||
			    FAILED(spacing->SetCharacterSpacing(0, item.letterSpacing, 0, {0, UINT32(text.size())}))) return false;
		}
		return true;
	}

	bool label(const OverlayItem &item, IDWriteTextLayout *text, float opacity)
	{
		const auto shade = colour(item.shadowColor, opacity);
		if (shade.a > 0) {
			const auto at = D2D1::Point2F(item.x + item.shadowX, item.y + item.shadowY);
			brush->SetColor(shade);
			if (item.shadowBlur > 0) {
				// Record just the glyphs. The effect rasterizes and blurs them
				// on the same GPU, without blurring the scene or panel below.
				ComPtr<ID2D1CommandList> glyphs;
				if (FAILED(shadow->CreateCommandList(&glyphs))) return false;
				shadow->SetTarget(glyphs.Get());
				shadow->BeginDraw();
				shadow->DrawTextLayout(at, text, brush.Get());
				const auto hr = shadow->EndDraw();
				shadow->SetTarget(nullptr);
				if (FAILED(hr) || FAILED(glyphs->Close())) return false;
				if (!blur && FAILED(context->CreateEffect(CLSID_D2D1GaussianBlur, &blur))) return false;
				if (FAILED(blur->SetValue(D2D1_GAUSSIANBLUR_PROP_STANDARD_DEVIATION,
				    std::min(250.f, item.shadowBlur * .5f)))) return false;
				blur->SetInput(0, glyphs.Get());
				context->DrawImage(blur.Get());
				blur->SetInput(0, nullptr);
			} else {
				context->DrawTextLayout(at, text, brush.Get());
			}
		}
		brush->SetColor(colour(item.color.empty() ? "#ffffff" : item.color, opacity));
		context->DrawTextLayout({item.x, item.y}, text, brush.Get());
		return true;
	}

	bool paint(const OverlayItem &item, ComPtr<IDWriteTextLayout> &text)
	{
		if (!(item.width > 0 && item.height > 0 && item.opacity > 0)) return true;
		const float opacity = std::min(1.f, item.opacity);
		const float half = std::min(item.width, item.height) * .5f;
		const float radius = std::clamp(item.radius, 0.f, half);
		const auto rect = D2D1::RectF(item.x, item.y, item.x + item.width, item.y + item.height);
		const auto box = D2D1::RoundedRect(rect, radius, radius);
		const auto background = colour(item.backgroundColor, opacity);
		if (background.a > 0) {
			brush->SetColor(background);
			context->FillRoundedRectangle(box, brush.Get());
		}
		if (!item.gradient.empty() && !gradient(item, box, opacity)) return false;
		const auto border = colour(item.borderColor, opacity);
		if (item.borderWidth > 0 && border.a > 0) {
			const float inset = std::min(half, item.borderWidth * .5f);
			const float r = std::max(0.f, radius - inset);
			const auto stroke = D2D1::RectF(rect.left + inset, rect.top + inset, rect.right - inset, rect.bottom - inset);
			brush->SetColor(border);
			context->DrawRoundedRectangle(D2D1::RoundedRect(stroke, r, r), brush.Get(), inset * 2);
		}
		if (item.text.empty() || !(item.fontSize > 0)) return true;
		if (!text && !layout(item, &text)) return false;
		return label(item, text.Get(), opacity);
	}
};

} // namespace

struct GpuCompositor::State {
	HWND window = nullptr;
	ComPtr<ID3D11Device> graphics;
	ComPtr<IDCompositionDevice> compositor;
	ComPtr<IDCompositionTarget> target;
	ComPtr<IDCompositionVisual> visual;
	ComPtr<IDCompositionSurface> surface;
	Painter painter;
	std::vector<OverlayItem> previous;
	std::vector<ComPtr<IDWriteTextLayout>> layouts;
	RECT area{};
	float logicalWidth = 0, logicalHeight = 0;

	bool initialize(HWND hwnd)
	{
		window = hwnd;
		ComPtr<IDXGIDevice> dxgi;
		return SUCCEEDED(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
		                 nullptr, 0, D3D11_SDK_VERSION, &graphics, nullptr, nullptr)) &&
		       SUCCEEDED(graphics.As(&dxgi)) && painter.initialize(dxgi.Get()) &&
		       SUCCEEDED(DCompositionCreateDevice(dxgi.Get(), IID_PPV_ARGS(&compositor))) &&
		       SUCCEEDED(compositor->CreateTargetForHwnd(hwnd, TRUE, &target)) &&
		       SUCCEEDED(compositor->CreateVisual(&visual)) && SUCCEEDED(target->SetRoot(visual.Get()));
	}

	~State()
	{
		if (target) {
			target->SetRoot(nullptr);
			compositor->Commit();
		}
	}

	bool render(RECT viewport, float width, float height, const std::vector<OverlayItem> &items)
	{
		BOOL healthy = FALSE;
		if (FAILED(compositor->CheckDeviceState(&healthy)) || !healthy) return false;
		const LONG w = viewport.right - viewport.left, h = viewport.bottom - viewport.top;
		const bool resize = !surface || w != area.right - area.left || h != area.bottom - area.top;
		const bool move = !surface || area.left != viewport.left || area.top != viewport.top;
		if (resize) {
			surface.Reset();
			if (FAILED(compositor->CreateSurface(w, h, format, DXGI_ALPHA_MODE_PREMULTIPLIED, &surface))) return false;
		}
		if (move && (FAILED(visual->SetOffsetX(float(viewport.left))) ||
		             FAILED(visual->SetOffsetY(float(viewport.top))))) return false;
		if (resize || width != logicalWidth || height != logicalHeight || previous != items) {
			ComPtr<IDXGISurface> image;
			POINT offset{};
			if (FAILED(surface->BeginDraw(nullptr, IID_PPV_ARGS(&image), &offset))) return false;
			const bool drawn = drawImage(image.Get(), offset, w, h, width, height, items);
			image.Reset();
			if (FAILED(surface->EndDraw()) || !drawn) return false;
			if (resize && FAILED(visual->SetContent(surface.Get()))) return false;
			previous = items;
			logicalWidth = width;
			logicalHeight = height;
		} else if (!move) {
			return true;
		}
		area = viewport;
		return SUCCEEDED(compositor->Commit());
	}

	bool drawImage(IDXGISurface *image, POINT offset, LONG w, LONG h, float width, float height,
	               const std::vector<OverlayItem> &items)
	{
		auto *dc = painter.context.Get();
		const auto options = D2D1::BitmapProperties1(D2D1_BITMAP_OPTIONS_TARGET | D2D1_BITMAP_OPTIONS_CANNOT_DRAW,
		                                           D2D1::PixelFormat(format, D2D1_ALPHA_MODE_PREMULTIPLIED));
		ComPtr<ID2D1Bitmap1> bitmap;
		if (FAILED(dc->CreateBitmapFromDxgiSurface(image, &options, &bitmap))) return false;
		layouts.resize(items.size());
		dc->SetTarget(bitmap.Get());
		dc->BeginDraw();
		// BeginDraw may lend a subregion of a larger composition atlas.
		dc->SetTransform(D2D1::Matrix3x2F::Identity());
		dc->PushAxisAlignedClip(D2D1::RectF(float(offset.x), float(offset.y), float(offset.x + w), float(offset.y + h)),
		                        D2D1_ANTIALIAS_MODE_ALIASED);
		dc->Clear(D2D1::ColorF(0u, 0.f));
		dc->SetTransform(D2D1::Matrix3x2F(w / width, 0, 0, h / height, float(offset.x), float(offset.y)));
		bool drawn = true;
		for (size_t i = 0; i < items.size(); ++i) {
			if (i >= previous.size() || previous[i] != items[i]) layouts[i].Reset();
			if (!painter.paint(items[i], layouts[i])) {
				drawn = false;
				break;
			}
		}
		dc->PopAxisAlignedClip();
		const auto hr = dc->EndDraw();
		dc->SetTarget(nullptr);
		return SUCCEEDED(hr) && drawn;
	}
};

GpuCompositor::GpuCompositor() = default;
GpuCompositor::~GpuCompositor() = default;

bool GpuCompositor::draw(HWND window, RECT viewport, float width, float height, const std::vector<OverlayItem> &items)
{
	if (!window || items.empty() || viewport.left >= viewport.right || viewport.top >= viewport.bottom ||
	    !(width > 0 && height > 0)) {
		reset();
		return true;
	}
	if (state_ && state_->window != window) reset();
	if (!state_) {
		auto state = std::make_unique<State>();
		if (!state->initialize(window)) return false;
		state_ = std::move(state);
	}
	if (state_->render(viewport, width, height, items)) return true;
	// Device loss invalidates all associated surfaces, effects and brushes.
	// Recreate them together on the next frame.
	reset();
	return false;
}

void GpuCompositor::reset()
{
	state_.reset();
}

} // namespace gea::win32
