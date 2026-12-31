import {dataView,type BinarySource,type Buffers} from './buffers.mts'
import type {Driver} from './driver.mts'
import {GlFramebuffer,GlImage,GlRenderbuffer,GlTexture,numberValue,ownOrNull,type Gl,type GlConstants,type SamplerKey,type Values} from './gl.mts'

const channelCount = new Map([
  [0x1902,1], [0x1903,1], [0x1906,1], [0x1909,1], [0x190a,2], [0x8227,2],
  [0x1907,3], [0x1908,4], [0x8d94,1], [0x8228,2], [0x8d98,3], [0x8d99,4], [0x84f9,1]
])
export function pixelBytes(format: number, type: number) {
  switch (type) {
    case 0x8033:case 0x8034:case 0x8363:return 2
    case 0x8368:case 0x8c3b:case 0x8c3e:case 0x84fa:return 4
    case 0x8dad:return 8
  }
  const n = channelCount.get(format)
  if (!n) throw RangeError('Unsupported pixel format 0x'+format.toString(16))
  switch (type) {
    case 0x1400:case 0x1401:return n
    case 0x1402:case 0x1403:case 0x140b:return n*2
    case 0x1404:case 0x1405:case 0x1406:return n*4
    default:throw RangeError('Unsupported pixel type 0x'+type.toString(16))
  }
}

function align(bytes: number, alignment: number) {
  return Math.ceil(bytes / alignment) * alignment
}

/** Image sources texImage2D accepts besides typed data: a DOM image source, or any object with width, height and either RGBA data or a 2D context. */
export type ImageSource = TexImageSource | {readonly width: number, readonly height: number}
export type PixelSource = BinarySource | ImageSource
interface ImagePixels {width: number, height: number, data: ArrayBufferView}
type ContextFactory = (this: object, id: '2d') => unknown
type PixelReader = (this: object, x: number, y: number, width: number, height: number) => unknown
const isFactory = (f: unknown): f is ContextFactory => typeof f === 'function'
const isReader = (f: unknown): f is PixelReader => typeof f === 'function'
function imageSize(image: object): {width: number, height: number} | null {
  if (!('width' in image) || !('height' in image) || typeof image.width !== 'number' || typeof image.height !== 'number') return null
  return {width: image.width, height: image.height}
}
// Host images carry RGBA bytes (ImageData-like) or a canvas to read them from.
function imagePixels(image: object): ImagePixels | null {
  const size = imageSize(image)
  if (!size) return null
  const {width, height} = size
  if ('data' in image && ArrayBuffer.isView(image.data)) return {width, height, data: image.data}
  const getContext = 'getContext' in image ? image.getContext : undefined
  const context = isFactory(getContext) ? getContext.call(image, '2d') : null
  const read = typeof context === 'object' && context && 'getImageData' in context ? context.getImageData : undefined
  const imageData = context && isReader(read) ? read.call(context, 0, 0, width, height) : null
  if (typeof imageData === 'object' && imageData && 'data' in imageData && ArrayBuffer.isView(imageData.data))
    return {width, height, data: imageData.data}
  throw TypeError('Unsupported texture image source')
}

