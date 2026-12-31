// node --experimental-ffi desktop/d3d12/shader-test.mts <DLL directory> [captures.json ...]
// Each optional capture is a JSON array of {vs, fs} GLSL ES sources.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {createDriver} from './driver.mts'
import {createD3D12Context} from './context.mts'
import {compileProgram} from './shaders.mts'

const directory=resolve(process.argv[2]||'.')
const options={directory,cacheDirectory:false} as const
const {api,check,name}=createDriver({width:8,height:8},{directory})
let count=0
function compile(vs: string,fs: string,bindings: Record<string,number>={}){
  const r=compileProgram(vs,fs,bindings,options)
  check(r.gs?api.dxPointProgram(1,r.vs,r.ps,r.gs):api.dxProgram(1,r.vs,r.ps))
  check(api.dxDeleteProgram(1))
  count++
  return r
}
const prefix='#version 300 es\nprecision highp float;\n'
const vertex=prefix+'in vec4 position; void main(){gl_Position=position;}'
const fragment=prefix+'out vec4 col;\n'
function found<X>(x: X|undefined): X{
  if(x===undefined)throw assert.fail('not found')
  return x
}

try{
  const a=compile(prefix+`
    layout(location=4) in vec3 position;
    in mat4 instanceMatrix;
    uniform sampler2D maps[2];
    out vec4 ignored; out vec2 uv; flat out int instance;
    void main(){
      instance=gl_InstanceID; uv=position.xy; ignored=vec4(0.);
      gl_Position=instanceMatrix*vec4(position,1.)*texture(maps[0],uv);
    }`,fragment+`
    uniform sampler2D maps[2], detail;
    flat in int instance; in vec2 uv;
    void main(){col=texture(detail,uv)+texture(maps[1],uv)*float(instance);}`,{position:0})
  assert.equal(found(a.attributes.find(u=>u.name==='instanceMatrix')).location,0)
  assert.equal(found(a.attributes.find(u=>u.name==='position')).location,4)
  const maps=found(a.uniforms.find(u=>u.name==='maps[0]'))
  assert.equal(maps.size,2)
  assert.equal(maps.vsSlot,0)
  assert.ok(maps.psSlot>=0)
  const detail=found(a.uniforms.find(u=>u.name==='detail'))
  assert.ok(detail.psSlot<maps.psSlot||detail.psSlot>=maps.psSlot+maps.size)
  assert.match(a.vs,/SV_InstanceID/i)
  assert.match(a.vs,/gl_Position\.y = -/)
  assert.match(a.vs,/gl_Position\.z = .*0\.5/)

  const b=compile(prefix+`
    layout(std140) uniform View { mat4 projection; vec4 factor; };
    uniform mat4 world; in vec4 position;
    void main(){gl_Position=projection*world*position*factor;}`,fragment+`
    layout(std140) uniform View { mat4 projection; vec4 factor; };
    layout(std140) uniform Extras { vec3 x; mat3 y; } more;
    uniform float intensity;
    void main(){col=vec4(more.y*more.x,intensity)*factor;}`)
  assert.deepEqual(b.blocks,[
    {name:'View',offset:80,byteLength:80},
    {name:'Extras',offset:160,byteLength:64}
  ])
  assert.equal(b.clipOffset,224)
  assert.equal(b.byteLength,b.clipOffset+16)
  assert.equal(found(b.uniforms.find(u=>u.name==='intensity')).offset,64)
  for(const stage of [b.vs,b.ps]){
    assert.equal(stage.match(/cbuffer /g)?.length,1)
    assert.match(stage,/register\(b0, space0\)/)
    assert.match(stage,/packoffset\(c9\)/)
  }
  assert.match(b.ps,/packoffset\(c11\)/)

  const c=compile(vertex,fragment+`
    struct Light { float strength; vec3 color; float radius; };
    uniform Light lights[2]; uniform float unused;
    void main(){col=vec4(lights[1].color,1.);}`)
  assert.equal(found(c.uniforms.find(u=>u.name==='lights[1].color')).offset,36)
  assert.ok(!c.uniforms.some(u=>u.name==='unused'))
  const d=compile(vertex,fragment+`
    struct Layer { sampler2D image; vec3 color; }; uniform Layer layer;
    void main(){col=texture(layer.image,gl_FragCoord.xy)*vec4(layer.color,1.);}`)
  assert.deepEqual(d.uniforms.map(u=>u.name).sort(),['layer.color','layer.image'])

  const point=compile(prefix+'in vec4 p; void main(){gl_Position=p; gl_PointSize=8.;}',
    fragment+'void main(){col=vec4(gl_PointCoord,0.,1.);}')
  assert.match(point.gs??'',/TriangleStream/)
  assert.match(point.gs??'',/register\(b1\)/)
  assert.match(point.ps,/geaPointCoord/)

  const mrt=compile(vertex,prefix+`
    layout(location=0) out vec4 color;
    layout(location=1) out vec4 normal;
    uniform highp sampler2DShadow shadowMap;
    void main(){
      gl_FragDepth=gl_FragCoord.z;
      color=vec4(texture(shadowMap,gl_FragCoord.xyz));
      normal=vec4(dFdx(gl_FragCoord.xyz),gl_FrontFacing?1.:0.);
    }`)
  assert.match(mrt.ps,/SV_Target1/i)
  assert.match(mrt.ps,/SV_Depth/i)
  assert.match(mrt.ps,/SamplerComparisonState/)
  const raw=compile(
    'attribute vec3 p; varying vec2 uv; void main(){uv=p.xy;gl_Position=vec4(p,1.);}',
    '#version 100\nprecision highp float; varying vec2 uv; uniform sampler2D tex; void main(){gl_FragColor=texture2D(tex,uv);}')
  assert.equal(raw.attributes[0].name,'p')
  assert.equal(raw.uniforms[0].psSlot,0)
  assert.throws(()=>compileProgram(vertex,fragment+'void main(){col=missing;}',{},options),/fragment:.*ERROR/)
  for(const path of process.argv.slice(3)){
    const captures: {vs: string,fs: string}[]=JSON.parse(readFileSync(path,'utf8'))
    for(const [i,p] of captures.entries()){
      try {compile(p.vs,p.fs,{position:0})}
      catch(e){throw Error(path+' shader '+i+': '+(e instanceof Error?e.message:String(e)),{cause:e})}
    }
  }
}finally{
  check(api.dxClose())
}

