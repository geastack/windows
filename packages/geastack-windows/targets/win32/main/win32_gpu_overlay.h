// SPDX-License-Identifier: Apache-2.0
#pragma once
#include "win32_gpu_compositor.h"

namespace gea::win32 {

// On a host-presented surface, a document subtree marked data-gea-overlay
// uses the normal Gea cascade and layout, with a transparent GPU visual.
class GpuOverlay {
	GpuCompositor compositor_;
	std::vector<OverlayItem> items_;
	bool failed_ = false;
public:
	void sync(HWND window, RECT viewport);
	void reset() { compositor_.reset(); items_.clear(); failed_ = false; }
};

} // namespace gea::win32
