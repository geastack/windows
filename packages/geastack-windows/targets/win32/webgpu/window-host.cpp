#include "window-host.h"
#if !defined(_WIN32)
#error The native WebGPU window fixture requires Win32
#endif

#include <cmath>
#include <cstdint>
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#ifdef _MSC_VER
#pragma comment(lib, "user32.lib")
#endif

namespace gea_window_test {
// A generated application may call the helpers from separate translation units.
inline thread_local HWND window = nullptr;

inline bool dimension(double n) {
    return n >= 1 && n <= 32767 && n == std::floor(n);
}

inline double handle(HWND hwnd) {
    return static_cast<double>(reinterpret_cast<std::uintptr_t>(hwnd));
}
}

double gea_test_create_window(double width, double height) {
    using namespace gea_window_test;
    if (window || !dimension(width) || !dimension(height)) return 0;
    // The system STATIC class needs no registration or application message
    // procedure. A borderless top-level popup gives the requested client size.
    // No WS_VISIBLE or ShowWindow: the window never appears or takes focus.
    HWND hwnd = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, L"STATIC",
        L"Gea WebGPU fixture", WS_POPUP, 0, 0, static_cast<int>(width),
        static_cast<int>(height), nullptr, nullptr, GetModuleHandleW(nullptr), nullptr);
    if (!hwnd) return 0;
    RECT rect{};
    if (!GetClientRect(hwnd, &rect) || rect.right != width || rect.bottom != height ||
        IsWindowVisible(hwnd)) {
        DestroyWindow(hwnd);
        return 0;
    }
    window = hwnd;
    return handle(hwnd);
}

bool gea_test_resize_window(double hwnd, double width, double height) {
    using namespace gea_window_test;
    if (!window || handle(window) != hwnd || !dimension(width) || !dimension(height)) return false;
    if (!SetWindowPos(window, nullptr, 0, 0, static_cast<int>(width), static_cast<int>(height),
                      SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOZORDER)) return false;
    RECT rect{};
    return GetClientRect(window, &rect) && rect.right == width && rect.bottom == height;
}

bool gea_test_destroy_window(double hwnd) {
    using namespace gea_window_test;
    if (!window || handle(window) != hwnd ||
        GetWindowThreadProcessId(window, nullptr) != GetCurrentThreadId()) return false;
    if (!DestroyWindow(window)) return false;
    window = nullptr;
    return true;
}
