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

// Seconds since local midnight at a UTC instant. Windows supplies historical
// daylight-saving rules for the named Windows time zone.
export const zonedSeconds: Binding = ['gea_windows_zoned_seconds', [
  '#include <windows.h>',
  '#include <string>',
  '#include <cmath>',
  '#include <string_view>',
  String.raw`inline double gea_windows_zoned_seconds(const std::string& zone, double millis) {
    if (!std::isfinite(millis) || millis < -11644473600000.0 || millis >= 910692730085477.0) return -1;
    wchar_t key[128]{};
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, zone.c_str(), -1, key, 128)) return -1;
    ULARGE_INTEGER ticks{};
    ticks.QuadPart = static_cast<ULONGLONG>(std::floor(millis) + 11644473600000.0) * 10000ULL;
    FILETIME file{ticks.LowPart, ticks.HighPart};
    SYSTEMTIME utc{}, local{};
    if (!FileTimeToSystemTime(&file, &utc)) return -1;
    DYNAMIC_TIME_ZONE_INFORMATION info{};
    for (DWORD i = 0; EnumDynamicTimeZoneInformation(i, &info) == ERROR_SUCCESS; ++i) {
      if (std::wstring_view(info.TimeZoneKeyName) != key) continue;
      if (!SystemTimeToTzSpecificLocalTimeEx(&info, &utc, &local)) return -1;
      return local.wHour * 3600 + local.wMinute * 60 + local.wSecond;
    }
    return -1;
  }`
]]
