#pragma once
#include <cstdint>
#include <webgpu/webgpu.h>
#if defined(_WIN32)
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#if defined(_MSC_VER)
#pragma comment(lib, "user32.lib")
#endif
#endif

static bool validWindow(std::uintptr_t window)
{
	const auto hwnd = reinterpret_cast<HWND>(window);
	DWORD process = 0;
	return IsWindow(hwnd) && GetWindowThreadProcessId(hwnd, &process) && process == GetCurrentProcessId();
}

static WGPUSurface createSurface(WGPUInstance instance, std::uintptr_t windowHandle)
{
	WGPUSurfaceDescriptor descriptor = WGPU_SURFACE_DESCRIPTOR_INIT;
	WGPUSurfaceSourceWindowsHWND source = WGPU_SURFACE_SOURCE_WINDOWS_HWND_INIT;
	source.hinstance = GetModuleHandleW(nullptr);
	source.hwnd = reinterpret_cast<void *>(static_cast<std::uintptr_t>(windowHandle));
	descriptor.nextInChain = &source.chain;
	return wgpuInstanceCreateSurface(instance, &descriptor);
}
