/// <reference lib="dom" />
// gea-dlss: the DLSS contract of dlss-types.mts on GPUTextures. The frame's
// textures are lent to the same native DLSS path the WebGL2 context uses
// (webgpu-dlss.inl), so super resolution, ray reconstruction, frame
// generation and Reflex behave identically. WebGPU's clip space puts +Y at
// the first stored row and depth in 0..1; motion is in the texture's own
// UV space (origin top left).
import {getRawPointer, toString} from 'node:ffi'
import {dlssFrontEnd} from './dlss.mts'
import type {Dlss} from './dlss-types.mts'
import type {NativeApi, WebGPUApi} from './native-abi.mts'
import {D3D12Texture, type D3D12Device} from './webgpu-device.mts'
import type * as W from './webgpu-types.mts'

export function createWebGPUDlss(context: NativeApi, api: WebGPUApi, device: D3D12Device): Dlss<W.GPUTexture> {
  const check = (result: number): number => {
    if (!result) throw Error('Direct3D 12: ' + toString(context.dxError()))
    return result
  }
  return dlssFrontEnd<W.GPUTexture>({api: context, check, ptr: getRawPointer}, {
    live() {
      if (device.destroyed) throw Error('The GPUDevice was destroyed')
    },
    texture(t, what, optional) {
      if (optional && !t) return 0
      if (!(t instanceof D3D12Texture) || t.device !== device || !t.valid || t.destroyed)
        throw TypeError('DLSS ' + what + ' must be a live GPUTexture of this device')
      if (t.dimension !== '2d' || t.depthOrArrayLayers !== 1 || t.sampleCount !== 1)
        throw TypeError('DLSS ' + what + ' must be a single-sampled 2D texture with one layer')
      return t.id
    },
    clip: () => ({upperLeft: true, zeroToOne: true}),
    evaluate: (ids, data) => api.wgDlssEvaluate(ids, data),
    constants: (ids, data) => api.wgDlssConstants(ids, data)
  })
}
