// SPDX-License-Identifier: Apache-2.0
// A surface-only app can spend seconds in a synchronous load or a DXGI call.
// The HWND owner never waits on the render thread or invokes application code.
#pragma once

#include "gea_win32_host.h"
#include <objbase.h>

#include <atomic>
#include <future>
#include <thread>

namespace gea::win32 {

class SurfaceThread {
	HANDLE wake_ = CreateEventW(nullptr, FALSE, FALSE, nullptr);
	HANDLE stop_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
	std::thread owner_;
	HWND window_ = nullptr;
	std::atomic<bool> closing_{false};
	std::atomic<bool> layout_{false};

	void pump(HWND window)
	{
		for (;;) {
			const DWORD wait = MsgWaitForMultipleObjectsEx(1, &stop_, INFINITE, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
			if (wait == WAIT_OBJECT_0) break;
			if (wait == WAIT_FAILED) {
				close();
				// Keep the window and extension handles valid while the renderer
				// unwinds, even if the message wait itself failed.
				if (WaitForSingleObject(stop_, 20) == WAIT_OBJECT_0) break;
			}
			MSG message{};
			while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
				if (message.message == WM_QUIT) {
					close();
					continue;
				}
				TranslateMessage(&message);
				DispatchMessageW(&message);
				if (WaitForSingleObject(stop_, 0) == WAIT_OBJECT_0) break;
			}
		}
		if (IsWindow(window)) DestroyWindow(window);
	}

public:
	SurfaceThread() = default;
	SurfaceThread(const SurfaceThread &) = delete;
	SurfaceThread &operator=(const SurfaceThread &) = delete;

	~SurfaceThread()
	{
		stop();
		if (wake_) CloseHandle(wake_);
		if (stop_) CloseHandle(stop_);
	}

	template<class Create, class Detach>
	bool start(Create create, Detach detach)
	{
		if (!wake_ || !stop_) return false;
		std::promise<HWND> startup;
		auto ready = startup.get_future();
		owner_ = std::thread([this, create, detach, startup = std::move(startup)]() mutable {
			const HRESULT apartment = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
			const HWND window = create();
			// Publish window, extension attachments and initial display state together.
			startup.set_value(window);
			if (window) {
				pump(window);
				detach();
			}
			if (SUCCEEDED(apartment)) CoUninitialize();
		});
		window_ = ready.get();
		return window_ != nullptr;
	}

	// A user close hides immediately but the HWND stays alive, pumping DXGI
	// messages, until the current application call has unwound on its owner.
	void close()
	{
		closing_ = true;
		SetEvent(wake_);
	}

	bool closing() const { return closing_.load(); }
	void requestLayout()
	{
		layout_ = true;
		SetEvent(wake_);
	}
	bool takeLayout() { return layout_.exchange(false); }
	void waitForRestore() { MsgWaitForMultipleObjectsEx(1, &wake_, INFINITE, QS_ALLINPUT, MWMO_INPUTAVAILABLE); }

	void stop()
	{
		if (!owner_.joinable()) return;
		if (window_) PostMessageW(window_, WM_CANCELMODE, 0, 0);
		SetEvent(stop_);
		owner_.join();
	}
};

}  // namespace gea::win32