// The native upload consumes a contiguous view. Validate byte extents here
// before crossing the FFI boundary, including the last row of the last layer.
export function unpackImage(gl: GlConstants, values: Values, source: PixelSource | null | undefined, w: number, h: number, d: number,
  format: number, type: number, offset?: number): Uint8Array | null {
  if (source == null) return null
  let rowLength = numberValue(values, gl.UNPACK_ROW_LENGTH) || w
  let alignment = numberValue(values, gl.UNPACK_ALIGNMENT)
  const flip = !!values[gl.UNPACK_FLIP_Y_WEBGL], premultiply = !!values[gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL]
  let pixels: BinarySource
  const image = ArrayBuffer.isView(source) || source instanceof ArrayBuffer || source instanceof SharedArrayBuffer ? null : imagePixels(source)
  if (image) {
    pixels = image.data
    rowLength = image.width
    alignment = 1
    if ((format !== gl.RGBA || type !== gl.UNSIGNED_BYTE) && pixels instanceof Uint8ClampedArray) {
      if (type !== gl.UNSIGNED_BYTE) throw Error('A typed pixel array is required for this texture type')
      const rgba = pixels, channels = pixelBytes(format, type), raw = new Uint8Array(rowLength*image.height*channels)
      for (let i=0, j=0; i<rgba.length; i+=4) for (let c=0; c<channels; c++) raw[j++] = rgba[i+c]
      pixels = raw
    }
  } else if (ArrayBuffer.isView(source) || source instanceof ArrayBuffer || source instanceof SharedArrayBuffer) pixels = source
  else throw TypeError('Unsupported texture image source')
  const src = dataView(pixels,offset)
  const size = pixelBytes(format, type), row = w*size
  const stride = align(rowLength*size, alignment), layer = stride*(numberValue(values, gl.UNPACK_IMAGE_HEIGHT) || h)
  const start = numberValue(values, gl.UNPACK_SKIP_IMAGES)*layer + numberValue(values, gl.UNPACK_SKIP_ROWS)*stride +
    numberValue(values, gl.UNPACK_SKIP_PIXELS)*size
  const end = start+(d-1)*layer+(h-1)*stride+row
  if (w<1 || h<1 || d<1 || row>stride || start<0 || !Number.isSafeInteger(end) || end>src.length) {
    throw RangeError('Pixel buffer has '+src.length+' bytes, need '+end+' for '+w+'×'+h+'×'+d)
  }
  if (!flip && !premultiply && (stride===row || h===1) && (layer===row*h || d===1)) return src.subarray(start,end)
  const dst = new Uint8Array(row*h*d)
  for (let z=0; z<d; z++) for (let y=0; y<h; y++) {
    const at = start+layer*z+stride*(flip?h-y-1:y)
    dst.set(src.subarray(at,at+row),row*(h*z+y))
  }
  if (premultiply && format===gl.RGBA && type===gl.UNSIGNED_BYTE) {
    for (let i=0; i<dst.length; i+=4) {
      const alpha=dst[i+3]/255
      for(let j=i;j<i+3;j++) dst[j]=Math.round(dst[j]*alpha)
    }
  }
  return dst
}

/** Texture bindings of one texture unit, by target. */
export type TextureUnit = Map<number, GlTexture | null>
export interface Images {
  readonly units: TextureUnit[]
  readonly unit: number
  readonly renderbuffer: GlRenderbuffer | null
}
type TexImage2DArgs =
  [target: GLenum, level: GLint, internalformat: GLint, format: GLenum, type: GLenum, source: ImageSource] |
  [target: GLenum, level: GLint, internalformat: GLint, width: GLsizei, height: GLsizei, border: GLint, format: GLenum, type: GLenum,
    pixels: PixelSource | GLintptr | null, offset?: number]
type TexSubImage2DArgs =
  [target: GLenum, level: GLint, x: GLint, y: GLint, format: GLenum, type: GLenum, source: ImageSource] |
  [target: GLenum, level: GLint, x: GLint, y: GLint, width: GLsizei, height: GLsizei, format: GLenum, type: GLenum,
    pixels: PixelSource | GLintptr | null, offset?: number]
const sizeOf = (source: ImageSource) => {
  const size = imageSize(source)
  if (!size) throw TypeError('Unsupported texture image source')
  return size
}

