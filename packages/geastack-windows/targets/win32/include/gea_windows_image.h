// SPDX-License-Identifier: GPL-3.0-only
#pragma once

extern "C" bool gea_embedded_asset_lookup(const char *, const unsigned char **, unsigned long *);
#include "gea_runtime.h"
#include "host/fetch.h"
#include "host/image.h"
#include "host/worker.h"
#include "stb_image.h" // The implementation and allocator belong to Core's image_store.cpp.

#include <chrono>
#include <climits>
#include <cmath>
#include <cstdint>
#include <deque>
#include <functional>
#include <memory>
#include <string>
#include <thread>
#include <utility>
#include <vector>

namespace gea_windows_image {
using gea::host::workers::Context;
using Bytes = std::vector<std::uint8_t>;

struct Request {
	std::string url;
	bool remote;
	Bytes bytes;
	std::size_t limit;
};

struct Result {
	Bytes pixels;
	int width = 0;
	int height = 0;
	std::string error;
};

// Only native storage is touched on the worker. In particular, never allocate
// a compiler ArrayBuffer or retain a reference to a caller's typed array here.
inline void decode(Request &request, Result &out)
{
	const unsigned char *data = nullptr;
	unsigned long embeddedSize = 0;
	std::size_t size = 0;
	if (request.remote) {
		auto response = gea::host::fetch(request.url);
		if (response.status != 200) {
			out.error = "ImageLoader: fetch responded with " + std::to_string(static_cast<int>(response.status)) + " " + response.status_text;
			return;
		}
		request.bytes = std::move(response.body);
	} else if (!request.url.empty() && (!gea_embedded_asset_lookup(request.url.c_str(), &data, &embeddedSize) || !data || !embeddedSize)) {
		data = nullptr;
		if (!request.url.starts_with("gea-asset://")) request.bytes = gea::host::image.readFile(request.url);
		if (request.bytes.empty()) {
			out.error = "Asset not found";
			return;
		}
	}
	if (data) size = embeddedSize;
	else {
		data = request.bytes.data();
		size = request.bytes.size();
	}

	int width, height, components;
	if (size == 0 || size > INT_MAX ||
	    !stbi_info_from_memory(data, static_cast<int>(size), &width, &height, &components) ||
	    width < 1 || height < 1 || static_cast<std::size_t>(width) > request.limit / 4 / height) {
		out.error = "ImageLoader: invalid or oversized PNG/JPEG";
		return;
	}
	std::unique_ptr<stbi_uc, decltype(&stbi_image_free)> rgba(
	    stbi_load_from_memory(data, static_cast<int>(size), &width, &height, &components, 4), stbi_image_free);
	if (!rgba) {
		out.error = "ImageLoader: could not decode PNG/JPEG";
		return;
	}
	// Copy out of Core's allocator here. The owner adopts the vector without
	// copying the full RGBA image again in the middle of a frame.
	out.pixels.assign(rgba.get(), rgba.get() + std::size_t(width) * height * 4);
	out.width = width;
	out.height = height;
}

// The game thread owns pending requests and all callbacks. Admit the next
// decode only after delivery, so an idle frame loop cannot accumulate decoded
// images. The worker sees one request, a weak return address and native pixels.
class Queue : public std::enable_shared_from_this<Queue> {
	using Publish = std::function<void(Result)>;
	struct Pending {
		Request request;
		Publish publish;
	};
	std::deque<Pending> pending;
	std::shared_ptr<Context> worker = Context::create("Gea image decoder");

	void deliver(Result result)
	{
		auto publish = std::move(pending.front().publish);
		pending.pop_front();
		if (!pending.empty()) startNext();
		publish(std::move(result));
	}

	void startNext()
	{
		const auto owner = Context::current();
		const auto target = weak_from_this();
		auto request = std::move(pending.front().request);
		const bool admitted = worker->post([owner, target, request = std::move(request)]() mutable {
			auto result = std::make_shared<Result>();
			try {
				decode(request, *result);
			} catch (const std::exception &error) {
				result->error = error.what();
			}
			auto finish = [target, result]() {
				if (auto queue = target.lock()) queue->deliver(std::move(*result));
			};
			// A full event queue is temporary. Keep the one completion until
			// a slot opens, or discard the native pixels on realm retirement.
			while (!owner->stopped() && !Context::current()->stopped() && !owner->post(finish))
				std::this_thread::sleep_for(std::chrono::milliseconds(1));
		});
		if (!admitted) deliver({{}, 0, 0, "ImageLoader: image worker stopped"});
	}

public:
	~Queue() { worker->stop(); }

	static void submit(Request request, Publish publish)
	{
		static thread_local std::weak_ptr<Queue> active;
		auto queue = active.lock();
		if (!queue) {
			queue = std::make_shared<Queue>();
			queue->worker->start([] {});
			// Retain the queue on the owner until its cleanup runs. Destruction
			// also stops a worker if cleanup registration itself fails.
			Context::current()->addCleanup([queue] { queue->worker->stop(); });
			active = queue;
		}
		queue->pending.push_back({std::move(request), std::move(publish)});
		if (queue->pending.size() == 1) queue->startNext();
	}
};
} // namespace gea_windows_image

template <typename Publish>
inline void gea_windows_request_image(const std::string &url, bool remote, const gea::Ref<gea::TypedArray<std::uint8_t>> &source,
                                    double limit, Publish publish)
{
	const auto maxBytes = std::isfinite(limit) && limit >= 0 && limit <= INT_MAX ? static_cast<std::size_t>(limit) : 0;
	gea_windows_image::Request request{url, remote, {}, maxBytes};
	if (source && source->size()) request.bytes.assign(source->data(), source->data() + source->size());
	gea_windows_image::Queue::submit(std::move(request), [publish = std::move(publish)](gea_windows_image::Result result) {
		using Pixels = gea::TypedArray<std::uint8_t>;
		auto buffer = gea::makeRef<gea::ArrayBuffer>(std::move(result.pixels));
		auto pixels = gea::makeRef<Pixels>(Pixels::fromBuffer(buffer, 0, buffer->size()));
		publish(std::move(pixels), double(result.width), double(result.height), std::move(result.error));
	});
}
