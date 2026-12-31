/// <reference types="node" />
import { definition, type Definition } from '../../../../../../core/packages/host/gpu/shader-abi.mts'
export {loadShaderCompiler, type ShaderCompilerApi} from '../../../../../../core/packages/host/gpu/shader-abi.mts'
import {dlopen,type FfiDefinition,type FfiFunctions,type FfiType} from 'node:ffi'
import {existsSync} from 'node:fs'
import {resolve} from 'node:path'
import {codes,contextSignatures,webgpuSignatures,wgslSignatures,shaderCompilerSignatures,type Code} from './native-signatures.mts'

// gea-d3d12.dll's exports bound through node:ffi. The signature tables live in
// native-signatures.mts, which the compiled front end's plugin reads too.
export {contextSignatures,webgpuSignatures,wgslSignatures,shaderCompilerSignatures}
type Signatures = typeof contextSignatures
type WebGPUSignatures = typeof webgpuSignatures
type ContextDefinitions = {readonly [K in keyof Signatures as `dx${K}`]: Definition<Signatures[K]>}
type WebGPUDefinitions = {readonly [K in keyof WebGPUSignatures as `wg${K}`]: Definition<WebGPUSignatures[K]>}
export type NativeApi = FfiFunctions<ContextDefinitions>
export type WebGPUApi = FfiFunctions<WebGPUDefinitions>
type WgslDefinitions = {readonly [K in keyof typeof wgslSignatures as `gea_wgsl_${K}`]: Definition<(typeof wgslSignatures)[K]>}
export type WgslApi = FfiFunctions<WgslDefinitions>
function contextDefinitions(): ContextDefinitions {
  const out: Record<string, FfiDefinition> = {}
  for (const [name, signature] of Object.entries(contextSignatures)) out['dx' + name] = definition(signature)
  return out as ContextDefinitions
}
function webgpuDefinitions(): WebGPUDefinitions {
  const out: Record<string, FfiDefinition> = {}
  for (const [name, signature] of Object.entries(webgpuSignatures)) out['wg' + name] = definition(signature)
  return out as WebGPUDefinitions
}

function wgslDefinitions(): WgslDefinitions {
  const out: Record<string, FfiDefinition> = {}
  for (const [name, signature] of Object.entries(wgslSignatures)) out['gea_wgsl_' + name] = definition(signature)
  return out as WgslDefinitions
}
/** Binds gea-wgsl.dll from a directory, or null when it was not built. */
export function loadWgsl(directory: string): WgslApi | null {
  const path = resolve(directory, 'gea-wgsl.dll')
  if (!existsSync(path)) return null
  return dlopen(path, wgslDefinitions()).functions
}

// One gea-d3d12.dll per process: the WebGL2 and WebGPU front ends share
// its device, queue, swap chain and frame pacing. Each front end binds only
// its own exports.
const contexts = new Map<string, NativeApi>(), webgpus = new Map<string, WebGPUApi>()
export function loadNative(directory: string): NativeApi {
  const path = resolve(directory, 'gea-d3d12.dll')
  let api = contexts.get(path)
  if (!api) contexts.set(path, api = dlopen(path, contextDefinitions()).functions)
  return api
}
export function loadWebGPU(directory: string): WebGPUApi {
  const path = resolve(directory, 'gea-d3d12.dll')
  let api = webgpus.get(path)
  if (!api) webgpus.set(path, api = dlopen(path, webgpuDefinitions()).functions)
  return api
}
