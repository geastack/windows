// Shared Win32 host declarations for native compiler plugins.
type Binding = [symbol: string, preamble: string[]]

// Core's readCacheFile opens the native path with std::fopen. Use the same
// Windows code page, and forward slashes so LoaderUtils can find the base.
export const resourceDirectory: Binding = ['gea_windows_resource_directory', [
  '#include <windows.h>',
  '#include <string>',
  String.raw`inline std::string gea_windows_resource_directory() {
    char path[32768];
    const DWORD count = GetModuleFileNameA(nullptr, path, sizeof(path));
    if (!count || count >= sizeof(path)) return {};
    std::string file(path, count);
    for (char& ch : file) if (ch == '\\') ch = '/';
    const auto slash = file.rfind('/');
    return slash == std::string::npos ? std::string{} : file.substr(0, slash) + "/Resources/Assets/";
  }`
]]
export const maxTouchPoints: Binding = ['gea_windows_max_touch_points', [
  '#include <windows.h>',
  'inline double gea_windows_max_touch_points() { return GetSystemMetrics(SM_MAXIMUMTOUCHES); }'
]]
export const fontReady: Binding = ['gea_windows_font_ready', [
  '#include <graphics/font.h>',
  '#include <string>',
  'inline bool gea_windows_font_ready(const std::string& family){using gea::framework::graphics::FontRegistry; const int id=FontRegistry::familyId(family.c_str()); return id>=0 && FontRegistry::rasterizedFamily(id,20).valid();}'
]]