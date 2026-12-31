// WebGL2 transform feedback, RASTERIZER_DISCARD, GPU buffer copies and
// readback. Native stream output lives in feedback.inl.
//
// Varyings resolve against the linked HLSL vertex output signature, so the
// captured layout is exactly what the D3D12 pipeline writes. gl_Position is
// captured from a copy taken before the D3D clip-space fixups.

import type {Buffers} from './buffers.mts'
import type {Driver} from './driver.mts'
import {GlBuffer,GlProgram,own,ownOrNull,type Gl,type Values} from './gl.mts'
import type {Programs} from './programs.mts'
import type {PrimitiveCounter} from './queries.mts'
import type {CompiledProgram} from './shaders.mts'

import {capturePosition, feedbackLayout} from '../../../../../../core/packages/host/gpu/feedback.mts'
export {capturePosition, feedbackLayout}

interface Binding {buffer: GlBuffer, offset: number, size: number}
class GlTransformFeedback {
  readonly bindings: (Binding|null)[]=[]
  active=false
  paused=false
  program: GlProgram|null=null
  mode=0
  count=0
  room: number[]=[]
  deleted=false
}
export interface Feedback {
  readonly primitives: {written: number}
  /** The program compiler reports each linked result here. */
  compiled(result: CompiledProgram): void
}
const messageOf=(error: unknown)=>error instanceof Error?error.message||String(error):String(error)

