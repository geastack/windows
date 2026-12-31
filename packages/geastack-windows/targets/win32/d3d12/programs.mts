import type {Driver} from './driver.mts'
import type {CompiledProgram} from './shaders.mts'
import type {TextureUnit} from './images.mts'
import {GlBuffer,GlLocation,GlProgram,GlShader,own,ownOrNull,type Gl,type Sampler} from './gl.mts'

export type ProgramCompiler = (vs: string, fs: string, bindings: Record<string, number>) => CompiledProgram
export interface Programs {
  readonly current: GlProgram | null
  readonly slots: Int32Array
  readonly debugShaders: {getTranslatedShaderSource(shader: WebGLShader): string}
  /** Resolves samplers and uniform blocks for a draw; returns the current program. */
  prepare(units: TextureUnit[], groups: (GlBuffer | null)[], resolve: (b: GlBuffer) => void): GlProgram
}
type Kind = 'f' | 'i' | 'ui'
type List = Float32List | Int32List | Uint32List

const shaderOf = (s: WebGLShader | null) => own(s, GlShader, 'WebGLShader')
const programOf = (p: WebGLProgram | null) => own(p, GlProgram, 'WebGLProgram')
const messageOf = (error: unknown) => error instanceof Error ? error.message || String(error) : String(error)

