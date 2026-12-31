/// <reference lib="dom" />
import {toString} from 'node:ffi'
import type {Driver} from './driver.mts'
import {GlTexture} from './gl.mts'
import type {Dlss, DlssFrame, DlssMode, ReflexMarker, ReflexMode} from './dlss-types.mts'
export type * from './dlss-types.mts'

// The extension always exists; support says what the installed libraries
// and GPU can do.
const modes: Record<DlssMode,number>={off:0,performance:1,balanced:2,quality:3,'ultra-performance':4,dlaa:6}
const reflexModes: Record<ReflexMode,number>={off:0,on:1,boost:2}
const markers: readonly ReflexMarker[]=['simulation-start','simulation-end','render-submit-start','render-submit-end','present-start','present-end']
type CameraFrame<T>=Omit<DlssFrame<T>,'color'|'output'>&Partial<Pick<DlssFrame<T>,'color'|'output'>>

/** How a front end lends its textures and clip space to the shared DLSS path. */
export interface DlssBinding<T>{
  live(): void
  /** Native id of a texture in a DLSS role; 0 for an absent optional one. */
  texture(t: T|null|undefined,what: string,optional: boolean): number
  /** Whether the projection maps clip +Y to the first stored row, and depth to 0..1. */
  clip(): {upperLeft: boolean,zeroToOne: boolean}
  evaluate(ids: Int32Array,data: Float32Array): number
  constants(ids: Int32Array,data: Float32Array): number
}

export function createDlss(gl: {isContextLost(): boolean, getParameter(pname: GLenum): unknown},driver: Driver): Dlss{
  const {api,ptr}=driver
  return dlssFrontEnd<WebGLTexture>(driver,{
    live(){if(gl.isContextLost())throw Error('D3D12 context closed')},
    texture(t,what,optional){
      if(optional&&!t)return 0
      if(!(t instanceof GlTexture)||t.deleted)throw TypeError('DLSS '+what+' must be a live texture')
      return t.id
    },
    // EXT_clip_control decides how clip space maps to the stored image.
    clip:()=>({upperLeft:gl.getParameter(0x935c)===0x8ca2,zeroToOne:gl.getParameter(0x935d)===0x935f}),
    evaluate:(ids,data)=>api.dxDlssEvaluate(ptr(ids),ptr(data)),
    constants:(ids,data)=>api.dxDlssConstants(ptr(ids),ptr(data))
  })
}

export function dlssFrontEnd<T>({api,check,ptr}: Pick<Driver,'api'|'check'|'ptr'>,binding: DlssBinding<T>): Dlss<T>{
  let mode: DlssMode='off',denoise=false,renderWidth=0,renderHeight=0
  const ids=new Int32Array(9),data=new Float32Array(80),counters=new Float64Array(2),size=new Uint32Array(2)
  const live=()=>binding.live()
  const modeOf=(name: DlssMode)=>{
    if(!Object.hasOwn(modes,name))throw TypeError('Unknown DLSS mode '+name)
    return modes[name]
  }
  const dimension=(n: number,what: string)=>{
    if(!Number.isInteger(n)||n<1||n>16384)throw RangeError('Invalid '+what)
    return n
  }
  const texture=(t: T|null|undefined,what: string,optional=false)=>binding.texture(t,what,optional)
  const matrix=(m: Float32Array,what: string,offset: number)=>{
    if(!m||m.length!==16)throw TypeError('DLSS '+what+' must be a 16-element matrix')
    data.set(m,offset)
  }
  // Layout read by DlssFrame in dlss.inl.
  function pack(frame: CameraFrame<T>,withColor: boolean){
    ids[0]=withColor?texture(frame.color,'color'):0
    ids[1]=texture(frame.depth,'depth')
    ids[2]=texture(frame.motion,'motion')
    ids[3]=withColor?texture(frame.output,'output'):0
    ids[4]=withColor?texture(frame.exposure,'exposure',true):0
    const surfaces=withColor&&denoise?frame.surfaces:null
    if(withColor&&denoise&&!surfaces)
      throw TypeError('Ray reconstruction is configured: frame.surfaces (diffuseAlbedo, specularAlbedo, normalRoughness) is required')
    ids[5]=surfaces?texture(surfaces.diffuseAlbedo,'diffuseAlbedo'):0
    ids[6]=surfaces?texture(surfaces.specularAlbedo,'specularAlbedo'):0
    ids[7]=surfaces?texture(surfaces.normalRoughness,'normalRoughness'):0
    ids[8]=surfaces?texture(surfaces.specularHitDistance,'specularHitDistance',true):0
    data.fill(0)
    data[0]=dimension(frame.renderWidth,'render width')
    data[1]=dimension(frame.renderHeight,'render height')
    data[2]=frame.jitterX;data[3]=frame.jitterY
    data[4]=frame.near;data[5]=frame.far;data[6]=frame.fov
    data[7]=frame.reset?1:0
    data[8]=frame.preExposure??1
    const clip=binding.clip()
    data[9]=clip.upperLeft?1:0
    data[10]=clip.zeroToOne?1:0
    matrix(frame.projection,'projection',16)
    matrix(frame.view,'view',32)
    matrix(frame.previousProjection,'previousProjection',48)
    matrix(frame.previousView,'previousView',64)
  }
  return {
    get support(){
      live()
      return JSON.parse(toString(api.dxDlssInfo()))
    },
    // Ray reconstruction may want a different render size: this follows the
    // rayReconstruction flag of the last configure().
    renderSize(outputWidth,outputHeight,name){
      live()
      check(api.dxDlssRenderSize(dimension(outputWidth,'output width'),dimension(outputHeight,'output height'),modeOf(name),denoise?1:0,ptr(size)))
      return size[0]&&size[1]?{width:size[0],height:size[1]}:null
    },
    configure({mode:name,outputWidth,outputHeight,hdr=false,rayReconstruction=false}){
      live()
      check(api.dxDlssConfigure(modeOf(name),dimension(outputWidth,'output width'),dimension(outputHeight,'output height'),hdr?1:0,rayReconstruction?1:0))
      mode=name
      denoise=name!=='off'&&!!rayReconstruction
      if(name==='off')renderWidth=renderHeight=0
    },
    evaluate(frame){
      live()
      pack(frame,true)
      check(binding.evaluate(ids,data))
      renderWidth=frame.renderWidth;renderHeight=frame.renderHeight
    },
    frameGeneration({enabled,generatedFrames=1}){
      live()
      if(!Number.isInteger(generatedFrames)||generatedFrames<1)throw RangeError('generatedFrames must be a positive integer')
      check(api.dxDlssFrameGeneration(enabled?1:0,generatedFrames))
    },
    constants(frame){
      live()
      pack(frame,false)
      check(binding.constants(ids,data))
      renderWidth=frame.renderWidth;renderHeight=frame.renderHeight
    },
    markHudless(){
      live()
      check(api.dxDlssHudless())
    },
    reflex(name){
      live()
      if(!Object.hasOwn(reflexModes,name))throw TypeError('Unknown Reflex mode '+name)
      check(api.dxDlssReflex(reflexModes[name]))
    },
    marker(name){
      live()
      const index=markers.indexOf(name)
      if(index<0)throw TypeError('Unknown Reflex marker '+name)
      check(api.dxDlssMarker(index))
    },
    statistics(){
      live()
      check(api.dxDlssStatistics(ptr(counters)))
      return {presentedFrames:counters[0],generatedFrames:counters[1],mode,renderWidth,renderHeight}
    }
  }
}
