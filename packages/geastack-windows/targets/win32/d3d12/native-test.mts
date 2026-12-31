// Run from the build directory with node --experimental-ffi native-test.mts
// or pass the native DLL or its directory. No browser or desktop needed.
// Set GEA_D3D12_DXC=1 with the DXC DLLs beside the renderer, or supply an
// absolute directory with dxcompiler.dll and dxil.dll, to test SM 6.0.
// Direct HLSL fixtures distinguish PSO, FFI and synchronization regressions
// from GLSL translation or scene construction problems.
import assert from 'node:assert/strict'
import {getRawPointer,toString} from 'node:ffi'
import {dirname,join,resolve} from 'node:path'
import {contextSignatures,loadNative} from './native-abi.mts'
import {mkdtempSync,readFileSync,readdirSync,rmdirSync,unlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'

// gea-d3d12.dll's exports, bound through the one ABI table in native-abi.mts.
// The argument is the DLL itself or the directory holding it.
const target=resolve(process.argv[2]??'gea-d3d12.dll')
const api=loadNative(target.toLowerCase().endsWith('.dll')?dirname(target):target)
type Name=keyof typeof contextSignatures
type Arg=number|bigint|string|ArrayBufferView
type Call=(...args: Arg[])=>number
// Checked calls: views pass by address, and a zero result throws the DLL's error.
function bind(): Record<Name,Call>{
  const out={} as Record<Name,Call>
  for(const name of Object.keys(contextSignatures) as Name[]){
    out[name]=(...args)=>{
      const result: unknown=Reflect.apply(api[`dx${name}`],undefined,args.map(arg=>ArrayBuffer.isView(arg)?getRawPointer(arg):arg))
      if(typeof result!=='number')throw TypeError(name+' returned '+typeof result)
      if(!result)throw Error(name+' failed: '+toString(api.dxError()))
      return result
    }
  }
  return out
}
const dx=bind()

const vs=`
  cbuffer World:register(b0){float4 offset;}
  struct V{float4 pos:SV_Position;float4 tint:COLOR0;};
  V main(float2 p:TEXCOORD0,float3 rgb:TEXCOORD2,float a:TEXCOORD3,
         float2 instance:TEXCOORD5,float ignored:TEXCOORD7){
    V o;
    o.pos=float4(p+instance,0,1)+offset;
    o.pos.y=-o.pos.y;
    o.tint=float4(rgb,a);
    return o;
  }`
const ps=`
  cbuffer Color:register(b0){float4 tint;}
  Texture2D<float4> image:register(t2);
  SamplerState texSampler:register(s2);
  float4 main(float4 p:SV_Position,float4 c:COLOR0):SV_Target{
    return image.Sample(texSampler,float2(.5,.5))*c*tint;
  }`
const pointVS='float4 main(float2 p:TEXCOORD0):SV_Position{return float4(p,0,1);}'
const pointGS=`
  cbuffer View:register(b1){float2 viewport;}
  struct V{float4 p:SV_Position;};
  [maxvertexcount(4)]
  void main(point V input[1],inout TriangleStream<V> output){
    for(int i=0;i<4;i++){
      V o=input[0];
      o.p.xy+=float2(i&1?1:-1,i&2?1:-1)*8/viewport;
      output.Append(o);
    }
  }`
const pointPS='float4 main():SV_Target{return float4(1,1,1,1);}'
const u8=0x1401,u16=0x1403,f32=0x1406,rgba=0x1908
const state=new Uint32Array(48),floats=new Float32Array(state.buffer)
const attrs=new Uint32Array(32*8),defaults=new Float32Array(32*4)
const textures=new Int32Array(64)
const world=Float32Array.of(0,0,.4,0)
const tint=Float32Array.of(1,128/255,1,1)
const pixel=(x: number,y: number)=>{
  const value=new Uint8Array(4)
  dx.ReadPixels(x,y,1,1,rgba,u8,1,value)
  return Array.from(value)
}
const clear=()=>dx.Clear(0x4100,0,0,0,1,1,0,-1,0,0,-1,-1)
const draw=()=>dx.Draw(state,attrs,defaults,world,16,tint,16,textures)
const black=[0,0,0,255],red=[255,0,0,255],green=[0,128,0,255]
const sequence=new Uint16Array([3,0,1,2])
const colors=Uint8Array.of(255,0,0,255,0,0,255,0,0)
const add=(id: number,v: ArrayBufferView)=>dx.Buffer(id,v.byteLength,v)

const priorCache=process.env.GEA_D3D12_CACHE
const priorDXC=process.env.GEA_D3D12_DXC
const useDXC=!!priorDXC&&priorDXC!=='0'
const cache=mkdtempSync(join(tmpdir(),'gea-d3d12-test-'))
process.env.GEA_D3D12_CACHE=cache
try{
  dx.Init(0n,64,32,1)
  console.log('Direct3D 12',toString(api.dxName()),toString(api.dxCompiler()))
  assert.equal(toString(api.dxCompiler()),useDXC?'DXC SM6.0':'FXC SM5.1')
  assert.equal(api.dxProgram(1,'syntax error',ps),0)
  assert.ok(toString(api.dxError()).length)
  dx.Program(1,vs,ps)
  assert.equal(api.dxCacheHits(),0)
  const files=readdirSync(cache).filter(file=>file.endsWith(useDXC?'.dxil':'.dxbc')).map(file=>join(cache,file))
  assert.equal(files.length,2)
  dx.Program(1,vs,ps)
  assert.equal(api.dxCacheHits(),2)
  // Corrupt versions, truncated payloads and bad checksums force a clean
  // rebuild of the affected stage, leaving the other shader cacheable.
  const expected=readFileSync(files[0])
  const damages: ((a: Buffer)=>Buffer)[]=[a=>a.subarray(0,20),a=>{a[8]^=1;return a},a=>{a[a.length-1]^=1;return a}]
  for(const damage of damages){
    writeFileSync(files[0],damage(Buffer.from(expected)))
    const hits=api.dxCacheHits()
    dx.Program(1,vs,ps)
    assert.equal(api.dxCacheHits(),hits+1)
    assert.deepEqual(readFileSync(files[0]),expected)
  }
  const hits=api.dxCacheHits()
  dx.Program(1,vs+'\n// distinct source',ps)
  assert.equal(api.dxCacheHits(),hits+1)
  dx.PointProgram(2,pointVS,pointPS,pointGS)
  dx.Storage(1,0x0de1,1,0x8058,1,1,1,1)
  dx.Pixels(1,0,0,0,0,1,1,1,rgba,u8,1,Uint8Array.of(255,255,0,255))
  textures[32+2]=1
  add(1,Float32Array.of(-.46,-.75,.46,-.75,0,.75))
  add(2,sequence)
  add(3,colors)
  add(4,Float32Array.of(-.5,0,.5,0))
  attrs.set([1,2,f32,0,0,0,0,0])
  attrs.set([3,3,u8,1,0,0,0,0],2*8)
  attrs.set([4,2,f32,0,0,0,1,0],5*8)
  defaults[3*4]=1
  state.set([1,4,3,2,2,u16,2,0x405,0x901,0x201,1,15,0,0x8006,1,0,1,0,0,0,64,32])
  floats[30]=1
  clear()
  draw()
  assert.deepEqual(pixel(16,16),red)
  assert.deepEqual(pixel(48,16),red)
  assert.deepEqual(pixel(32,16),black)

  // Depth testing and geometry must survive across a synchronous read.
  dx.SubBuffer(3,0,colors.byteLength,Uint8Array.of(0,255,0,0,255,0,0,255,0))
  world[2]=.7
  draw()
  assert.deepEqual(pixel(16,16),red)
  world[2]=.3
  state.set([1,32,0,32,32],22)
  draw()
  assert.deepEqual(pixel(16,16),red)
  assert.deepEqual(pixel(48,16),green)
  dx.Present()
  const fence=dx.Fence()
  assert.ok([1,2].includes(dx.Complete(fence,0)))
  assert.equal(dx.Complete(fence,1),1)
  assert.ok(Number.isFinite(api.dxGpuMs())&&api.dxGpuMs()>=0)

  // Change the drawing buffer while retaining shader and texture bindings.
  dx.Resize(96,48)
  state.set([96,48,0],20)
  clear()
  draw()
  dx.Flush()
  assert.deepEqual(pixel(24,24),green)
  assert.deepEqual(pixel(72,24),green)
  // Reusing a logical ID must keep old descriptors alive for submitted
  // draws and refresh the currently bound table for subsequent draws.
  clear()
  state.set([1,0,0,48,48],22)
  draw()
  dx.DeleteTexture(1)
  dx.Storage(1,0x0de1,1,0x8058,1,1,1,1)
  dx.Pixels(1,0,0,0,0,1,1,1,rgba,u8,1,Uint8Array.of(255,0,0,255))
  state[23]=48
  draw()
  assert.deepEqual(pixel(24,24),green)
  assert.deepEqual(pixel(72,24),black)
  dx.Pixels(1,0,0,0,0,1,1,1,rgba,u8,1,Uint8Array.of(255,255,0,255))
  state[22]=0
  // This is the non-normalized ushort-to-float layout used by skinned
  // meshes. Changing the range should reuse the same underlying conversion,
  // but replacing source data must invalidate that conversion immediately.
  const joints=new Uint16Array(24)
  for(let i=0;i<6;i++)joints[4*i+(i<3?0:1)]=1
  add(3,joints)
  attrs.set([3,4,u16,0,0,24,0,0],2*8)
  clear()
  draw()
  assert.deepEqual(pixel(24,24),green)
  attrs[2*8+5]=0
  clear()
  draw()
  assert.deepEqual(pixel(24,24),red)
  joints.copyWithin(0,12)
  add(3,joints)
  // The fragment output and submitted buffers stay alive until their last
  // fence, even when the JS resources are deleted before submitting.
  clear()
  draw()
  dx.DeleteTexture(1)
  dx.DeleteProgram(1)
  for(const id of [1,2,3,4])dx.DeleteBuffer(id)
  dx.Present()
  assert.deepEqual(pixel(24,24),green)

  // A geometry shader expands this point to exactly eight physical pixels.
  add(5,Float32Array.of(0,0))
  attrs[0]=5
  state.set([2,0,1,0,0,0,1])
  // GPU profiling is opt-in. A completed command list belongs to the current
  // frame until Present, even when Flush or a fence breaks the submission up.
  assert.equal(api.dxGpuFrames(),0)
  dx.ResetGpuStats()
  clear()
  draw()
  dx.Flush()
  dx.Wait()
  const firstMs=api.dxGpuMs()
  assert.equal(api.dxGpuTotalMs(),0)
  assert.equal(api.dxGpuFrames(),0)
  draw()
  dx.Present()
  dx.Wait()
  assert.equal(api.dxGpuFrames(),1)
  assert.equal(api.dxGpuTotalMs(),firstMs+api.dxGpuMs())
  clear()
  dx.Present()
  dx.ResetGpuStats()
  assert.equal(api.dxGpuFrames(),0)
  assert.equal(api.dxGpuTotalMs(),0)
  for(let i=0;i<5;i++){
    clear()
    if(i%2===0)dx.Flush()
    draw()
    dx.Present()
  }
  dx.Wait()
  assert.equal(api.dxGpuFrames(),5)
  assert.ok(api.dxGpuTotalMs()>0)
  dx.Wait()
  assert.equal(api.dxGpuFrames(),5)
  assert.deepEqual(pixel(48,24),[255,255,255,255])
  assert.deepEqual(pixel(51,24),[255,255,255,255])
  assert.deepEqual(pixel(52,24),black)
  dx.DeleteBuffer(5)
  dx.DeleteProgram(2)
  // One stream can be reinterpreted by a different VAO after the original
  // source view has been overwritten. Check multiple PSOs and a dirty
  // conversion within a single command list before any readback or flush.
  const colorVS=`
    struct Output{float4 p:SV_Position;float4 c:COLOR0;};
    Output main(uint i:SV_VertexID,float4 color:TEXCOORD0) {
      Output o;
      o.p=float4(i==1?3:-1,i==2?3:-1,0,1);
      o.c=abs(color);
      return o;
    }`
  const colorPS='float4 main(float4 p:SV_Position,float4 c:COLOR0):SV_Target{return c;}'
  dx.Program(3,colorVS,colorPS)
  state.set([3,4,3,0,0,0,1,0,0x901,0])
  state.set([1,0,0,32,48],22)
  const shared=new Float32Array(new SharedArrayBuffer(12))
  shared[0]=1
  add(6,shared)
  shared.fill(0)
  attrs.set([6,3,f32,0,0,0,1,0])
  clear()
  draw()
  state[23]=32
  attrs.set([6,3,u8,1,12,0,1,0])
  draw()
  dx.SubBuffer(6,1,2,Uint8Array.of(255,0))
  state[23]=64
  draw()
  assert.deepEqual(pixel(16,24),red)
  assert.deepEqual(pixel(48,24),[0,0,128,255])
  assert.deepEqual(pixel(80,24),[0,255,0,255])
  state[22]=0
  add(6,Uint16Array.of(0x3400,0x3c00,0))
  attrs.set([6,3,0x140b,0,0,0,1,0])
  draw()
  assert.deepEqual(pixel(48,24),[64,255,0,255])
  add(6,Int16Array.of(-32768,0,8192))
  attrs.set([6,3,0x1402,1,0,0,1,0])
  draw()
  assert.deepEqual(pixel(48,24),[255,0,64,255])
  dx.Program(3,colorVS.replace('float4 color','int4 color')
    .replace('abs(color)','float4(all(color==int4(-1,0,0,1))?1:0,0,0,1)'),colorPS)
  add(6,Int8Array.of(-1,0,0))
  attrs.set([6,3,0x1400,0,0,0,1,1])
  draw()
  assert.deepEqual(pixel(48,24),red)
  dx.DeleteBuffer(6)
  dx.DeleteProgram(3)
  // An optional, independent DXR fixture. The farther triangle appears
  // first in the index stream. Closest-hit must therefore return primitive
  // one, while a three-unit shadow ray must hit only the nearer triangle.
  const rayVS=`float4 main(uint i:SV_VertexID):SV_Position{
    return float4(i==1?3:-1,i==2?3:-1,0,1);
  }`
  const rayPS=`
    RaytracingAccelerationStructure geaScene : register(t0, space1);
    Texture2D<float4> baseColor : register(t0, space0);
    cbuffer Params : register(b0) { float4 origin; }
    float4 main():SV_Target {
      RayDesc ray = {origin.xyz, 0.01, float3(0,0,1), 10};
      RayQuery<RAY_FLAG_FORCE_OPAQUE> hit;
      hit.TraceRayInline(geaScene, RAY_FLAG_NONE, 255, ray);
      while(hit.Proceed()) {}
      if(hit.CommittedStatus()!=COMMITTED_TRIANGLE_HIT)return float4(0,0,0,1);
      ray.TMax=3;
      RayQuery<RAY_FLAG_FORCE_OPAQUE | RAY_FLAG_ACCEPT_FIRST_HIT_AND_END_SEARCH> shadow;
      shadow.TraceRayInline(geaScene, RAY_FLAG_NONE, 255, ray);
      while(shadow.Proceed()) {}
      return float4(float(hit.CommittedPrimitiveIndex()+1)/5.0,hit.CommittedRayT()/10.0,
                    shadow.CommittedStatus()==COMMITTED_TRIANGLE_HIT?1:0,baseColor.Load(int3(0,0,0)).a);
    }`
  dx.Program(4,rayVS,'// RaytracingAccelerationStructure\n'+pointPS)
  if(api.dxRaySupport()){
    assert.ok(useDXC)
    assert.throws(()=>dx.Program(4,rayVS,rayPS.replace('t0, space1','t1, space1')),/space1/)
    dx.Program(4,rayVS,rayPS)
    const warm=api.dxCacheHits()
    dx.Program(4,rayVS,rayPS)
    assert.equal(api.dxCacheHits(),warm+2)
    const positions=Float32Array.of(-1,-1,2,1,-1,2,0,1,2,-1,-1,6,1,-1,6,0,1,6)
    const indices=Uint32Array.of(3,4,5,0,1,2)
    dx.RayBuild(1,6,positions,6,indices)
    dx.RayBind(1)
    indices.fill(6)
    assert.throws(()=>dx.RayBuild(1,6,positions,6,indices),/bounds/)
    assert.throws(()=>dx.RayBuild(1,5,positions,0,0n),/triangle list/)
    positions.fill(NaN,0,9)
    assert.throws(()=>dx.RayBuild(1,3,positions,0,0n),/finite/)
    dx.Storage(7,0x0de1,1,0x8058,1,1,1,1)
    dx.Pixels(7,0,0,0,0,1,1,1,rgba,u8,1,Uint8Array.of(0,0,0,207))
    textures.fill(0)
    textures[32]=7
    tint.fill(0)
    state.set([4,4,3,0,0,0,1,0,0x901,0])
    state.set([1,0,0,32,48],22)
    clear()
    draw()
    dx.RayBuild(1,3,positions.subarray(9),0,0n)
    positions.fill(NaN)
    state[23]=32
    draw()
    state[23]=64
    tint[0]=10
    dx.RayBind(0)
    assert.throws(draw,/bound ray scene/)
    dx.RayBind(1)
    assert.throws(()=>dx.RayBind(2),/No such ray scene/)
    draw()
    dx.RayDelete(1)
    dx.DeleteTexture(7)
    assert.throws(draw,/bound ray scene/)
    dx.Present()
    dx.Wait()
    assert.deepEqual(pixel(16,24),[102,51,255,207])
    assert.deepEqual(pixel(48,24),[51,153,0,207])
    assert.deepEqual(pixel(80,24),black)
    console.log('DXR Tier 1.1 nearest-hit, shadow, miss and replacement checks passed')
  }else{
    assert.throws(()=>dx.Program(4,rayVS,rayPS),/Tier 1.1/)
    assert.throws(()=>dx.RayBuild(1,0,0n,0,0n),/unavailable/)
    dx.RayBind(0)
  }
  dx.DeleteProgram(4)
  dx.Close()
  if(useDXC){
    // Missing redistributables must select the fallback and use a separate
    // cache even though the same source is already cached as SM 6.0.
    process.env.GEA_D3D12_DXC=join(cache,'missing')
    dx.Init(0n,16,16,1)
    assert.equal(toString(api.dxCompiler()),'FXC SM5.1')
    dx.Program(1,vs,ps)
    assert.equal(api.dxCacheHits(),0)
    assert.equal(readdirSync(cache).filter(f=>f.endsWith('.dxbc')).length,2)
    dx.Close()
    process.env.GEA_D3D12_DXC=priorDXC
  }
  // A file where a directory is expected disables disk caching without
  // disabling shader compilation.
  process.env.GEA_D3D12_CACHE=files[0]
  dx.Init(0n,16,16,1)
  dx.Program(1,vs,ps)
  dx.Program(1,vs,ps)
  assert.equal(api.dxCacheHits(),0)
  console.log('Direct3D 12 draw tests passed')
}finally{
  dx.Close()
  if(priorCache===undefined)delete process.env.GEA_D3D12_CACHE
  else process.env.GEA_D3D12_CACHE=priorCache
  if(priorDXC===undefined)delete process.env.GEA_D3D12_DXC
  else process.env.GEA_D3D12_DXC=priorDXC
  // Program bytecode and, since the pipeline cache, the pipeline state blobs.
  for(const file of readdirSync(cache))if(/^[0-9a-f]{64}\.(dxbc|dxil|pso)$/.test(file))unlinkSync(join(cache,file))
  rmdirSync(cache)
}
