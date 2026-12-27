// SPDX-License-Identifier: Apache-2.0
#include "win32_gpu_overlay.h"
#include "win32_color.h"
#include "win32_font_registry.h"
#include "ui/document.h"
#include "ui/tree_internal.h"
#include "ui/node_model.h"

#include <algorithm>
#include <cstdio>

namespace gea::win32 {
namespace {
using namespace gea::embedded::ui;

std::string rgba(style_color_t value, uint8_t alpha)
{
	const Color c = colorFromStyle(value, alpha);
	char text[10];
	std::snprintf(text, sizeof(text), "#%02x%02x%02x%02x", c.r, c.g, c.b, c.a);
	return text;
}

void background(OverlayItem &item, const ComputedStyle &s)
{
	const auto &r = rstyle(s);
	if (s.has_bg) item.backgroundColor = rgba(s.bg_color, s.bg_alpha);
	if (r.bg_radial_gradient) {
		item.radial = true;
		item.gradient.push_back({r.bg_radial_gradient_from_stop / 1000.f, rgba(r.bg_radial_gradient_from_color, r.bg_radial_gradient_from_alpha)});
		item.gradient.push_back({r.bg_radial_gradient_stop / 1000.f, rgba(r.bg_radial_gradient_to_color, r.bg_radial_gradient_to_alpha)});
	} else if (s.bg_fill) {
		item.gradientAngle = r.bg_gradient_angle / 10.f;
		item.gradient.push_back({0, rgba(r.bg_gradient_from_color, r.bg_gradient_from_alpha)});
		if (r.bg_gradient_has_mid)
			item.gradient.push_back({r.bg_gradient_mid_stop / 1000.f, rgba(r.bg_gradient_mid_color, r.bg_gradient_mid_alpha)});
		item.gradient.push_back({r.bg_gradient_to_stop / 1000.f, rgba(r.bg_gradient_to_color, r.bg_gradient_to_alpha)});
	}
}

void collect(Tree &tree, int id, int x, int y, float opacity, std::vector<OverlayItem> &items)
{
	const auto &node = tree.node(id);
	const auto &s = node.computedStyle();
	if (s.display == kDisplayNone || !s.opacity) return;
	OverlayItem item;
	item.opacity = opacity * s.opacity / 255.f;
	item.x = float(node.layout.x - x);
	item.y = float(node.layout.y - y);
	item.width = node.layout.width;
	item.height = node.layout.height;
	item.borderWidth = float(uniformBorderWidth(s));
	if (item.borderWidth > 0) item.borderColor = rgba(s.border_color, s.border_alpha);
	item.radius = float(s.border_radius[0]);
	background(item, s);
	std::vector<int> children;
	for (int child = node.first_child; child >= 0; child = tree.node(child).next_sibling) {
		const auto &part = tree.node(child);
		if (part.type == NodeType::Text) item.text += part.text.c_str();
		else children.push_back(child);
	}
	if (!item.text.empty()) {
		item.fontFamily = fontFamilyForId(s.font_id);
		item.fontSize = s.font_size > 0 ? float(s.font_size) : 13.f;
		item.fontWeight = s.font_weight;
		item.textAlign = s.text_align == 1 ? "center" : s.text_align == 2 ? "right" : "left";
		item.letterSpacing = s.letter_spacing / 100.f;
		item.color = rgba(s.text_color, s.text_alpha);
		// Core currently ignores CSS text-shadow. This optional attribute
		// supplies the three logical pixel lengths and an RGBA colour.
		const char *shadow = tree.getAttribute(id, "data-gea-text-shadow");
		char color[10]{};
		if (shadow && std::sscanf(shadow, "%f %f %f %9s", &item.shadowX, &item.shadowY, &item.shadowBlur, color) == 4)
			item.shadowColor = color;
	}
	const float childOpacity = item.opacity;
	if (item.width > 0 && item.height > 0 && (!item.text.empty() || !item.backgroundColor.empty() ||
	    item.borderWidth > 0 || !item.gradient.empty())) items.push_back(std::move(item));
	std::stable_sort(children.begin(), children.end(), [&](int a, int b) {
		return tree.node(a).computedStyle().z_index < tree.node(b).computedStyle().z_index;
	});
	for (int child : children) collect(tree, child, x, y, childOpacity, items);
}
} // namespace

void GpuOverlay::sync(HWND window, RECT viewport)
{
	auto &tree = Tree::instance();
	const auto root = Document::instance().body().querySelector("[data-gea-overlay]");
	if (!root) { reset(); return; }
	const auto &style = tree.node(root.id()).computedStyle();
	const int width = style.width > 0 ? style.width : viewport.right - viewport.left;
	const int height = style.height > 0 ? style.height : viewport.bottom - viewport.top;
	if (width <= 0 || height <= 0 || style.display == kDisplayNone) { reset(); return; }
	tree.computeLayout(root.id(), width, height);
	const auto &layout = tree.node(root.id()).layout;
	items_.clear();
	collect(tree, root.id(), layout.x, layout.y, 1, items_);
	const bool ok = compositor_.draw(window, viewport, float(width), float(height), items_);
	if (!ok && !failed_) std::fprintf(stderr, "Gea Windows GPU overlay: composition failed\n");
	failed_ = !ok;
}

} // namespace gea::win32