export function installFeedback(gl: Gl,driver: Driver,buffers: Buffers,programs: Programs,values: Values,queries: PrimitiveCounter|undefined): Feedback{
  const {api,check,ptr}=driver
  const TF=gl.TRANSFORM_FEEDBACK_BUFFER
  const fallback=new GlTransformFeedback()
  let current=fallback,discard=false,lastCompiled: CompiledProgram|null=null
  // TRANSFORM_FEEDBACK_PRIMITIVES_WRITTEN counts whole primitives that fit
  // in every bound range, as stream output stops at the first overflow.
  const primitives={written:0}
  queries?.enable()
  const slots=new Uint32Array(12)
  const vertices=(mode: number)=>mode===gl.POINTS?1:mode===gl.LINES?2:3
  const compatible=new Map<number,number[]>([[gl.POINTS,[gl.POINTS]],[gl.LINES,[gl.LINES,gl.LINE_LOOP,gl.LINE_STRIP]],
    [gl.TRIANGLES,[gl.TRIANGLES,gl.TRIANGLE_STRIP,gl.TRIANGLE_FAN]]])
  const streaming=()=>current.active&&!current.paused
  // Set by compiled() during link, which control flow analysis cannot see.
  const linked=(): CompiledProgram|null=>lastCompiled

  const feedbackOf=(tf: WebGLTransformFeedback|null)=>ownOrNull(tf,GlTransformFeedback,'WebGLTransformFeedback')
  gl.createTransformFeedback=()=>new GlTransformFeedback()
  gl.isTransformFeedback=tf=>tf instanceof GlTransformFeedback&&tf!==fallback&&!tf.deleted
  gl.deleteTransformFeedback=handle=>{
    const tf=feedbackOf(handle)
    if(!tf||tf.deleted)return
    if(tf.active)throw Error('INVALID_OPERATION: deleting an active transform feedback')
    tf.deleted=true
    if(current===tf)current=fallback
  }
  gl.bindTransformFeedback=(target,handle)=>{
    const tf=feedbackOf(handle)
    if(target!==gl.TRANSFORM_FEEDBACK)throw Error('Invalid transform feedback target')
    if(streaming())throw Error('INVALID_OPERATION: transform feedback is active')
    if(tf?.deleted)throw Error('INVALID_OPERATION: deleted transform feedback')
    current=tf??fallback
  }
  const programOf=(p: WebGLProgram|null)=>own(p,GlProgram,'WebGLProgram')
  gl.transformFeedbackVaryings=(p,varyings,mode)=>{
    if(mode!==gl.INTERLEAVED_ATTRIBS&&mode!==gl.SEPARATE_ATTRIBS)throw Error('Invalid transform feedback buffer mode')
    programOf(p).feedbackRequest={varyings:[...varyings],mode}
  }
  gl.getTransformFeedbackVarying=(p,i)=>{
    const v=programOf(p).feedback?.info[i]
    return v?{name:v.name,size:v.size,type:v.type}:null
  }

  // Link applies the varyings requested before it, as in GL.
  const link=gl.linkProgram
  gl.linkProgram=handle=>{
    const p=programOf(handle)
    const request=p.feedbackRequest
    const vert=[...p.stages].find(s=>s.type===gl.VERTEX_SHADER)
    const source=vert?.source??''
    const position=request?.varyings.includes('gl_Position')?vert:undefined
    if(position)position.source=capturePosition(source)
    lastCompiled=null
    try{link(p)}finally{if(position)position.source=source}
    const compiled=linked()
    p.feedback=null
    if(!p.linked||!request?.varyings.length)return
    try{
      if(!compiled)throw Error('Missing linked vertex signature')
      const layout=feedbackLayout(gl,compiled.vs,request.varyings,request.mode)
      check(api.dxProgramFeedback(p.id,layout.layout))
      p.feedback={...layout,mode:request.mode}
    }catch(error){
      p.linked=false
      p.log=messageOf(error)
      if(driver.strict)throw Error('D3D12 transform feedback link failed: '+p.log,{cause:error})
    }
  }
  const programParameter=gl.getProgramParameter
  gl.getProgramParameter=(handle,k)=>{
    const p=programOf(handle)
    if(k===gl.TRANSFORM_FEEDBACK_VARYINGS)return p.feedback?.info.length??0
    if(k===gl.TRANSFORM_FEEDBACK_BUFFER_MODE)return p.feedback?.mode??p.feedbackRequest?.mode??gl.INTERLEAVED_ATTRIBS
    return programParameter(p,k)
  }

  // Indexed bindings belong to the bound transform feedback object.
  const bindBase=gl.bindBufferBase
  gl.bindBufferBase=(target,index,b)=>{
    if(target!==TF)return bindBase(target,index,b)
    gl.bindBufferRange(target,index,b,0,0)
  }
  gl.bindBufferRange=(target,index,handle,offset,size)=>{
    const b=ownOrNull(handle,GlBuffer,'WebGLBuffer')
    if(target!==TF)throw Error('Unsupported indexed buffer range target '+target)
    if(index<0||index>=4)throw RangeError('Transform feedback binding index outside 0-3')
    if(streaming())throw Error('INVALID_OPERATION: transform feedback is active')
    if(offset%4||size%4)throw Error('INVALID_VALUE: transform feedback range must be 4-byte aligned')
    current.bindings[index]=b?{buffer:b,offset,size}:null
    gl.bindBuffer(TF,b)
  }
  gl.beginTransformFeedback=mode=>{
    if(current.active)throw Error('INVALID_OPERATION: transform feedback already active')
    if(!compatible.has(mode))throw Error('INVALID_ENUM: transform feedback primitive mode')
    const p=programs.current
    if(!p?.feedback)throw Error('INVALID_OPERATION: program has no transform feedback varyings')
    const n=p.feedback.strides.length,room: number[]=[]
    slots.fill(0)
    for(let i=0;i<n;i++){
      const binding=current.bindings[i]
      if(!binding?.buffer)throw Error('INVALID_OPERATION: missing transform feedback buffer '+i)
      buffers.ensureGpu(binding.buffer)
      slots[i*3]=binding.buffer.id
      slots[i*3+1]=binding.offset
      slots[i*3+2]=binding.size
      room[i]=binding.size||binding.buffer.size-binding.offset
    }
    check(api.dxBeginFeedback(mode,ptr(slots),n))
    Object.assign(current,{active:true,paused:false,program:p,mode,count:n,room})
    buffers.listStrips=true
  }
  gl.pauseTransformFeedback=()=>{
    if(!current.active||current.paused)throw Error('INVALID_OPERATION: pauseTransformFeedback')
    check(api.dxPauseFeedback(1))
    current.paused=true
    buffers.listStrips=false
  }
  gl.resumeTransformFeedback=()=>{
    if(!current.active||!current.paused)throw Error('INVALID_OPERATION: resumeTransformFeedback')
    if(programs.current!==current.program)throw Error('INVALID_OPERATION: program changed while paused')
    check(api.dxPauseFeedback(0))
    current.paused=false
    buffers.listStrips=true
  }
  gl.endTransformFeedback=()=>{
    if(!current.active)throw Error('INVALID_OPERATION: transform feedback is not active')
    check(api.dxEndFeedback())
    buffers.listStrips=false
    for(let i=0;i<current.count;i++){
      const binding=current.bindings[i]
      if(binding)buffers.gpuWritten(binding.buffer)
    }
    Object.assign(current,{active:false,paused:false,program:null})
  }
  const useProgram=gl.useProgram
  gl.useProgram=p=>{
    if(streaming()&&p!==current.program)throw Error('INVALID_OPERATION: useProgram during transform feedback')
    useProgram(p)
  }

  // Draw validation per the WebGL 2 / ES 3.0 rules for active feedback.
  function record(mode: number,count: number,n: number){
      if(streaming()){
        if(!compatible.get(current.mode)?.includes(mode))throw Error('INVALID_OPERATION: draw mode does not match transform feedback')
        const per=vertices(current.mode)
        const prims=mode===gl.TRIANGLE_STRIP||mode===gl.TRIANGLE_FAN?Math.max(0,count-2):
          mode===gl.LINE_STRIP?Math.max(0,count-1):mode===gl.LINE_LOOP?(count>1?count:0):Math.floor(count/per)
        let fit=prims*n
        const strides=current.program?.feedback?.strides??[]
        for(let i=0;i<strides.length;i++)fit=Math.min(fit,Math.floor(current.room[i]/(strides[i]*per)))
        for(let i=0;i<strides.length;i++)current.room[i]-=fit*strides[i]*per
        primitives.written+=fit
        queries?.reportPrimitivesWritten(fit)
      }
  }
  const drawArrays=gl.drawArrays,drawArraysInstanced=gl.drawArraysInstanced
  gl.drawArrays=(mode,first,count)=>{record(mode,count,1);drawArrays(mode,first,count)}
  gl.drawArraysInstanced=(mode,first,count,n)=>{record(mode,count,n);drawArraysInstanced(mode,first,count,n)}
  const indexed=()=>{
    if(streaming())throw Error('INVALID_OPERATION: indexed draws are not allowed during transform feedback')
  }
  const drawElements=gl.drawElements,drawElementsInstanced=gl.drawElementsInstanced
  gl.drawElements=(mode,count,type,offset)=>{indexed();drawElements(mode,count,type,offset)}
  gl.drawElementsInstanced=(mode,count,type,offset,n)=>{indexed();drawElementsInstanced(mode,count,type,offset,n)}
  if(Object.hasOwn(gl,'drawRangeElements')){
    const drawRangeElements=gl.drawRangeElements
    gl.drawRangeElements=(mode,start,end,count,type,offset)=>{indexed();drawRangeElements(mode,start,end,count,type,offset)}
  }

  // RASTERIZER_DISCARD drops rasterization and Clear/ClearBuffer*.
  const enable=gl.enable,disable=gl.disable
  gl.enable=cap=>{
    if(cap===gl.RASTERIZER_DISCARD&&!discard){check(api.dxRasterizerDiscard(1));discard=true}
    enable(cap)
  }
  gl.disable=cap=>{
    if(cap===gl.RASTERIZER_DISCARD&&discard){check(api.dxRasterizerDiscard(0));discard=false}
    disable(cap)
  }
  const clear=gl.clear,clearBufferfv=gl.clearBufferfv,clearBufferiv=gl.clearBufferiv,clearBufferuiv=gl.clearBufferuiv,clearBufferfi=gl.clearBufferfi
  gl.clear=mask=>{if(!discard)clear(mask)}
  gl.clearBufferfv=(buffer: GLenum,index: GLint,v: Float32List,off?: number)=>{if(!discard)clearBufferfv(buffer,index,v,off)}
  gl.clearBufferiv=(buffer: GLenum,index: GLint,v: Int32List,off?: number)=>{if(!discard)clearBufferiv(buffer,index,v,off)}
  gl.clearBufferuiv=(buffer: GLenum,index: GLint,v: Uint32List,off?: number)=>{if(!discard)clearBufferuiv(buffer,index,v,off)}
  gl.clearBufferfi=(buffer,index,depth,stencil)=>{if(!discard)clearBufferfi(buffer,index,depth,stencil)}

  gl.copyBufferSubData=(readTarget,writeTarget,readOffset,writeOffset,size)=>{
    const src=buffers.buffer(readTarget),dst=buffers.buffer(writeTarget)
    if(!src||!dst)throw Error('INVALID_OPERATION: copyBufferSubData without bound buffers')
    if(readOffset<0||writeOffset<0||size<0||readOffset+size>src.size||writeOffset+size>dst.size)
      throw RangeError('INVALID_VALUE: copyBufferSubData range')
    if(src===dst&&Math.abs(readOffset-writeOffset)<size)throw Error('INVALID_VALUE: overlapping copyBufferSubData')
    if(!size)return
    buffers.copy(src,readOffset,dst,writeOffset,size)
  }

  values[gl.MAX_TRANSFORM_FEEDBACK_INTERLEAVED_COMPONENTS]=64
  values[gl.MAX_TRANSFORM_FEEDBACK_SEPARATE_ATTRIBS]=4
  values[gl.MAX_TRANSFORM_FEEDBACK_SEPARATE_COMPONENTS]=4
  const getParameter=gl.getParameter
  gl.getParameter=k=>{
    switch(k){
      case gl.TRANSFORM_FEEDBACK_BINDING:return current===fallback?null:current
      case gl.TRANSFORM_FEEDBACK_ACTIVE:return current.active
      case gl.TRANSFORM_FEEDBACK_PAUSED:return current.paused
      case gl.TRANSFORM_FEEDBACK_BUFFER_BINDING:return buffers.buffer(TF)??null
      case gl.RASTERIZER_DISCARD:return discard
      default:return getParameter(k)
    }
  }
  const indexedParameter=Object.hasOwn(gl,'getIndexedParameter')?gl.getIndexedParameter:null
  gl.getIndexedParameter=(target,index)=>{
    const binding=current.bindings[index]
    switch(target){
      case gl.TRANSFORM_FEEDBACK_BUFFER_BINDING:return binding?.buffer??null
      case gl.TRANSFORM_FEEDBACK_BUFFER_START:return binding?.offset??0
      case gl.TRANSFORM_FEEDBACK_BUFFER_SIZE:return binding?.size??0
      default:
        if(target===gl.UNIFORM_BUFFER_BINDING)return buffers.groups[index]??null
        if(indexedParameter)return indexedParameter(target,index)
        throw Error('Unsupported indexed parameter '+target)
    }
  }
  return {
    primitives,
    compiled(result){lastCompiled=result}
  }
}