// Link the shader pair together so that generated HLSL semantics, std140
// layout, sampler slots and WebGL's active uniform reflection all agree.
export function installPrograms(gl: Gl, driver: Driver, compileProgram: ProgramCompiler): Programs {
  const {api,check}=driver
  let next=1, current: GlProgram|null=null
  const samplerTargets=new Map<number,number>()
  for(const [target,types] of [
    [gl.TEXTURE_2D,['SAMPLER_2D','SAMPLER_2D_SHADOW','INT_SAMPLER_2D','UNSIGNED_INT_SAMPLER_2D']],
    [gl.TEXTURE_CUBE_MAP,['SAMPLER_CUBE','SAMPLER_CUBE_SHADOW','INT_SAMPLER_CUBE','UNSIGNED_INT_SAMPLER_CUBE']],
    [gl.TEXTURE_3D,['SAMPLER_3D','INT_SAMPLER_3D','UNSIGNED_INT_SAMPLER_3D']],
    [gl.TEXTURE_2D_ARRAY,['SAMPLER_2D_ARRAY','SAMPLER_2D_ARRAY_SHADOW','INT_SAMPLER_2D_ARRAY','UNSIGNED_INT_SAMPLER_2D_ARRAY']]
  ] as const) for(const type of types)samplerTargets.set(gl[type],target)

  gl.createShader=type=>new GlShader(type)
  gl.shaderSource=(handle,source)=>{const s=shaderOf(handle);s.source=source;s.compiled=false;s.translated=''}
  gl.getShaderSource=s=>shaderOf(s).source
  gl.compileShader=handle=>{
    // Stage compilation is deferred until both sources and attribute
    // bindings are available. Syntax and compiler diagnostics go to the
    // linked program, as well as both shader logs in case of failure.
    const s=shaderOf(handle)
    s.compiled=!!s.source.trim()
    s.log=s.compiled?'':'Missing shader source'
  }
  gl.deleteShader=handle=>{const s=ownOrNull(handle,GlShader,'WebGLShader');if(s)s.deleted=true}
  gl.getShaderParameter=(handle,p)=>{const s=shaderOf(handle);return p===gl.SHADER_TYPE?s.type:p===gl.DELETE_STATUS?s.deleted:s.compiled}
  gl.getShaderInfoLog=s=>shaderOf(s).log
  gl.createProgram=()=>new GlProgram(next++)
  gl.attachShader=(program,shader)=>{programOf(program).stages.add(shaderOf(shader))}
  gl.detachShader=(program,shader)=>{programOf(program).stages.delete(shaderOf(shader))}
  gl.bindAttribLocation=(program,index,name)=>{programOf(program).bindings[name]=index}
  gl.linkProgram=handle=>{
    const p=programOf(handle)
    const shader=(type: number)=>[...p.stages].find(s=>s.type===type)
    const vert=shader(gl.VERTEX_SHADER),frag=shader(gl.FRAGMENT_SHADER)
    if(p.linked)check(api.dxDeleteProgram(p.id))
    p.linked=false
    p.log=''
    try{
      if(!vert?.compiled||!frag?.compiled)throw Error('Missing compiled vertex or fragment shader')
      const result=compileProgram(vert.source,frag.source,p.bindings)
      if(result.byteLength>65536)throw Error('Program exceeds the D3D12 constant buffer size')
      check(result.gs?api.dxPointProgram(p.id,result.vs,result.ps,result.gs):api.dxProgram(p.id,result.vs,result.ps))
      p.attributes=result.attributes
      p.firstVertexOffset=result.firstVertexOffset
      p.drawIDOffset=result.drawIDOffset
      p.clipOffset=result.clipOffset
      p.uniforms=result.uniforms
      p.blocks=(result.blocks||[]).map(b=>({...b,binding:0}))
      p.byteLength=Math.max(16,result.byteLength)
      const buffer=new ArrayBuffer(p.byteLength)
      p.bytes=new Uint8Array(buffer)
      p.pointer=driver.ptr(p.bytes)
      p.f=new Float32Array(buffer)
      p.i=new Int32Array(buffer)
      p.ui=new Uint32Array(buffer)
      p.locations.clear()
      p.samplers=[]
      for(const u of p.uniforms){
        if(u.blockIndex>=0)continue
        const target=samplerTargets.get(u.type)
        const sampler: Sampler|null=target?{...u,target,units:new Int32Array(u.size)}:null
        if(sampler)p.samplers.push(sampler)
        const array=u.name.endsWith('[0]')
        const name=array?u.name.slice(0,-3):u.name
        const stride=(u.stride??0)/4
        for(let i=0;i<u.size;i++){
          const loc=new GlLocation(p,u,sampler,i,u.offset/4+i*stride,stride)
          if(i===0)p.locations.set(name,loc)
          if(array||u.size>1)p.locations.set(name+'['+i+']',loc)
        }
      }
      p.linked=true
      // WEBGL_debug_shaders: the HLSL passed to DXC or FXC, from the most
      // recent successful link, since translation needs both stages.
      const header='// Direct3D 12 HLSL ('+driver.compiler+')\n'
      vert.translated=header+result.vs+(result.gs?'\n// Point expansion geometry stage\n'+result.gs:'')
      frag.translated=header+result.ps
    }catch(error){
      p.log=messageOf(error)
      for(const s of p.stages){s.log=p.log;s.compiled=false;s.translated=''}
      // Three otherwise continues drawing with an unlinked program.
      if(driver.strict)throw Error('D3D12 shader link failed: '+p.log,{cause:error})
    }
  }
  gl.getProgramInfoLog=p=>programOf(p).log
  gl.getProgramParameter=(handle,k)=>{
    const p=programOf(handle)
    switch(k){
      case gl.LINK_STATUS:case gl.VALIDATE_STATUS:return p.linked
      case gl.DELETE_STATUS:return !!p.deleted
      case gl.ATTACHED_SHADERS:return p.stages.size
      case gl.ACTIVE_ATTRIBUTES:return p.attributes.length
      case gl.ACTIVE_UNIFORMS:return p.uniforms.length
      case gl.ACTIVE_UNIFORM_BLOCKS:return p.blocks.length
      default:throw Error('Unsupported program query '+k)
    }
  }
  gl.getActiveUniform=(p,i)=>programOf(p).uniforms[i]??null
  gl.getActiveAttrib=(p,i)=>programOf(p).attributes[i]??null
  gl.getAttribLocation=(p,name)=>programOf(p).attributes.find(a=>a.name===name)?.location??-1
  gl.getUniformLocation=(p,name)=>programOf(p).locations.get(name)??null
  gl.getUniformBlockIndex=(p,name)=>programOf(p).blocks.findIndex(b=>b.name===name)>>>0
  gl.uniformBlockBinding=(handle,index,binding)=>{const p=programOf(handle);if(p.blocks[index])p.blocks[index].binding=binding}
  gl.useProgram=handle=>{
    const p=ownOrNull(handle,GlProgram,'WebGLProgram')
    if(p&&!p.linked)throw Error(p.log||'Unlinked program')
    current=p
  }
  gl.deleteProgram=handle=>{
    const p=ownOrNull(handle,GlProgram,'WebGLProgram')
    if(!p||p.deleted)return
    if(p.linked)check(api.dxDeleteProgram(p.id))
    p.deleted=true
    if(p===current)current=null
  }

  function upload(handle: WebGLUniformLocation|null,kind: Kind,width: number,src: List,start=0,len=0,matrix=0){
    const loc=ownOrNull(handle,GlLocation,'WebGLUniformLocation')
    if(!loc)return
    const {p,u,sampler,offset,index,stride}=loc
    if(p!==current)throw Error('Uniform location does not belong to active program')
    const length=len||src.length-start
    if(start<0||length<0||start+length>src.length||length%width!==0)throw RangeError('Uniform length for '+u.name)
    // Reflection omits inactive array tails, Three may supply all declared elements.
    const n=Math.min(length/width,u.size-index)
    if(sampler){
      for(let j=0;j<n;j++)sampler.units[index+j]=src[start+j]
      return
    }
    const dst=p[kind]
    const columns=matrix||1,rows=width/columns,step=(u.matrixStride||16)/4
    if(!start&&n*width===src.length&&(!matrix||rows===step)&&(n===1||stride===width)){
      dst.set(src,offset)
    }else{
      for(let j=0;j<n;j++)for(let col=0;col<columns;col++){
        const d=offset+stride*j+step*col
        for(let k=0;k<rows;k++)dst[d+k]=src[start++]
      }
    }
  }
  const scalar=(kind: Kind,n: number)=>(handle: WebGLUniformLocation|null,a: number,b=0,c=0,d=0)=>{
    const loc=ownOrNull(handle,GlLocation,'WebGLUniformLocation')
    if(!loc)return
    if(loc.p!==current)throw Error('Uniform program mismatch')
    if(loc.sampler){loc.sampler.units[loc.index]=a;return}
    const array=current[kind],o=loc.offset
    array[o]=a
    if(n>1)array[o+1]=b
    if(n>2)array[o+2]=c
    if(n>3)array[o+3]=d
  }
  const vector=(kind: Kind,n: number)=>(loc: WebGLUniformLocation|null,v: List,off?: number,len?: number)=>upload(loc,kind,n,v,off,len)
  const matrix=(n: number)=>(loc: WebGLUniformLocation|null,transpose: GLboolean,v: Float32List,off?: number,len?: number)=>{
    if(transpose)throw Error('WebGL matrices require transpose=false')
    upload(loc,'f',n*n,v,off,len,n)
  }
  gl.uniform1f=scalar('f',1);gl.uniform2f=scalar('f',2);gl.uniform3f=scalar('f',3);gl.uniform4f=scalar('f',4)
  gl.uniform1i=scalar('i',1);gl.uniform2i=scalar('i',2);gl.uniform3i=scalar('i',3);gl.uniform4i=scalar('i',4)
  gl.uniform1ui=scalar('ui',1);gl.uniform2ui=scalar('ui',2);gl.uniform3ui=scalar('ui',3);gl.uniform4ui=scalar('ui',4)
  gl.uniform1fv=vector('f',1);gl.uniform2fv=vector('f',2);gl.uniform3fv=vector('f',3);gl.uniform4fv=vector('f',4)
  gl.uniform1iv=vector('i',1);gl.uniform2iv=vector('i',2);gl.uniform3iv=vector('i',3);gl.uniform4iv=vector('i',4)
  gl.uniform1uiv=vector('ui',1);gl.uniform2uiv=vector('ui',2);gl.uniform3uiv=vector('ui',3);gl.uniform4uiv=vector('ui',4)
  gl.uniformMatrix2fv=matrix(2);gl.uniformMatrix3fv=matrix(3);gl.uniformMatrix4fv=matrix(4)
  // 32 textures a stage (gea-d3d12 kStageTextures), the vertex stage's first.
  const slots=new Int32Array(64)
  return {
    get current(){return current},
    slots,
    debugShaders:{getTranslatedShaderSource:s=>ownOrNull(s,GlShader,'WebGLShader')?.translated??''},
    prepare(units,groups,resolve){
      if(!current)throw Error('Draw without a program')
      slots.fill(0)
      for(const sampler of current.samplers){
        for(let j=0;j<sampler.size;j++){
          const texture=units[sampler.units[j]]?.get(sampler.target)
          const id=texture?.allocated?texture.id:0
          if(sampler.samplingOffset!==undefined){
            const dst=current.i,o=sampler.samplingOffset/4+j*4
            dst[o]=texture?.wrapS??gl.REPEAT
            dst[o+1]=texture?.wrapT??gl.REPEAT
            dst[o+2]=texture?.wrapR??gl.REPEAT
            dst[o+3]=texture?.minFilter??gl.NEAREST
          }
          if(sampler.vsSlot>=0)slots[sampler.vsSlot+j]=id
          if(sampler.psSlot>=0)slots[32+sampler.psSlot+j]=id
        }
      }
      for(const block of current.blocks){
        const buffer=groups[block.binding]
        if(buffer?.gpuNewer||buffer?.pendingRead)resolve(buffer)
        if(!buffer?.data||buffer.data.byteLength<block.byteLength)throw Error('Missing uniform block '+block.name)
        current.bytes.set(buffer.data.subarray(0,block.byteLength),block.offset)
        // Nested structs cannot use HLSL packoffset. Patch fields whose
        // SM 5.1 byte offsets differ from the original std140 layout.
        if(block.ranges)for(const {src,dst,size} of block.ranges)
          current.bytes.set(buffer.data.subarray(src,src+size),block.offset+dst)
      }
      return current
    }
  }
}
