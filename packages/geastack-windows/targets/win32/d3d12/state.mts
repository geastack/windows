import type {Buffers} from './buffers.mts'
import type {Driver} from './driver.mts'
import type {Gl,Values} from './gl.mts'
import type {Images} from './images.mts'
import type {Programs} from './programs.mts'

/** EXT_clip_control. */
export interface ClipControl {
  readonly LOWER_LEFT_EXT: 0x8ca1
  readonly UPPER_LEFT_EXT: 0x8ca2
  readonly NEGATIVE_ONE_TO_ONE_EXT: 0x935e
  readonly ZERO_TO_ONE_EXT: 0x935f
  readonly CLIP_ORIGIN_EXT: 0x935c
  readonly CLIP_DEPTH_MODE_EXT: 0x935d
  clipControlEXT(origin: GLenum, depth: GLenum): void
}
export interface DrawStatistics {submissions: number, triangles: number, instances: number}
export interface State {
  readonly s: Uint32Array
  readonly stats: DrawStatistics
  readonly multiDraw: WEBGL_multi_draw
  readonly clipControl: ClipControl
}
type List = Float32List | Int32List | Uint32List
// WEBGL_multi_draw takes typed arrays and arrays; lib.dom.iterable adds any iterable.
type Indices = ArrayLike<number> | Iterable<number>
const isArrayLike = (list: Indices): list is ArrayLike<number> => 'length' in list
const listOf = (list: Indices): ArrayLike<number> => isArrayLike(list) ? list : Array.from(list)

