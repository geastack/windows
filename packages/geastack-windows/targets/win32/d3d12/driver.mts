import {getRawPointer,toString} from 'node:ffi'
import {resolve} from 'node:path'
import {loadNative,type NativeApi} from './native-abi.mts'

export type ShaderCompilerChoice = 'auto' | 'fxc' | 'dxc'
export interface DriverOptions {
  directory: string
  hwnd?: bigint
  hidden?: boolean
  strict?: boolean
  cacheDirectory?: string | false
  /** Bound on the cache folder in bytes (GEA_D3D12_CACHE_MAX); the native default is 512 MiB. */
  cacheMaxBytes?: number
  compiler?: ShaderCompilerChoice
  dlss?: boolean
  vsync?: boolean
}
/** The bound gea-d3d12.dll plus the helpers every front-end module uses. */
export interface Driver {
  readonly api: NativeApi
  ptr(view: ArrayBufferView | ArrayBuffer): bigint
  /** Throws the native error message for a zero result. */
  check(result: number): number
  readonly strict: boolean
  readonly compiler: string
  readonly name: string
}

// A process that exits with a renderer open (process.exit, an uncaught error)
// closes it here, so pending pipeline compiles finish and reach the cache.
// The DLL also survives exiting without this (DllMain in native.cpp).
const opened = new Set<NativeApi>()
function closeAtExit(): void {
  for (const api of opened) api.dxCloseAtExit()
  opened.clear()
}

// One command thread owns the immediate context. No WebGL or EGL driver is
// loaded here. Everything past this boundary uses D3D12 objects and queues.
interface Starting {
  api: NativeApi
  check(result: number): number
  flags: number
  /** Puts back the host's environment. */
  restore(): void
}
// The compiler snapshots these at initialization. The host's environment
// comes back before any client code or another worker is started (for
// createDriverAsync, once the native thread has finished initializing).
function start({directory, hidden, cacheDirectory, cacheMaxBytes, compiler = 'auto', dlss = false, vsync = false}: DriverOptions,
  hwnd: bigint): Starting {
  if (!['auto', 'dxc', 'fxc'].includes(compiler)) throw Error('Unknown shader compiler ' + compiler)
  const api = loadNative(directory)
  const check = (result: number): number => {
    if (!result) throw Error('Direct3D 12: ' + toString(api.dxError()))
    return result
  }
  const previous = process.env.GEA_D3D12_CACHE
  const previousDxc = process.env.GEA_D3D12_DXC
  const previousMax = process.env.GEA_D3D12_CACHE_MAX
  const restore = (): void => {
    if (previous === undefined) delete process.env.GEA_D3D12_CACHE
    else process.env.GEA_D3D12_CACHE = previous
    if (previousDxc === undefined) delete process.env.GEA_D3D12_DXC
    else process.env.GEA_D3D12_DXC = previousDxc
    if (previousMax === undefined) delete process.env.GEA_D3D12_CACHE_MAX
    else process.env.GEA_D3D12_CACHE_MAX = previousMax
  }
  if (cacheMaxBytes !== undefined) process.env.GEA_D3D12_CACHE_MAX = String(Math.max(1, Math.floor(cacheMaxBytes)))
  process.env.GEA_D3D12_DXC = compiler === 'fxc' ? '0' : compiler === 'dxc' && previousDxc === '0' ? '1' : previousDxc ?? '1'
  if (cacheDirectory !== undefined) process.env.GEA_D3D12_CACHE = cacheDirectory ? resolve(cacheDirectory) : ''
  const hide = hidden ?? !hwnd
  return {api, check, restore, flags: (hide ? 1 : 0) | (dlss ? 2 : 0) | (vsync ? 4 : 0)}
}
function opening({api, check}: Starting, {strict = false, compiler = 'auto'}: DriverOptions): Driver {
  if (!opened.size) process.once('exit', closeAtExit)
  opened.add(api)
  const actual = toString(api.dxCompiler())
  if (compiler === 'dxc' && !actual.startsWith('DXC')) {
    check(api.dxClose())
    opened.delete(api)
    throw Error('Shader Model 6 needs dxcompiler.dll and dxil.dll plus a compatible GPU')
  }
  return {api, ptr: getRawPointer, check, strict, compiler: actual, name: 'Direct3D 12 (' + toString(api.dxName()) + ')'}
}

export function createDriver(canvas: {width: number, height: number}, options: DriverOptions): Driver {
  const hwnd = options.hwnd ?? 0n
  const starting = start(options, hwnd)
  try {
    starting.check(starting.api.dxInit(hwnd, canvas.width, canvas.height, starting.flags))
  } finally {
    starting.restore()
  }
  return opening(starting, options)
}

/**
 * createDriver without blocking the thread: the device, queue, command
 * contexts, DXC and the caches are made on a native thread (with `webgpu`, the
 * WebGPU layer's descriptor pools and upload pages too); the window's swap
 * chain is made here once that is done, since this thread owns the window.
 * The promise settles from a 2 ms poll.
 */
export function createDriverAsync(canvas: {width: number, height: number}, options: DriverOptions & {webgpu?: boolean}): Promise<Driver> {
  const hwnd = options.hwnd ?? 0n
  let starting: Starting
  try {
    starting = start(options, hwnd)
    if (!starting.api.dxInitAsync(hwnd, canvas.width, canvas.height, starting.flags | (options.webgpu ? 8 : 0))) {
      starting.restore()
      starting.check(0)
    }
  } catch (error) {
    return Promise.reject(error)
  }
  const {api} = starting
  return new Promise((resolve, reject) => {
    const poll = (): void => {
      const state = api.dxInitPoll()
      if (state === 0) {
        setTimeout(poll, 2)
        return
      }
      starting.restore()
      if (state < 0) reject(Error('Direct3D 12: ' + toString(api.dxError())))
      else {
        try {
          resolve(opening(starting, options))
        } catch (error) {
          reject(error)
        }
      }
    }
    setTimeout(poll, 2)
  })
}