const context=(multiDraw: boolean)=>createD3D12Context({width:8,height:8},{directory,strict:true,cacheDirectory:false,multiDraw})
let gl=context(false)
const fullScreen='void main(){gl_Position=vec4(gl_VertexID==1?3.:-1.,gl_VertexID==2?3.:-1.,0.,1.);}'
function program(fs: string,vs=fullScreen){
  const p=gl.createProgram()
  const stages: [number,string][]=[[gl.VERTEX_SHADER,vs],[gl.FRAGMENT_SHADER,fs]]
  for(const [stage,text] of stages){
    const s=gl.createShader(stage)
    assert.ok(s)
    gl.shaderSource(s,prefix+text)
    gl.compileShader(s)
    gl.attachShader(p,s)
  }
  gl.linkProgram(p)
  gl.useProgram(p)
  return p
}
function pixel(x=4,y=4){
  const p=new Uint8Array(4)
  gl.readPixels(x,y,1,1,gl.RGBA,gl.UNSIGNED_BYTE,p)
  return [...p]
}
function texture(program: WebGLProgram,id: number,name: string,target: number=gl.TEXTURE_2D){
  gl.activeTexture(gl.TEXTURE0+id)
  gl.bindTexture(target,gl.createTexture())
  gl.texParameteri(target,gl.TEXTURE_MIN_FILTER,gl.NEAREST)
  gl.texParameteri(target,gl.TEXTURE_MAG_FILTER,gl.NEAREST)
  gl.uniform1i(gl.getUniformLocation(program,name),id)
}
function unorm(actual: number[],expected: number[]){
  // RGBA8 conversion can round either way at an exact half-way point.
  assert.ok(actual.every((x,i)=>Math.abs(x-expected[i])<=1),actual+' vs '+expected)
}
try{
  assert.equal(gl.getExtension('WEBGL_multi_draw'),null)
  // Same conditional as Three's batching_pars_vertex.
  const fallback=program('out vec4 c;void main(){c=vec4(1.);}',`
    #if !defined(GL_ANGLE_multi_draw)
    #define gl_DrawID _gl_DrawID
    uniform int _gl_DrawID;
    #endif
    void main(){gl_Position=vec4(float(gl_DrawID));}`)
  assert.ok(gl.getUniformLocation(fallback,'_gl_DrawID'))
}finally{gl.close()}

