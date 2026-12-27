// Win32 host preambles for engines that render interleaved stereo PCM.
// The existing Gea XAudio2 host owns all voices, buffering and device callbacks.
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

function audioHeader(): string {
  const local = fileURLToPath(new URL('../../../../native-webgl-angle/native/audio_uwp.h', import.meta.url))
  const header = existsSync(local) ? local : createRequire(import.meta.url).resolve('@geastack/native-webgl-angle/native/audio_uwp.h')
  return '#include ' + JSON.stringify(header.replaceAll('\\', '/'))
}

function hostHeader(name: string): string {
  const header = fileURLToPath(new URL('../targets/win32/include/' + name, import.meta.url))
  return '#include ' + JSON.stringify(header.replaceAll('\\', '/'))
}

export const includes = hostHeader('gea_windows_audio.h')
export const master = hostHeader('gea_windows_audio_output.h')
export const decoder = hostHeader('gea_windows_audio_decoder.h')

export function stereoOutput(): string[] {
  return [includes, audioHeader(), master]
}
