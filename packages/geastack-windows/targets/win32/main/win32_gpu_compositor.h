// SPDX-License-Identifier: Apache-2.0
#pragma once

#include <windows.h>
#include <memory>
#include <string>
#include <vector>

namespace gea::win32 {

struct OverlayStop {
	float offset = 0;
	std::string color;
	bool operator==(const OverlayStop &) const = default;
};

// Coordinates, font sizes and offsets are in logical pixels. Strings are
// UTF-8. CSS colours use #rrggbb or #rrggbbaa and stops range from 0 to 1.
struct OverlayItem {
	float x = 0, y = 0, width = 0, height = 0;
	float fontSize = 16, letterSpacing = 0, borderWidth = 0, radius = 0, opacity = 1;
	float shadowX = 0, shadowY = 0, shadowBlur = 0;
	float gradientAngle = 180; // CSS degrees, clockwise from the top.
	bool radial = false;
	int fontWeight = 400;
	std::string backgroundColor, borderColor, color, text, fontFamily, textAlign, shadowColor;
	std::vector<OverlayStop> gradient;
	bool operator==(const OverlayItem &) const = default;
};

// Owns only the topmost composition visual. The application keeps its HWND,
// scene swap chain, device, presentation policy and input handling.
class GpuCompositor {
	struct State;
	std::unique_ptr<State> state_;
public:
	GpuCompositor();
	~GpuCompositor();
	GpuCompositor(const GpuCompositor &) = delete;
	GpuCompositor &operator=(const GpuCompositor &) = delete;

	bool draw(HWND window, RECT viewport, float logicalWidth, float logicalHeight, const std::vector<OverlayItem> &items);
	void reset();
};

} // namespace gea::win32