// The array matches Renderer::State in native.cpp. Enum values are passed
// unchanged. Floating point fields share the same 32-bit words.
export function installState(gl: Gl, driver: Driver, programs: Programs, buffers: Buffers, images: Images, values: Values): State {
  const {ptr,api,check}=driver
  const s=new Uint32Array(48), f=new Float32Array(s.buffer)
  const enabled=new Set<number>([gl.DITHER])
  let cull: number=gl.BACK, depth: number=gl.LESS, blend: number=gl.FUNC_ADD, stencil: number=gl.ALWAYS
  let factor=0,units=0
  let clearDepth=1,clearStencil=0
  const clearColor=new Float32Array(4)
  let clipMask=0
  function apply(cap: number){
    const on=enabled.has(cap)
    if(cap>=0x3000&&cap<=0x3007){
      const bit=1<<(cap-0x3000)
      clipMask=on?clipMask|bit:clipMask&~bit
      return
    }
    switch(cap) {
      case gl.CULL_FACE:s[7]=on?cull:0;break
      case gl.DEPTH_TEST:s[9]=on?depth:0;break
      case gl.BLEND:s[12]=on?blend:0;break
      case gl.SCISSOR_TEST:s[22]=+on;break
      case gl.POLYGON_OFFSET_FILL:f[27]=on?factor:0;f[28]=on?units:0;break
      case gl.STENCIL_TEST:s[35]=on?stencil:0;break
      case gl.SAMPLE_ALPHA_TO_COVERAGE:s[42]=+on;break
    }
  }
  gl.enable=cap=>{enabled.add(cap);apply(cap)}
  gl.disable=cap=>{enabled.delete(cap);apply(cap)}
  gl.isEnabled=cap=>enabled.has(cap)
  gl.cullFace=value=>{cull=value;apply(gl.CULL_FACE)}
  let clip=0
  gl.frontFace=v=>{
    values[gl.FRONT_FACE]=v
    // The upper-left origin flips window Y and reverses the signed area
    // test, preserving culling and gl_FrontFacing in logical clip space.
    s[8]=clip&1?(v===gl.CW?gl.CCW:gl.CW):v
  }
  const clipControl: ClipControl={
    LOWER_LEFT_EXT:0x8ca1,UPPER_LEFT_EXT:0x8ca2,
    NEGATIVE_ONE_TO_ONE_EXT:0x935e,ZERO_TO_ONE_EXT:0x935f,
    CLIP_ORIGIN_EXT:0x935c,CLIP_DEPTH_MODE_EXT:0x935d,
    clipControlEXT(origin,depth){
      if((origin!==0x8ca1&&origin!==0x8ca2)||(depth!==0x935e&&depth!==0x935f))throw RangeError('Invalid clip convention')
      clip=(origin===0x8ca2?1:0)|(depth===0x935f?2:0)
      values[0x935c]=origin
      values[0x935d]=depth
      const front=values[gl.FRONT_FACE]
      gl.frontFace(typeof front==='number'?front:gl.CCW)
    }
  }
  values[0x935c]=0x8ca1
  values[0x935d]=0x935e
  gl.depthFunc=v=>{depth=v;apply(gl.DEPTH_TEST)}
  gl.depthMask=v=>{s[10]=+v}
  gl.colorMask=(r,g,b,a)=>{s[11]=(+r)|(+g<<1)|(+b<<2)|(+a<<3)}
  gl.blendEquationSeparate=(rgb,a)=>{blend=rgb;s[13]=a;apply(gl.BLEND)}
  gl.blendEquation=k=>gl.blendEquationSeparate(k,k)
  gl.blendFuncSeparate=(src,dst,srcA,dstA)=>{s[14]=src;s[15]=dst;s[16]=srcA;s[17]=dstA}
  gl.blendFunc=(a,b)=>gl.blendFuncSeparate(a,b,a,b)
  gl.viewport=(x,y,w,h)=>{s[18]=x;s[19]=y;s[20]=w;s[21]=h}
  gl.scissor=(x,y,w,h)=>{s[23]=x;s[24]=y;s[25]=w;s[26]=h}
  gl.polygonOffset=(a,b)=>{factor=a;units=b;apply(gl.POLYGON_OFFSET_FILL)}
  gl.depthRange=(n,z)=>{f[29]=n;f[30]=z}
  gl.blendColor=(r,g,b,a)=>{f[31]=r;f[32]=g;f[33]=b;f[34]=a}
  gl.stencilFunc=(func,ref,mask)=>{stencil=func;s[36]=ref;s[37]=mask;apply(gl.STENCIL_TEST)}
  gl.stencilMask=mask=>{s[38]=mask}
  gl.stencilOp=(fail,depthFail,pass)=>{s[39]=fail;s[40]=depthFail;s[41]=pass}
  gl.lineWidth=v=>{values[gl.LINE_WIDTH]=Math.min(1,Math.max(1,v))}
  gl.frontFace(gl.CCW)
  gl.colorMask(true,true,true,true)
  gl.depthMask(true)
  gl.depthRange(0,1)
  gl.stencilFunc(gl.ALWAYS,0,0xffffffff)
  gl.stencilOp(gl.KEEP,gl.KEEP,gl.KEEP)
  gl.stencilMask(0xffffffff)
  gl.blendEquation(gl.FUNC_ADD)
  gl.blendFunc(gl.ONE,gl.ZERO)
  gl.viewport(0,0,gl.canvas.width,gl.canvas.height)
  gl.scissor(0,0,gl.canvas.width,gl.canvas.height)
  gl.clearColor=(r,g,b,a)=>{clearColor[0]=r;clearColor[1]=g;clearColor[2]=b;clearColor[3]=a}
  gl.clearDepth=z=>{clearDepth=z}
  gl.clearStencil=n=>{clearStencil=n}
  function clear(mask: number,rgba: List,z: number,st: number,index: number,type: number=gl.FLOAT) {
    if(!s[10])mask&=~gl.DEPTH_BUFFER_BIT
    if(!s[11])mask&=~gl.COLOR_BUFFER_BIT
    if(!(s[38]&255))mask&=~gl.STENCIL_BUFFER_BIT
    if(!mask)return
    if((mask&gl.COLOR_BUFFER_BIT&&(s[11]!==15||type!==gl.FLOAT))||
       (mask&gl.STENCIL_BUFFER_BIT&&(s[38]&255)!==255)) {
      const data=type===gl.INT?(rgba instanceof Int32Array?rgba:new Int32Array(rgba)):
        type===gl.UNSIGNED_INT?(rgba instanceof Uint32Array?rgba:new Uint32Array(rgba)):
        rgba instanceof Float32Array?rgba:new Float32Array(rgba)
      if(data.length<4)throw RangeError('Expected four clear values')
      check(api.dxClearMasked(mask,ptr(data),type,z,st>>>0,index,s[23]|0,s[24]|0,
        s[22]?s[25]:-1,s[22]?s[26]:-1,s[11],s[38]))
      return
    }
    check(api.dxClear(mask,rgba[0],rgba[1],rgba[2],rgba[3],z,st>>>0,index,
      s[23]|0,s[24]|0,s[22]?s[25]:-1,s[22]?s[26]:-1))
  }
  gl.clear=mask=>clear(mask,clearColor,clearDepth,clearStencil,-1)
  const clearBuffer=(type: number)=>(kind: GLenum,index: GLint,v: List,off=0)=>{
    if(kind===gl.DEPTH)return clear(gl.DEPTH_BUFFER_BIT,clearColor,v[off],0,-1)
    if(kind===gl.STENCIL)return clear(gl.STENCIL_BUFFER_BIT,clearColor,1,v[off],-1)
    clear(gl.COLOR_BUFFER_BIT,off?v.slice(off):v,1,0,index,type)
  }
  gl.clearBufferiv=clearBuffer(gl.INT)
  gl.clearBufferuiv=clearBuffer(gl.UNSIGNED_INT)
  gl.clearBufferfv=clearBuffer(gl.FLOAT)
  gl.clearBufferfi=(kind,index,z,st)=>clear(gl.DEPTH_BUFFER_BIT|gl.STENCIL_BUFFER_BIT,clearColor,z,st,index)
  gl.blitFramebuffer=(x0,y0,x1,y1,a0,b0,a1,b1,mask,filter)=>{
    check(s[22]?api.dxBlitScissor(x0,y0,x1,y1,a0,b0,a1,b1,mask,filter,s[23]|0,s[24]|0,s[25],s[26]):
      api.dxBlit(x0,y0,x1,y1,a0,b0,a1,b1,mask,filter))
  }
  const statePtr=ptr(s),defaultPtr=ptr(buffers.defaults),texPtr=ptr(programs.slots)
  const stats: DrawStatistics={submissions:0,triangles:0,instances:0}
  function draw(mode: number,count: number,first: number,type: number,n: number,drawID=0) {
    if(!count||!n||!s[20]||!s[21])return
    const p=programs.prepare(images.units,buffers.groups,buffers.resolveRead)
    s[0]=p.id
    buffers.topology(s,mode,count,first,type)
    if(p.firstVertexOffset!==undefined)p.i[p.firstVertexOffset/4]=s[4]?0:s[3]
    if(p.drawIDOffset!==undefined)p.i[p.drawIDOffset/4]=drawID
    p.ui[p.clipOffset/4]=clip|(clipMask<<8)
    s[6]=n
    check(api.dxDraw(statePtr,buffers.array.pointer,defaultPtr,p.pointer,p.byteLength,p.pointer,p.byteLength,texPtr))
    stats.submissions++
    stats.instances+=n
    if(mode===gl.TRIANGLES)stats.triangles+=count*n/3
    if(mode===gl.TRIANGLE_STRIP||mode===gl.TRIANGLE_FAN)stats.triangles+=Math.max(0,count-2)*n
  }
  gl.drawArrays=(mode,first,count)=>draw(mode,count,first,0,1)
  gl.drawArraysInstanced=(mode,first,count,n)=>draw(mode,count,first,0,n)
  gl.drawElements=(mode,count,type,off)=>draw(mode,count,off,type,1)
  gl.drawElementsInstanced=(mode,count,type,off,n)=>draw(mode,count,off,type,n)
  // Counts and offsets are expressed exactly as in the corresponding
  // single draw. A zero-count command still consumes a draw ID.
  function multi(mode: number,startList: Indices,so: number,countList: Indices,co: number,type: number,instanceList: Indices|null,io: number,n: number) {
    if(!Number.isInteger(n)||n<0)throw RangeError('Invalid draw count')
    const starts=listOf(startList),counts=listOf(countList),instances=instanceList&&listOf(instanceList)
    const lists: [ArrayLike<number>,number][]=[[starts,so],[counts,co],...(instances?[[instances,io] as [ArrayLike<number>,number]]:[])]
    for(const [list,offset] of lists){
      if(!Number.isInteger(offset)||offset<0||offset+n>list.length)throw RangeError('Invalid multi-draw range')
      for(let i=0;i<n;i++)if(list[offset+i]<0)throw RangeError('Negative multi-draw element')
    }
    for(let i=0;i<n;i++)draw(mode,counts[co+i],starts[so+i],type,instances?instances[io+i]:1,i)
  }
  const multiDraw: WEBGL_multi_draw={
    multiDrawArraysWEBGL:(m,s,so,c,co,n)=>multi(m,s,so,c,co,0,null,0,n),
    multiDrawElementsWEBGL:(m,c,co,t,s,so,n)=>multi(m,s,so,c,co,t,null,0,n),
    multiDrawArraysInstancedWEBGL:(m,s,so,c,co,b,bo,n)=>multi(m,s,so,c,co,0,b,bo,n),
    multiDrawElementsInstancedWEBGL:(m,c,co,t,s,so,b,bo,n)=>multi(m,s,so,c,co,t,b,bo,n)
  }
  return {s,stats,multiDraw,clipControl}
}
