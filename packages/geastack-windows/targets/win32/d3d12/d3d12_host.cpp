// SPDX-License-Identifier: Apache-2.0
// The Direct3D 12 layer of a Gea-compiled Windows program: the compiled
// front end (targets/win32/d3d12/gea/*.ts) calls gea-d3d12.dll and gea-shaders.dll
// through the host functions gea/geatsc-plugin.ts generates, and those
// resolve each export here. The DLLs are the ones targets/win32/d3d12/build.mts
// builds; they sit beside the executable (or in GEA_D3D12_DIR) with DXC.
//
// It is also a host extension of the Windows target (gea_win32_host.h): the
// main window it receives is the one the context's swap chain presents into,
// and frames run back to back, paced by that presentation.
#include "gea_win32_host.h"

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cwchar>
#include <string>

namespace {

HWND g_window = nullptr;
HMODULE g_libraries[2] = {};
const wchar_t *const kLibraryNames[2] = {L"gea-d3d12.dll", L"gea-shaders.dll"};

// GEA_D3D12_DIR, else the executable's folder.
std::wstring directory()
{
	wchar_t buffer[32768];
	DWORD n = GetEnvironmentVariableW(L"GEA_D3D12_DIR", buffer, 32768);
	if (n > 0 && n < 32768) return std::wstring(buffer, n);
	n = GetModuleFileNameW(nullptr, buffer, 32768);
	std::wstring path(buffer, n < 32768 ? n : 0);
	const std::size_t slash = path.find_last_of(L"\\/");
	return slash == std::wstring::npos ? std::wstring(L".") : path.substr(0, slash);
}

[[noreturn]] void missing(const wchar_t *what, const char *name)
{
	std::fwprintf(stderr, L"gea: Direct3D 12 layer unavailable: %ls%hs%hs\n"
	                      L"Build it with `node targets/win32/d3d12/build.mts <dir>` in @geastack/windows and place gea-d3d12.dll, "
	                      L"gea-shaders.dll, dxcompiler.dll and dxil.dll beside the executable (or set GEA_D3D12_DIR).\n",
	              what, name ? " " : "", name ? name : "");
	std::fflush(stderr);
	std::exit(1);
}

HMODULE library(int index)
{
	if (index < 0 || index > 1) missing(L"unknown library", nullptr);
	if (!g_libraries[index]) {
		const std::wstring path = directory() + L"\\" + kLibraryNames[index];
		g_libraries[index] = LoadLibraryExW(path.c_str(), nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
		if (!g_libraries[index]) missing(path.c_str(), nullptr);
	}
	return g_libraries[index];
}

void defaultEnvironment(const wchar_t *name, const std::wstring &value)
{
	if (GetEnvironmentVariableW(name, nullptr, 0) == 0) SetEnvironmentVariableW(name, value.c_str());
}

int attach(HWND window, RECT, double)
{
	g_window = window;
	// The swap chain's present paces the loop (vsync off presents at once).
	gea_win32_set_frame_pacing(GEA_WIN32_FRAME_PACING_PRESENT);
	return 1;
}

void detach() { g_window = nullptr; }

const gea_win32_host_extension kExtension = {
	GEA_WIN32_HOST_EXTENSION_VERSION, "gea-d3d12", attach, nullptr, nullptr, nullptr, nullptr, detach};
const bool kRegistered = (gea_win32_register_host_extension(&kExtension), true);

}  // namespace

/** An export of gea-d3d12.dll (0) or gea-shaders.dll (1); a missing one ends the program with a message. */
extern "C" void *gea_d3d12_proc(int index, const char *name)
{
	FARPROC proc = GetProcAddress(library(index), name);
	if (!proc) missing(L"no export", name);
	void *address = nullptr;
	static_assert(sizeof(address) == sizeof(proc), "function pointer size");
	std::memcpy(&address, &proc, sizeof(address));
	return address;
}

/** The main window, once the target attached this extension (else null: an offscreen context). */
extern "C" void *gea_d3d12_window() { return g_window; }

/**
 * Before dxInit: DXC and the shader cache as the Node front end sets them
 * (driver.mts), unless the environment already names them. The DLL reads
 * both when the device is made.
 */
extern "C" void gea_d3d12_prepare()
{
	library(0);
	const std::wstring dir = directory();
	defaultEnvironment(L"GEA_D3D12_DXC", L"1");
	defaultEnvironment(L"GEA_D3D12_CACHE", dir + L"\\shader-cache");
}
