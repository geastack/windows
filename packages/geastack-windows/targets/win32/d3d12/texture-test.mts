// Run from the native build folder with Node --experimental-ffi.
// This exercises the device using real output pixels, without a desktop window.
import assert from 'node:assert/strict'
import {dirname,resolve} from 'node:path'
import {getRawPointer,toString} from 'node:ffi'
import {contextSignatures,loadNative} from './native-abi.mts'

// gea-d3d12.dll's exports, bound through the one ABI table in native-abi.mts.
// The argument is the DLL itself or the directory holding it.
const target=resolve(process.argv[2]??'gea-d3d12.dll')
const api=loadNative(target.toLowerCase().endsWith('.dll')?dirname(target):target)
type Name=keyof typeof contextSignatures
type Arg=number|bigint|string|ArrayBufferView
type Call=(...args: Arg[])=>number
function bind(): Record<Name,Call>{
  const out={} as Record<Name,Call>
  for(const fn of Object.keys(contextSignatures) as Name[]){
    out[fn]=(...args)=>{
      const result: unknown=Reflect.apply(api[`dx${fn}`],undefined,args.map(a=>ArrayBuffer.isView(a)?getRawPointer(a):a))
      if(typeof result!=='number')throw TypeError(fn+' returned '+typeof result)
      assert.ok(result,fn+' '+toString(api.dxError()))
      return result
    }
  }
  return out
}
const dx=bind()
const frame=0x8d40,draw=0x8ca9,color0=0x8ce0,depth=0x8d00,complete=0x8cd5,
  tex=0xde1,cube=0x8513,volume=0x806f,array=0x8c1a,rb=0x8d41,
  rgba8=0x8058,rgba=0x1908,u8=0x1401,float=0x1406,f16=0x881a,dep24=0x81a6
