import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {copyFileSync,existsSync,mkdirSync,readFileSync,readdirSync,statSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

// Reference decoders for compressed formats that D3D12 desktop GPUs cannot
// sample. Each download is pinned to a revision and checked by SHA-256.
const systemTar=join(process.env.SystemRoot??'C:\\Windows','System32','tar.exe')
export const astcEncoder={
  name:'astc-encoder',version:'5.7.1',revision:'0affb51aaf0e0de3a8b038fa32487d59754a1eed',
  sha256:'2dab18a2d89609d45b83b0395b5b0865358edcf65dba440ff7ebb2c74909a682',license:'Apache-2.0'
}
// Imagination's PVRTC reference decompressor from the PowerVR SDK (MIT).
export const powervrSdk={
  name:'PowerVR-SDK',revision:'63f0098acdc11ec9a072c30000d2fa670a955bee',license:'MIT',
  files:{
    'framework/PVRCore/texture/PVRTDecompress.cpp':'74559c5a4b8161aafce1ebe984bf8060896feaa81276b614491dbee755d6e4c7',
    'framework/PVRCore/texture/PVRTDecompress.h':'67123a36b99df380af76a65f3dfa3a7f368a153f5401b36a9ff1ed233cee6f5f',
    'LICENSE.md':'b1aea79afab593649ede742eccbb7feb74d216d52d120b99c4d349133871ba9f'
  }
}
// The decompress-only library build, as astc-encoder's CMake configures it.
const astcSources=['averages_and_directions','block_sizes','color_quantize','color_unquantize',
  'compress_symbolic','compute_variance','decompress_symbolic','diagnostic_trace','entry',
  'find_best_partitioning','ideal_endpoints_and_weights','image','integer_sequence','mathlib',
  'mathlib_softfloat','partition_tables','percentile_tables','pick_best_endpoint_format',
  'quantization','symbolic_physical','weight_align','weight_quant_xfer_tables'].map(s=>'astcenc_'+s+'.cpp')
export const astcDefines=['ASTCENC_DECOMPRESS_ONLY','ASTCENC_NEON=0','ASTCENC_SVE=0','ASTCENC_SSE=20',
  'ASTCENC_AVX=0','ASTCENC_POPCNT=0','ASTCENC_F16C=0']

function sha256(file: string){return createHash('sha256').update(readFileSync(file)).digest('hex')}
function fetchFile(url: string,file: string,digest: string){
  if(!existsSync(file))execFileSync('curl.exe',['--fail','--silent','--show-error','--location','--retry','3',url,'-o',file],{windowsHide:true})
  if(sha256(file)!==digest)throw Error('Unexpected SHA-256 for '+file)
  return file
}

// Downloads and verifies the sources. Returns their directories.
export function fetchDecoders(work: string){
  const dir=join(work,'decoders')
  mkdirSync(dir,{recursive:true})
  const archive=fetchFile('https://codeload.github.com/ARM-software/astc-encoder/tar.gz/'+astcEncoder.revision,
    join(dir,'astc-encoder-'+astcEncoder.revision+'.tar.gz'),astcEncoder.sha256)
  const astc=join(dir,'astc-encoder-'+astcEncoder.revision)
  if(!existsSync(join(astc,'Source','astcenc.h')))execFileSync(systemTar,['-xf',archive,'-C',dir],{windowsHide:true})
  const pvr=join(dir,'PowerVR-SDK-'+powervrSdk.revision)
  mkdirSync(pvr,{recursive:true})
  for(const [path,digest] of Object.entries(powervrSdk.files))
    fetchFile('https://raw.githubusercontent.com/powervr-graphics/Native_SDK/'+powervrSdk.revision+'/'+path,
      join(pvr,path.split('/').pop()??path),digest)
  return {astc,astcSource:join(astc,'Source'),pvr}
}

// Returns cmd.exe lines, run inside the Visual Studio environment with the
// intermediate directory as working directory, that produce gea-decode.lib.
// Lines are omitted while the library is newer than all of its inputs.
export function decoderCommands(out: string,work: string): string[]{
  out=resolve(out)
  work=resolve(work)
  const source=fileURLToPath(new URL('./decode/',import.meta.url))
  const {astc,astcSource,pvr}=fetchDecoders(work)
  const licenses=join(out,'licenses')
  mkdirSync(licenses,{recursive:true})
  copyFileSync(join(astc,'LICENSE.txt'),join(licenses,'astc-encoder.txt'))
  copyFileSync(join(pvr,'LICENSE.md'),join(licenses,'PowerVR-SDK.txt'))
  const own=readdirSync(source).filter(f=>/\.(cpp|h)$/.test(f)).map(f=>join(source,f))
  const inputs=[...own,...astcSources.map(f=>join(astcSource,f)),join(pvr,'PVRTDecompress.cpp'),fileURLToPath(import.meta.url)]
  const lib=join(work,'gea-decode.lib')
  if(existsSync(lib)&&inputs.every(f=>statSync(f).mtimeMs<statSync(lib).mtimeMs))return []
  const objects=join(work,'decode-obj')
  mkdirSync(objects,{recursive:true})
  const flags='/nologo /std:c++17 /EHsc /O2 /MT /DNDEBUG /c /MP4 /Fo"'+objects+'\\\\"'
  const q=(s: string)=>'"'+s+'"'
  return [
    'cl.exe '+flags+' '+astcDefines.map(d=>'/D'+d).join(' ')+' '+astcSources.map(f=>q(join(astcSource,f))).join(' ')+' || exit /b 1',
    'cl.exe '+flags+' /W4 /I'+q(astcSource)+' /I'+q(pvr)+' '+own.filter(f=>f.endsWith('.cpp')).map(q).join(' ')+' || exit /b 1',
    'cl.exe '+flags+' /I'+q(pvr)+' '+q(join(pvr,'PVRTDecompress.cpp'))+' || exit /b 1',
    'lib.exe /nologo /OUT:'+q(lib)+' '+q(join(objects,'*.obj'))+' || exit /b 1'
  ]
}