gl=context(true)
try{
  // Exercise packed HLSL structs with std140 source offsets and strides.
  const blocks=program(`
    struct Light { float strength; vec3 color; };
    layout(std140) uniform Lights { Light light[2]; };
    layout(std140) uniform Extras { float weight; vec3 tint; } extras[2];
    out vec4 col;
    void main(){
      col=vec4(light[0].strength*light[1].color+extras[0].weight*extras[1].tint,1.);
    }`)
  function block(name: string,binding: number,data: number[]){
    gl.uniformBlockBinding(blocks,gl.getUniformBlockIndex(blocks,name),binding)
    gl.bindBufferBase(gl.UNIFORM_BUFFER,binding,gl.createBuffer())
    gl.bufferData(gl.UNIFORM_BUFFER,new Float32Array(data),gl.STATIC_DRAW)
  }
  block('Lights',1,[1,0,0,0,0,0,0,0, 0,0,0,0,1,0,0,0])
  block('Extras[0]',2,[128/255,0,0,0,0,0,0,0])
  block('Extras[1]',3,[0,0,0,0,0,1,0,0])

  gl.viewport(0,0,8,8)
  const draw=()=>gl.drawArrays(gl.TRIANGLES,0,3)
  draw()
  assert.deepEqual(pixel(),[255,128,0,255])

  // Nonzero first, instance number, winding, clip Z and reciprocal W.
  program(`
    flat in int id; out vec4 col;
    void main(){col=vec4(gl_FragCoord.xy/8.,gl_FragCoord.z,gl_FrontFacing&&id==1?gl_FragCoord.w:0.);}`,
    `flat out int id;void main(){id=gl_InstanceID;gl_Position=vec4(gl_VertexID==4?6.:-2.,gl_VertexID==5?6.:-2.,-1.,2.);}`)
  gl.drawArraysInstanced(gl.TRIANGLES,3,3,2)
  unorm(pixel(1,2),[48,80,64,128])
  gl.frontFace(gl.CW)
  gl.drawArraysInstanced(gl.TRIANGLES,3,3,2)
  unorm(pixel(5,6),[175,207,64,0])
  gl.frontFace(gl.CCW)

  const ids=program(`
    uniform int _gl_DrawID;
    out vec4 col;
    void main(){col=vec4(_gl_DrawID==0?1.:0.,_gl_DrawID==1?1.:0.,0.,1.);}`,
    `uniform int _gl_DrawID;
    void main(){
      int v=gl_VertexID-3-_gl_DrawID*3;
      gl_Position=vec4(v==1?3.:-1.,v==2?3.:-1.,0.,1.);
    }`)
  const drawID=gl.getUniformLocation(ids,'_gl_DrawID')
  gl.enable(gl.SCISSOR_TEST)
  for(let i=0;i<2;i++){
    gl.uniform1i(drawID,i)
    gl.scissor(4*i,0,4,8)
    gl.drawArrays(gl.TRIANGLES,3+i*3,3)
  }
  gl.disable(gl.SCISSOR_TEST)
  assert.deepEqual(pixel(1,1),[255,0,0,255])
  assert.deepEqual(pixel(6,1),[0,255,0,255])
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,gl.createBuffer())
  type IndexArray=Uint16ArrayConstructor|Uint8ArrayConstructor
  function indices(T: IndexArray){
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,new T([99,3,4,5,6,7,8]),gl.STATIC_DRAW)
  }
  const indexTypes: [IndexArray,number][]=[[Uint16Array,gl.UNSIGNED_SHORT],[Uint8Array,gl.UNSIGNED_BYTE]]
  for(const [T,type] of indexTypes){
    indices(T)
    for(let i=0;i<2;i++){
      gl.uniform1i(drawID,i)
      gl.drawElements(gl.TRIANGLES,3,type,(1+3*i)*T.BYTES_PER_ELEMENT)
      assert.deepEqual(pixel(),i?[0,255,0,255]:[255,0,0,255])
    }
  }
  gl.uniform1i(drawID,0)
  gl.drawArrays(gl.TRIANGLE_FAN,3,3)
  assert.deepEqual(pixel(),[255,0,0,255])
  program('out vec4 col;void main(){col=vec4(0.,0.,1.,1.);}',`
    void main(){
      int id=gl_VertexID;
      gl_Position=vec4(id==4||id==5?.625:-.625,id==5||id==6?.625:-.625,0.,1.);
    }`)
  for(const indexed of [false,true]){
    gl.clearColor(0,0,0,1)
    gl.clear(gl.COLOR_BUFFER_BIT)
    if(indexed)gl.drawElements(gl.LINE_LOOP,4,gl.UNSIGNED_BYTE,1)
    else gl.drawArrays(gl.LINE_LOOP,3,4)
    assert.deepEqual(pixel(1,3),[0,0,255,255])
    assert.deepEqual(pixel(6,3),[0,0,255,255])
  }

  const ext=gl.getExtension('WEBGL_multi_draw')
  assert.ok(ext)
  const enabled='#extension GL_ANGLE_multi_draw : require\n'
  const native=program(enabled+`
    flat in int id; out vec4 col;
    void main(){
      if(int(gl_FragCoord.x/4.)!=id)discard;
      col=vec4(id==0?1.:0.,gl_DrawID==1?1.:0.,0.,1.);
    }`,enabled+`
    flat out int id; void main(){
      id=gl_DrawID;
      int v=gl_VertexID-3-id*3;
      gl_Position=vec4(v==1?3.:-1.,v==2?3.:-1.,0.,1.);
    }`)
  assert.equal(gl.getProgramParameter(native,gl.ACTIVE_UNIFORMS),0)
  const starts=Int32Array.of(0,3,6),sizes=Int32Array.of(3,3),repeats=Int32Array.of(1,1)
  for(const indexed of [false,true])for(const instanced of [false,true]){
    gl.clear(gl.COLOR_BUFFER_BIT)
    if(indexed){
      const offsets=Int32Array.of(1,4)
      if(instanced)ext.multiDrawElementsInstancedWEBGL(gl.TRIANGLES,sizes,0,gl.UNSIGNED_BYTE,offsets,0,repeats,0,2)
      else ext.multiDrawElementsWEBGL(gl.TRIANGLES,sizes,0,gl.UNSIGNED_BYTE,offsets,0,2)
    }else if(instanced)ext.multiDrawArraysInstancedWEBGL(gl.TRIANGLES,starts,1,sizes,0,repeats,0,2)
    else ext.multiDrawArraysWEBGL(gl.TRIANGLES,starts,1,sizes,0,2)
    assert.deepEqual(pixel(1,1),[255,0,0,255])
    assert.deepEqual(pixel(6,1),[0,255,0,255])
  }
  gl.clear(gl.COLOR_BUFFER_BIT)
  gl.drawArrays(gl.TRIANGLES,3,3)
  assert.deepEqual(pixel(1,1),[255,0,0,255])
  assert.deepEqual(pixel(6,1),[0,0,0,255])

  const p=program(`
    uniform highp usampler2D maps[2];
    uniform highp isampler2D tint;
    uint fetchTex(highp usampler2D tex,vec2 uv){return texture(tex,uv).r;}
    out vec4 col;
    void main(){
      vec2 uv=vec2(-.2,.5);
      col=vec4(float(fetchTex(maps[0],uv)),float(texture(maps[1],uv).r),
        float(-texture(tint,uv).r),float(textureOffset(maps[0],uv,ivec2(1,0)).r))/255.;
    }`)
  for(let i=0;i<3;i++){
    texture(p,i,i===2?'tint':'maps['+i+']')
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,[gl.REPEAT,gl.CLAMP_TO_EDGE,gl.MIRRORED_REPEAT][i])
    gl.texStorage2D(gl.TEXTURE_2D,1,i===2?gl.RGBA8I:gl.RGBA8UI,2,1)
    gl.texSubImage2D(gl.TEXTURE_2D,0,0,0,2,1,gl.RGBA_INTEGER,i===2?gl.BYTE:gl.UNSIGNED_BYTE,
      i===2?Int8Array.of(-15,0,0,0,-22,0,0,0):Uint8Array.of(11+i,0,0,0,99+i,0,0,0))
  }
  draw()
  assert.deepEqual(pixel(),[99,12,15,11])
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.REPEAT)
  draw()
  assert.deepEqual(pixel(),[99,12,22,11])

  const q=program(`
    uniform highp usamplerCube sky;
    uniform highp usampler2DArray arrayMap;
    uniform highp usampler3D volume;
    out vec4 col;
    void main(){
      col=vec4(float(texture(sky,vec3(0.,0.,-1.)).r),float(textureLod(sky,vec3(1.,0.,0.),0.).r),
        float(texture(arrayMap,vec3(.5,.5,34.)).r),float(texture(volume,vec3(.5,.5,1.25)).r))/255.;
    }`)
  texture(q,3,'sky',gl.TEXTURE_CUBE_MAP)
  gl.texStorage2D(gl.TEXTURE_CUBE_MAP,1,gl.RGBA8UI,1,1)
  for(let i=0;i<6;i++)gl.texSubImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X+i,0,0,0,1,1,
    gl.RGBA_INTEGER,gl.UNSIGNED_BYTE,Uint8Array.of(10+i,0,0,0))
  const volumes: [number,number,string][]=[[gl.TEXTURE_2D_ARRAY,4,'arrayMap'],[gl.TEXTURE_3D,5,'volume']]
  for(const [target,slot,name] of volumes){
    texture(q,slot,name,target)
    gl.texStorage3D(target,1,gl.RGBA8UI,1,1,2)
    gl.texSubImage3D(target,0,0,0,0,1,1,2,gl.RGBA_INTEGER,gl.UNSIGNED_BYTE,Uint8Array.of(66,0,0,0,77,0,0,0))
  }
  draw()
  assert.deepEqual(pixel(),[15,10,77,66])

  const mip=program(`
    uniform highp usampler2D tex;
    out vec4 col;
    void main(){col=vec4(float(textureLod(tex,vec2(.5),0.).r),float(textureLod(tex,vec2(.5),8.).r),
      float(textureGrad(tex,vec2(.5),vec2(1.,0.),vec2(0.,1.)).r),255.)/255.;}`)
  texture(mip,6,'tex')
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST_MIPMAP_NEAREST)
  gl.texStorage2D(gl.TEXTURE_2D,2,gl.RGBA8UI,2,2)
  gl.texSubImage2D(gl.TEXTURE_2D,0,0,0,2,2,gl.RGBA_INTEGER,gl.UNSIGNED_BYTE,new Uint8Array(16).fill(28))
  gl.texSubImage2D(gl.TEXTURE_2D,1,0,0,1,1,gl.RGBA_INTEGER,gl.UNSIGNED_BYTE,new Uint8Array(4).fill(121))
  draw()
  assert.deepEqual(pixel(),[28,121,121,255])
  const cmp=program(`uniform highp sampler2DShadow depth;out vec4 col;void main(){
    col=vec4(texture(depth,vec3(.5,.5,.25)),texture(depth,vec3(.5,.5,.9)),0.,1.);}`)
  texture(cmp,7,'depth')
  gl.texStorage2D(gl.TEXTURE_2D,1,gl.DEPTH_COMPONENT32F,1,1)
  gl.texSubImage2D(gl.TEXTURE_2D,0,0,0,1,1,gl.DEPTH_COMPONENT,gl.FLOAT,Float32Array.of(.5))
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_COMPARE_MODE,gl.COMPARE_REF_TO_TEXTURE)
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_COMPARE_FUNC,gl.LEQUAL)
  draw()
  assert.deepEqual(pixel(),[255,0,0,255])
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_COMPARE_FUNC,gl.GEQUAL)
  draw()
  assert.deepEqual(pixel(),[0,255,0,255])
}finally{gl.close()}
console.log(count+' compiled shader pairs and GPU pixel checks passed on '+name)