const attach=(id: number,mip=0,layer=0)=>dx.Attach(frame,color0,id,mip,layer)
const clear=(mask=0x4100,index=-1,x=0,y=0,w=-1,h=-1)=>dx.Clear(mask,1,0,.501961,1,1,0,index,x,y,w,h)
function pixel(x=0,y=0,type=u8,format=rgba){
  const dst=type===u8?new Uint8Array(4):type===float?new Float32Array(4):new Uint32Array(4)
  dx.ReadPixels(x,y,1,1,format,type,1,dst)
  return Array.from(dst)
}
function drawSample(texture: number,shader: string,stencil?: number){
  dx.BindFramebuffer(frame,0)
  const vs='float4 main(uint id:SV_VertexID):SV_Position { return float4(id==1?3:-1,id==2?3:-1,0,1); }'
  dx.Program(1,vs,shader)
  const state=new Uint32Array(48)
  state[0]=1;state[1]=4;state[2]=3;state[6]=1;state[11]=15
  state[20]=state[21]=8
  if(stencil!=null)state.set([0x202,stencil,255,255,0x1e00,0x1e00,0x1e00],35)
  new Float32Array(state.buffer)[30]=1
  // 32 textures a stage (kStageTextures in native.cpp), the vertex stage's first: this is t0 of the pixel shader.
  const units=new Uint32Array(64)
  units[32]=texture
  dx.Draw(state,0n,0n,0n,0,0n,0,units)
  dx.DeleteProgram(1)
}
dx.Init(0n,8,8,1)
try {
  console.log(toString(api.dxName()))
  assert.equal(dx.CheckFramebuffer(frame),complete)
  clear()
  assert.deepEqual(pixel(),[255,0,128,255])
  dx.Clear(0x4000,0,1,0,1,1,0,-1,1,1,2,2)
  assert.deepEqual(pixel(2,2),[0,255,0,255])
  assert.deepEqual(pixel(2,3),[255,0,128,255])
  const clipped=new Uint8Array(16).fill(255)
  dx.ReadPixels(-1,-1,2,2,rgba,u8,1,clipped)
  assert.deepEqual(Array.from(clipped),[...Array(12).fill(0),255,0,128,255])
  const green=Float32Array.of(0,1,0,0)
  dx.ClearMasked(0x4000,green,float,1,0,-1,0,0,1,1,6,255)
  assert.deepEqual(pixel(),[255,255,0,255])
  assert.deepEqual(pixel(1,0),[255,0,128,255])
  dx.Clear(0x400,0,0,0,0,1,0xa0,-1,0,0,-1,-1)
  dx.ClearMasked(0x400,green,float,1,0x35,-1,0,0,1,1,15,0x0f)
  drawSample(0,'float4 main():SV_Target{return float4(0,0,1,1);}',0xa5)
  assert.deepEqual(pixel(),[0,0,255,255])
  assert.deepEqual(pixel(1,0),[255,0,128,255])
  dx.BindFramebuffer(frame,1)
  assert.notEqual(dx.CheckFramebuffer(frame),complete)
  dx.TexParameter(1,0x2801,0x2703)
  dx.Storage(1,tex,3,rgba8,4,4,1,1)
  dx.Pixels(1,0,0,0,0,4,4,1,rgba,u8,1,new Uint8Array(64).fill(100))
  dx.Pixels(1,0,1,2,0,1,1,1,rgba,u8,1,new Uint8Array(4).fill(164))
  attach(1)
  assert.deepEqual(pixel(1,2),[164,164,164,164])
  assert.deepEqual(pixel(1,1),[100,100,100,100])
  dx.GenerateMipmaps(1)
  attach(1,2)
  assert.deepEqual(pixel(),[104,104,104,104])
  for(const [id,target,layers] of [[2,cube,6],[3,array,3],[4,volume,4]]){
    dx.Storage(id,target,3,f16,4,4,layers,1)
    for(let i=0;i<layers;i++)
      dx.Pixels(id,0,0,0,i,4,4,1,0x1907,float,1,new Float32Array(48).fill(i+.5))
    dx.GenerateMipmaps(id)
    attach(id,2,target===volume?0:layers-1)
    const v=target===volume?2:layers-.5
    assert.deepEqual(pixel(0,0,float),[v,v,v,1])
    attach(id,0,1)
    assert.deepEqual(pixel(2,2,float),[1.5,1.5,1.5,1])
  }
  dx.Storage(5,tex,1,rgba8,4,4,1,1)
  attach(1)
  dx.Attach(frame,color0+1,5,0,0)
  dx.DrawBuffers(2,Uint32Array.of(color0,color0+1))
  clear(0x4000,1)
  dx.ReadBuffer(color0+1)
  assert.deepEqual(pixel(),[255,0,128,255])
  dx.ReadBuffer(color0)
  assert.deepEqual(pixel(),[100,100,100,100])
  dx.DeleteTexture(5)
  dx.DrawBuffers(1,Uint32Array.of(color0))
  const samples=Math.min(4,dx.Samples(rgba8),dx.Samples(dep24))
  assert.ok(samples>=2)
  dx.Storage(6,rb,1,rgba8,4,4,1,samples)
  dx.Storage(7,rb,1,dep24,4,4,1,samples)
  attach(6)
  dx.Attach(frame,depth,7,0,0)
  assert.equal(dx.CheckFramebuffer(frame),complete)
  clear()
  dx.BindFramebuffer(draw,2)
  dx.Storage(8,tex,1,dep24,4,4,1,1)
  dx.Attach(draw,color0,1,0,0)
  dx.Attach(draw,depth,8,0,0)
  dx.Clear(0x4000,0,1,0,1,1,0,-1,0,0,-1,-1)
  dx.BlitScissor(0,0,4,4,0,0,4,4,0x4100,0x2600,1,1,2,2)
  dx.BindFramebuffer(0x8ca8,2)
  assert.deepEqual(pixel(1,1),[255,0,128,255])
  assert.deepEqual(pixel(0,1),[0,255,0,255])
  assert.deepEqual(pixel(1,3),[0,255,0,255])
  dx.BindFramebuffer(0x8ca8,1)
  dx.Blit(0,0,4,4,0,0,4,4,0x4100,0x2600)
  dx.BindFramebuffer(frame,2)
  assert.deepEqual(pixel(),[255,0,128,255])
  dx.Storage(9,tex,1,rgba8,2,2,1,1)
  dx.CopyTexture(9,0,0,0,0,1,1,2,2)
  dx.BindFramebuffer(draw,0)
  dx.Blit(0,0,4,4,8,0,0,8,0x4000,0x2601)
  dx.DeleteTexture(1)
  dx.BindFramebuffer(frame,0)
  assert.deepEqual(pixel(4,4),[255,0,128,255])
  dx.BindFramebuffer(frame,3)
  attach(9)
  assert.deepEqual(pixel(),[255,0,128,255])
  dx.Storage(10,tex,1,0x8d70,2,2,1,1)
  dx.Pixels(10,0,0,0,0,2,2,1,0x8d99,0x1405,1,new Uint32Array(16).fill(0xdeadbeef))
  attach(10)
  assert.deepEqual(pixel(0,0,0x1405,0x8d99),Array(4).fill(0xdeadbeef))
  const large=Uint32Array.of(0xfedcba98,0x87654321,0x7ffffffd,0xc0ffeed5)
  dx.ClearMasked(0x4000,large,0x1405,1,0,0,0,0,-1,-1,15,255)
  assert.deepEqual(pixel(0,0,0x1405,0x8d99),Array.from(large))
  dx.Storage(14,tex,1,0x8d70,4,4,1,1)
  dx.BindFramebuffer(draw,4)
  dx.Attach(draw,color0,14,0,0)
  dx.Blit(0,0,2,2,4,0,0,4,0x4000,0x2600)
  dx.BindFramebuffer(frame,4)
  assert.deepEqual(pixel(3,3,0x1405,0x8d99),Array.from(large))
  dx.DeleteTexture(14)
  dx.DeleteFramebuffer(4)
  dx.BindFramebuffer(frame,3)
  dx.Storage(10,tex,2,0x8c3d,2,2,1,1)
  dx.Pixels(10,0,0,0,0,2,2,1,0x1907,float,1,new Float32Array(12).fill(3.5))
  dx.GenerateMipmaps(10)
  attach(10,1)
  assert.deepEqual(pixel(0,0,float),[3.5,3.5,3.5,1])
  for(let id=1;id<=3;id++)dx.DeleteFramebuffer(id)
  for(let id=2;id<=10;id++)dx.DeleteTexture(id)
  for(const n of [1,samples]){
    dx.BindFramebuffer(frame,1)
    dx.Storage(15,rb,1,0x88f0,8,8,1,n)
    dx.Attach(frame,0x821a,15,0,0)
    dx.Clear(0x500,0,0,0,0,.25,0x69,-1,0,0,-1,-1)
    dx.BindFramebuffer(draw,0)
    dx.Clear(0x4500,1,0,0,1,1,0x33,-1,0,0,-1,-1)
    dx.Blit(0,0,8,8,0,0,8,8,0x100,0x2600)
    const blue='float4 main():SV_Target{return float4(0,0,1,1);}'
    drawSample(0,blue,0x33)
    assert.deepEqual(pixel(),[0,0,255,255])
    dx.BindFramebuffer(0x8ca8,1)
    dx.Blit(0,0,8,8,0,0,8,8,0x400,0x2600)
    drawSample(0,'float4 main():SV_Target{return float4(0,1,0,1);}',0x69)
    assert.deepEqual(pixel(),[0,255,0,255])
    dx.DeleteTexture(15)
    dx.DeleteFramebuffer(1)
  }
  for(const [format,bytes] of [
    [0x83f0,8],[0x83f1,8],[0x83f2,16],[0x83f3,16],
    [0x8c4c,8],[0x8c4d,8],[0x8c4e,16],[0x8c4f,16],
    [0x8dbb,8],[0x8dbc,8],[0x8dbd,16],[0x8dbe,16],
    [0x8e8c,16],[0x8e8d,16],[0x8e8e,16],[0x8e8f,16]
  ]){
    dx.Storage(11,array,4,format,8,8,2,1)
    for(let i=0;i<4;i++){
      const dim=8>>i,length=Math.ceil(dim/4)**2*2*bytes
      dx.Compressed(11,i,0,0,0,dim,dim,2,length,new Uint8Array(length))
    }
    dx.DeleteTexture(11)
  }
  // BC1 opaque red block. The descriptor and resource must both stay
  // alive after deletion until this command list reaches the GPU.
  dx.Storage(12,tex,1,0x83f0,4,4,1,1)
  dx.Compressed(12,0,0,0,0,4,4,1,8,Uint8Array.of(0,248,0,0,0,0,0,0))
  const sample='Texture2D t:register(t0); SamplerState s:register(s0); float4 main():SV_Target{return t.SampleLevel(s,float2(.5,.5),0);}'
  drawSample(12,sample)
  dx.DeleteTexture(12)
  assert.deepEqual(pixel(),[255,0,0,255])
  dx.Storage(13,tex,1,dep24,2,2,1,1)
  dx.Pixels(13,0,0,0,0,2,2,1,0x1902,float,1,new Float32Array(4).fill(.25))
  dx.TexParameter(13,0x884c,0x884e)
  drawSample(13,'Texture2D<float> t:register(t0); SamplerComparisonState s:register(s0); float4 main():SV_Target{return float4(t.SampleCmpLevelZero(s,float2(.5,.5),.2),t.SampleCmpLevelZero(s,float2(.5,.5),.5),0,1);}')
  dx.DeleteTexture(13)
  assert.deepEqual(pixel(),[255,0,0,255])
  for(const [fmt,type] of [[0x88f0,0x84fa],[0x8cad,0x8dad]]){
    const data=type===0x84fa?new Uint32Array(64).fill(0x40000069):
      Uint32Array.from({length:128},(_,i)=>i%2?0x69:0x3e800000)
    dx.Storage(16,tex,1,fmt,8,8,1,1)
    dx.Pixels(16,0,0,0,0,8,8,1,0x84f9,type,1,data)
    drawSample(16,sample)
    assert.deepEqual(pixel(),[64,0,0,255])
    const update=type===0x84fa?Uint32Array.of(0xc00000a7):Uint32Array.of(0x3f400000,0xa7)
    dx.Pixels(16,0,2,1,0,1,1,1,0x84f9,type,1,update)
    drawSample(16,'Texture2D t:register(t0); float4 main(float4 p:SV_Position):SV_Target{return t.Load(int3(int2(p.xy),0));}')
    assert.deepEqual(pixel(2,1),[191,0,0,255])
    assert.deepEqual(pixel(2,2),[64,0,0,255])
    dx.BindFramebuffer(0x8ca8,1)
    dx.Attach(0x8ca8,0x821a,16,0,0)
    dx.Clear(0x400,0,0,0,0,1,0,-1,0,0,-1,-1)
    dx.Blit(0,0,8,8,0,0,8,8,0x400,0x2600)
    drawSample(0,'float4 main():SV_Target{return float4(1,1,0,1);}',0x69)
    assert.deepEqual(pixel(),[255,255,0,255])
    assert.deepEqual(pixel(2,1),[191,0,0,255])
    dx.DeleteTexture(16)
    dx.DeleteFramebuffer(1)
  }
  const luminance: [number,number[]][]=[
    [0x1906,[0,0,0,127]],[0x1909,[127,127,127,255]],[0x190a,[127,127,127,42]]
  ]
  for(const [fmt,expected] of luminance){
    dx.Storage(17,tex,1,fmt,1,1,1,1)
    dx.Pixels(17,0,0,0,0,1,1,1,fmt,u8,1,Uint8Array.of(127,42))
    drawSample(17,sample)
    assert.deepEqual(pixel(),expected)
    dx.DeleteTexture(17)
  }
  for(const signed of [false,true]){
    const formats=signed?[0x8f98,0x8f99,0x8f9a,0x8f9b]:[0x822a,0x822c,0x8054,0x805b]
    for(let i=0;i<4;i++){
      const channels=i+1,source=signed?Int16Array:Uint16Array
      const value=signed?0x4040:0x8080
      dx.TexParameter(18,0x84fe,16)
      dx.Storage(18,tex,2,formats[i],2,2,1,1)
      dx.Pixels(18,0,0,0,0,2,2,1,[0x1903,0x8227,0x1907,rgba][i],signed?0x1402:0x1403,1,new source(4*channels).fill(value))
      dx.GenerateMipmaps(18)
      drawSample(18,sample)
      assert.deepEqual(pixel(),[128,i>0?128:0,i>1?128:0,i>2?128:255])
      dx.DeleteTexture(18)
    }
  }
  // Filter sRGB in linear space (halfway between black and white encodes
  // to approximately 188), then sample with an explicit BASE_LEVEL.
  dx.Storage(19,tex,2,0x8c43,2,2,1,1)
  dx.Pixels(19,0,0,0,0,2,2,1,rgba,u8,1,Uint8Array.of(
    0,0,0,255,255,255,255,255,0,0,0,255,255,255,255,255))
  dx.GenerateMipmaps(19)
  dx.BindFramebuffer(frame,1)
  attach(19,1)
  assert.ok(Math.abs(pixel()[0]-188)<=1)
  dx.TexParameter(19,0x813c,1)
  drawSample(19,sample)
  assert.ok(Math.abs(pixel()[0]-128)<=2)
  dx.DeleteTexture(19)
  // Aligned RGB upload with a short final row, and a padded readback.
  dx.Storage(20,tex,1,rgba8,1,2,1,1)
  dx.Pixels(20,0,0,0,0,1,2,1,0x1907,u8,4,Uint8Array.of(1,2,3,99,4,5,6))
  dx.BindFramebuffer(frame,1)
  attach(20)
  const rows=new Uint8Array(7)
  dx.ReadPixels(0,0,1,2,0x1907,u8,4,rows)
  assert.deepEqual(Array.from(rows),[1,2,3,0,4,5,6])
  dx.DeleteTexture(20)
  dx.DeleteFramebuffer(1)
  // Integer cubemaps use one array slice per face in SM5.1 HLSL.
  for(const signed of [true,false]){
    const sign=signed?-1:1
    const word=(v: number[])=>signed?Int32Array.from(v,x=>sign*x):Uint32Array.from(v,x=>sign*x)
    dx.Storage(21,cube,2,signed?0x8235:0x8236,2,2,6,1)
    dx.Pixels(21,1,0,0,0,1,1,6,0x8d94,signed?0x1404:0x1405,1,word([1,2,3,4,5,6]))
    dx.TexParameter(21,0x813c,1)
    drawSample(21,`Texture2DArray<${signed?'int':'uint'}> t:register(t0);
      float4 main():SV_Target {
        return float4(t.Load(int4(0,0,0,0)),t.Load(int4(0,0,3,0)),t.Load(int4(0,0,5,0)),${sign*255})*${sign}.0/255;
      }`)
    assert.deepEqual(pixel(),[1,4,6,255])
    dx.DeleteTexture(21)
  }
  dx.Present()
  dx.Wait()
  console.log('Passed surface tests, '+samples+'x multisampling')
} finally {dx.Close()}
