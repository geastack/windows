// The Win32 target ships this header on its native include path.
type Binding = [symbol: string, preamble: string[]]

function service(symbol: string): Binding {
  return [symbol, ['#include "gea_win32_services.h"']]
}

export const resourceDirectory = service('gea_windows_resource_directory')
export const maxTouchPoints = service('gea_windows_max_touch_points')
export const fontReady = service('gea_windows_font_ready')
export const zonedSeconds = service('gea_windows_zoned_seconds')