export function installImages(gl: Gl, driver: Driver, buffers: Buffers, values: Values): Images {
  const {ptr,api,check} = driver
  let next = 1, unit = 0, renderbuffer: GlRenderbuffer | null = null
  const units: TextureUnit[] = Array.from({length:32},()=>new Map())
  const face = (t: number) => t>=gl.TEXTURE_CUBE_MAP_POSITIVE_X && t<=gl.TEXTURE_CUBE_MAP_NEGATIVE_Z
  const target = (t: number) => face(t) ? gl.TEXTURE_CUBE_MAP : t
  function bound(t: number): GlTexture | GlRenderbuffer {
    const texture = t===gl.RENDERBUFFER ? renderbuffer : units[unit].get(target(t))
    if (!texture || texture.deleted) throw Error('Missing bound texture or renderbuffer')
    return texture
  }
  function boundTexture(t: number): GlTexture {
    const texture = bound(t)
    if (!(texture instanceof GlTexture)) throw Error('Missing bound texture')
    return texture
  }
  function allocate(t: number, count: number, internal: number, w: number, h: number, d=1, samples=1) {
    const image=bound(t)
    const levels=Math.trunc(count)
    if (target(t)===gl.TEXTURE_CUBE_MAP) d=6
    if (![w,h,d,levels,samples].every(n=>Number.isSafeInteger(n)&&n>=1)) throw RangeError('Invalid texture dimensions')
    check(api.dxStorage(image.id,target(t),levels,internal,w,h,d,samples))
    Object.assign(image,{w,h,d,levels,internal,allocated:true})
  }
  gl.pixelStorei = (p,v) => {
    if (p===gl.UNPACK_ALIGNMENT || p===gl.PACK_ALIGNMENT) {
      if (typeof v!=='number' || ![1,2,4,8].includes(v)) throw RangeError('Invalid pixel alignment')
    } else if (p!==gl.UNPACK_FLIP_Y_WEBGL && p!==gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL && (typeof v!=='number'||!Number.isInteger(v)||v<0)) {
      throw RangeError('Invalid pixel store setting')
    }
    values[p]=v
  }
  for(const name of ['PACK_ALIGNMENT','UNPACK_ALIGNMENT'] as const)values[gl[name]]=4
  for(const name of ['UNPACK_ROW_LENGTH','UNPACK_IMAGE_HEIGHT','UNPACK_SKIP_ROWS','UNPACK_SKIP_PIXELS','UNPACK_SKIP_IMAGES',
    'PACK_ROW_LENGTH','PACK_SKIP_ROWS','PACK_SKIP_PIXELS'] as const)values[gl[name]]=0
  values[gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL]=values[gl.UNPACK_FLIP_Y_WEBGL]=false
  values[gl.UNPACK_COLORSPACE_CONVERSION_WEBGL]=gl.BROWSER_DEFAULT_WEBGL
  const samplerKeys=new Map<number,SamplerKey>([
    [gl.TEXTURE_WRAP_S,'wrapS'],[gl.TEXTURE_WRAP_T,'wrapT'],[gl.TEXTURE_WRAP_R,'wrapR'],
    [gl.TEXTURE_MIN_FILTER,'minFilter'],[gl.TEXTURE_MAG_FILTER,'magFilter'],
    [gl.TEXTURE_BASE_LEVEL,'baseLevel'],[gl.TEXTURE_MAX_LEVEL,'maxLevel'],
    [gl.TEXTURE_COMPARE_MODE,'compareMode'],[gl.TEXTURE_COMPARE_FUNC,'compareFunc'],
    [0x84fe,'anisotropy']
  ])
  gl.createTexture = () => new GlTexture(next++, gl)
  gl.createRenderbuffer = () => new GlRenderbuffer(next++)
  const remove = (handle: WebGLTexture | WebGLRenderbuffer | null) => {
    // deleteTexture and deleteRenderbuffer share this, as they always have.
    const target = ownOrNull(handle, GlImage, 'WebGLTexture or WebGLRenderbuffer')
    const image = target instanceof GlTexture ? target : null
    if (!target || target.deleted) return
    check(api.dxDeleteTexture(target.id))
    target.deleted=true
    target.allocated=false
    if (target===renderbuffer) renderbuffer=null
    if (image) for (const bindings of units) for (const [key,value] of bindings) if (value===image) bindings.set(key,null)
  }
  gl.deleteTexture = remove
  gl.deleteRenderbuffer = remove
  gl.activeTexture = v => {
    const index=v-gl.TEXTURE0
    if (index<0 || index>=units.length) throw RangeError('Invalid texture unit')
    unit=index
  }
  gl.bindTexture = (t,image) => { units[unit].set(t,ownOrNull(image,GlTexture,'WebGLTexture')) }
  gl.getTexParameter = (t,key) => {
    const name=samplerKeys.get(key)
    return name===undefined?null:boundTexture(t)[name]
  }
  const parameter = (t: GLenum,key: GLenum,value: number) => {
    const texture=bound(t),name=samplerKeys.get(key)
    if(name!==undefined&&texture instanceof GlTexture&&texture[name]===value)return
    check(api.dxTexParameter(texture.id,key,value))
    if(name!==undefined&&texture instanceof GlTexture)texture[name]=value
  }
  gl.texParameterf = parameter
  gl.texParameteri = parameter
  gl.texStorage2D = (t,levels,fmt,w,h) => allocate(t,levels,fmt,w,h)
  gl.texStorage3D = (t,levels,fmt,w,h,d) => allocate(t,levels,fmt,w,h,d)
  gl.generateMipmap = t => {check(api.dxGenerateMipmaps(bound(t).id))}
  function define(t: number,level: number,internal: number,w: number,h: number,d: number) {
    const image=bound(t)
    if (image.allocated && internal===image.internal && w===Math.max(1,image.w>>level) && h===Math.max(1,image.h>>level)
      && level<image.levels && (face(t)||d===(t===gl.TEXTURE_3D?Math.max(1,image.d>>level):image.d))) return
    const width=w*2**level,height=h*2**level,depth=t===gl.TEXTURE_3D ? d*2**level : d
    const maxSide=Math.max(width,height,t===gl.TEXTURE_3D?depth:1)
    allocate(t,Math.floor(Math.log2(maxSide))+1,internal,width,height,depth)
  }
  function upload(t: number,level: number,x: number,y: number,z: number,w: number,h: number,d: number,format: number,type: number,
    pixels: PixelSource|number|null|undefined,offset?: number) {
    if (pixels==null || !w || !h || !d) return
    let source: PixelSource=typeof pixels==='number'?new Uint8Array(0):pixels
    if (typeof pixels==='number') {
      const buffer=buffers.buffer(gl.PIXEL_UNPACK_BUFFER)
      if (!buffer?.data || !Number.isSafeInteger(pixels) || pixels<0) throw RangeError('Missing pixel unpack data')
      buffers.resolveRead(buffer)
      source=buffer.data.subarray(pixels)
    }
    const view=unpackImage(gl,values,source,w,h,d,format,type,offset)
    if(!view)return
    check(api.dxPixels(bound(t).id,level,x,y,face(t)?t-gl.TEXTURE_CUBE_MAP_POSITIVE_X:z,w,h,d,format,type,1,ptr(view)))
  }
  gl.texImage2D = (...args: TexImage2DArgs) => {
    if (args.length===6) {
      const [t,level,internal,format,type,src]=args, {width,height}=sizeOf(src)
      define(t,level,internal,width,height,1)
      upload(t,level,0,0,0,width,height,1,format,type,src)
      return
    }
    const [t,level,internal,w,h,,format,type,src,offset]=args
    define(t,level,internal,w,h,1)
    upload(t,level,0,0,0,w,h,1,format,type,src,offset)
  }
  gl.texElementImage2D = (t,level,internal,format,type,src) => {
    gl.texImage2D(t,level,internal,format,type,src)
  }
  gl.texSubImage2D = (...args: TexSubImage2DArgs) => {
    if (args.length===7) {
      const [t,level,x,y,format,type,src]=args, {width,height}=sizeOf(src)
      upload(t,level,x,y,0,width,height,1,format,type,src)
      return
    }
    const [t,level,x,y,w,h,format,type,src,offset]=args
    upload(t,level,x,y,0,w,h,1,format,type,src,offset)
  }
  gl.texImage3D = (t: GLenum,l: GLint,internal: GLint,w: GLsizei,h: GLsizei,d: GLsizei,_border: GLint,format: GLenum,type: GLenum,
    src: PixelSource|GLintptr|null,offset?: number) => {
    define(t,l,internal,w,h,d)
    upload(t,l,0,0,0,w,h,d,format,type,src,offset)
  }
  gl.texSubImage3D = (t: GLenum,l: GLint,x: GLint,y: GLint,z: GLint,w: GLsizei,h: GLsizei,d: GLsizei,fmt: GLenum,type: GLenum,
    src: PixelSource|GLintptr|null,off?: number) => upload(t,l,x,y,z,w,h,d,fmt,type,src,off)
  function compressed(t: number,l: number,x: number,y: number,z: number,w: number,h: number,d: number,format: number,
    src: ArrayBufferView|number,off?: number,len?: number) {
    const image=bound(t)
    if (image.internal!==format) throw Error('Compressed pixel format differs from storage')
    let data: ArrayBufferView
    if (typeof src==='number') {
      // The buffer overload passes imageSize followed by a byte offset.
      const buffer=buffers.buffer(gl.PIXEL_UNPACK_BUFFER)
      if (!buffer?.data || !Number.isSafeInteger(src) || src<=0) throw RangeError('Missing compressed pixel data')
      buffers.resolveRead(buffer)
      len=src
      data=buffer.data
    } else data=src
    const view=dataView(data,off,len)
    check(api.dxCompressed(image.id,l,x,y,face(t)?t-gl.TEXTURE_CUBE_MAP_POSITIVE_X:z,w,h,d,view.length,ptr(view)))
  }
  gl.compressedTexImage2D = (t: GLenum,l: GLint,format: GLenum,w: GLsizei,h: GLsizei,_border: GLint,src: ArrayBufferView|GLsizei,
    off?: number,len?: number) => {
    define(t,l,format,w,h,1)
    compressed(t,l,0,0,0,w,h,1,format,src,off,len)
  }
  gl.compressedTexImage3D = (t: GLenum,l: GLint,format: GLenum,w: GLsizei,h: GLsizei,d: GLsizei,_border: GLint,
    src: ArrayBufferView|GLsizei,off?: number,len?: number) => {
    define(t,l,format,w,h,d)
    compressed(t,l,0,0,0,w,h,d,format,src,off,len)
  }
  gl.compressedTexSubImage2D = (t: GLenum,l: GLint,x: GLint,y: GLint,w: GLsizei,h: GLsizei,format: GLenum,
    src: ArrayBufferView|GLsizei,off?: number,len?: number) => compressed(t,l,x,y,0,w,h,1,format,src,off,len)
  gl.compressedTexSubImage3D = (t: GLenum,l: GLint,x: GLint,y: GLint,z: GLint,w: GLsizei,h: GLsizei,d: GLsizei,format: GLenum,
    src: ArrayBufferView|GLsizei,off?: number,len?: number) => compressed(t,l,x,y,z,w,h,d,format,src,off,len)
  gl.copyTexSubImage2D = (t,l,x,y,sx,sy,w,h) => {check(api.dxCopyTexture(bound(t).id,l,x,y,face(t)?t-gl.TEXTURE_CUBE_MAP_POSITIVE_X:0,sx,sy,w,h))}
  gl.copyTexSubImage3D = (t,l,x,y,z,sx,sy,w,h) => {check(api.dxCopyTexture(bound(t).id,l,x,y,z,sx,sy,w,h))}
  gl.bindRenderbuffer = (_target,b) => {renderbuffer=ownOrNull(b,GlRenderbuffer,'WebGLRenderbuffer')}
  gl.renderbufferStorage = (t,fmt,w,h) => allocate(t,1,fmt,w,h)
  gl.renderbufferStorageMultisample = (t,n,fmt,w,h) => allocate(t,1,fmt,w,h,1,Math.max(1,n))
  gl.createFramebuffer = () => new GlFramebuffer(next++)
  const bindFramebuffer = (target: number,fb: GlFramebuffer|null) => {
    if (target!==gl.READ_FRAMEBUFFER) values[gl.DRAW_FRAMEBUFFER_BINDING]=fb
    if (target!==gl.DRAW_FRAMEBUFFER) values[gl.READ_FRAMEBUFFER_BINDING]=fb
    check(api.dxBindFramebuffer(target,fb?.id??0))
  }
  gl.bindFramebuffer = (target,fb) => bindFramebuffer(target,ownOrNull(fb,GlFramebuffer,'WebGLFramebuffer'))
  gl.deleteFramebuffer = handle => {
    const fb=ownOrNull(handle,GlFramebuffer,'WebGLFramebuffer')
    if (!fb || fb.deleted) return
    if (values[gl.READ_FRAMEBUFFER_BINDING]===fb) bindFramebuffer(gl.READ_FRAMEBUFFER,null)
    if (values[gl.DRAW_FRAMEBUFFER_BINDING]===fb) bindFramebuffer(gl.DRAW_FRAMEBUFFER,null)
    check(api.dxDeleteFramebuffer(fb.id))
    fb.deleted=true
  }
  gl.checkFramebufferStatus = target => api.dxCheckFramebuffer(target)
  gl.framebufferRenderbuffer = (t,at,_rt,rb) => {check(api.dxAttach(t,at,ownOrNull(rb,GlRenderbuffer,'WebGLRenderbuffer')?.id??0,0,0))}
  gl.framebufferTexture2D = (t,at,kind,image,level) => {
    check(api.dxAttach(t,at,ownOrNull(image,GlTexture,'WebGLTexture')?.id??0,level,face(kind)?kind-gl.TEXTURE_CUBE_MAP_POSITIVE_X:0))
  }
  gl.framebufferTextureLayer = (t,at,image,level,layer) => {check(api.dxAttach(t,at,ownOrNull(image,GlTexture,'WebGLTexture')?.id??0,level,layer))}
  gl.drawBuffers = ids => {
    const data=Uint32Array.from(ids)
    check(api.dxDrawBuffers(data.length,ptr(data)))
  }
  gl.readBuffer = src => {check(api.dxReadBuffer(src))}
  // Invalidation permits the implementation to discard data. Retaining
  // contents is legal and avoids breaking partial updates on tiled passes.
  gl.invalidateFramebuffer = () => {}
  gl.readPixels = (x: GLint,y: GLint,width: GLsizei,height: GLsizei,format: GLenum,type: GLenum,dst: ArrayBufferView|GLintptr|null,offset: number=0) => {
    const w=Math.trunc(width)
    const h=Math.trunc(height)
    if (!w || !h) return
    const size=pixelBytes(format,type),row=w*size
    const stride=align((numberValue(values,gl.PACK_ROW_LENGTH)||w)*size,numberValue(values,gl.PACK_ALIGNMENT))
    const start=numberValue(values,gl.PACK_SKIP_ROWS)*stride+numberValue(values,gl.PACK_SKIP_PIXELS)*size
    const end=start+(h-1)*stride+row
    if (w<0 || h<0 || w>0x7fffffff || h>0x7fffffff || row>stride || !Number.isSafeInteger(end)) throw RangeError('Invalid pixel readback extent')
    if (typeof dst==='number') {
      const b=buffers.buffer(gl.PIXEL_PACK_BUFFER)
      if (!b?.data || !Number.isSafeInteger(dst) || dst<0 || b.data.byteLength>0xffffffff || stride>0xffffffff || dst+end>b.data.byteLength)
        throw RangeError('Insufficient pixel pack buffer storage')
      check(api.dxQueueRead(b.id,x,y,w,h,format,type,stride,dst+start))
      b.pendingRead=true
      return
    }
    if (!dst) throw TypeError('readPixels needs a destination')
    const view=dataView(dst,offset)
    if (view.length<end) throw RangeError('Insufficient pixel readback storage')
    const data=row===stride ? view.subarray(start,end) : new Uint8Array(row*h)
    check(api.dxReadPixels(x,y,w,h,format,type,1,ptr(data)))
    if(row!==stride)for(let i=0;i<h;i++)view.set(data.subarray(i*row,i*row+row),start+i*stride)
  }
  return {units, get unit(){return unit}, get renderbuffer(){return renderbuffer}}
}
