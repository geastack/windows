// Test-only reference decoders and fixtures for compressed-test.mts. Every
// download is pinned and checked by SHA-256. Nothing here ships with the
// backend; the oracle DLL and tools live in a separate reference directory.
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {existsSync,mkdirSync,readFileSync,statSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {dlopen,getRawPointer} from 'node:ffi'
import {fetchDecoders} from '../decoder-build.mts'

const systemTar=join(process.env.SystemRoot??'C:\\Windows','System32','tar.exe')
// detex (ISC): independent ETC1/ETC2/EAC block decoder.
export const detex={revision:'cab11584d9be140602a66fd9a88ef0b99f08a97a',
  sha256:'6d5e7c61fa1e1f8c064d5cc4aa024700bf7c2d59d58cf87e4dc91e7f4faa0ff3'}
// ARM's signed release build of the same astc-encoder version as the backend.
export const astcRelease={version:'5.7.1',file:'astcenc-5.7.1-windows-x64.zip',
  sha256:'117ed7cc2b0cc4f3d5774eaa1bde3a2ba75695c2f490e84e4a08d1726c963db8'}
// Sample textures from the three.js r187 repository (examples/textures).
export const threeCommit='7e89746a687bb88271253698fa108b1dd59825d0'
export const threeFixtures={
  'compressed/disturb_ASTC4x4.ktx':'6a7abe6b30343bd2124600445a40aa0f362d8722110619b848208cbe8dc08fee',
  'compressed/lensflare_ASTC8x8.ktx':'9752b527b02c36bcf011726c8c878fc4d4134f56fe23da3dfad9e42386d2620d',
  'compressed/disturb_ETC1.ktx':'b4ab5f5ff2628dc1d1a9fd6ebcd53688cb4a47f3662c4026280ae1c0853180bb',
  'compressed/normal.eac_rg.ktx':'c13ac49fffeab83802cfb1b40a1950f5683c0b4ed4a98a69700f76c92a1e727e',
  'compressed/disturb_PVR2bpp.ktx':'b2df4397cad183b0027d33ccb126b65e7082ba9dab62f1f6f361d84eded479de',
  'compressed/lensflare_PVR4bpp.ktx':'b6bd3f397a047ac2f2dec1432590a64f3920fb95ea24fee108aa402609924514',
  'ktx2/2d_astc4x4.ktx2':'8fa06a8659482f5edbfa0a7ff486718600e9335fbe9bb6e5341fd0689de8bc33',
  'ktx2/2d_etc1.ktx2':'6de32f4bfbb271328eb38e394a44dbff16a49ba9ae4f868f1dbf506376c8ba18',
  'ktx2/2d_etc2.ktx2':'e8a0062f956ff858cb607a594c9aae907ae8794803343b73944d45ee390a35fc',
  'ktx2/2d_uastc_hdr4x4.ktx2':'fe351058558a7cddb2d55050c051c32f7ecba4ed3774872866ab46cce5cf7dc5'
}

const sha256=(file: string)=>createHash('sha256').update(readFileSync(file)).digest('hex')
function fetchFile(url: string,file: string,digest: string){
  if(!existsSync(file))execFileSync('curl.exe',['--fail','--silent','--show-error','--location','--retry','3',url,'-o',file],{windowsHide:true})
  if(sha256(file)!==digest)throw Error('Unexpected SHA-256 for '+file)
  return file
}
function visualStudio(){
  const locator=join(process.env['ProgramFiles(x86)']??'C:\\Program Files (x86)','Microsoft Visual Studio','Installer','vswhere.exe')
  const vs=execFileSync(locator,['-latest','-products','*','-requires','Microsoft.VisualStudio.Component.VC.Tools.x86.x64','-property','installationPath','-utf8'],{encoding:'utf8',windowsHide:true}).trim()
  return join(vs,'Common7','Tools','VsDevCmd.bat')
}

export function prepareReference(dir: string){
  dir=resolve(dir)
  mkdirSync(dir,{recursive:true})
  const {pvr}=fetchDecoders(dir)
  const detexArchive=fetchFile('https://codeload.github.com/hglm/detex/tar.gz/'+detex.revision,join(dir,'detex.tar.gz'),detex.sha256)
  const detexDir=join(dir,'detex-'+detex.revision)
  if(!existsSync(join(detexDir,'detex.h')))execFileSync(systemTar,['-xf',detexArchive,'-C',dir],{windowsHide:true})
  const zip=fetchFile('https://github.com/ARM-software/astc-encoder/releases/download/'+astcRelease.version+'/'+astcRelease.file,
    join(dir,astcRelease.file),astcRelease.sha256)
  const astcenc=join(dir,'astcenc-sse2.exe')
  if(!existsSync(astcenc))execFileSync(systemTar,['-xf',zip,'--strip-components','1','-C',dir,'bin/astcenc-sse2.exe'],{windowsHide:true})
  const fixtures=join(dir,'three-r187')
  mkdirSync(fixtures,{recursive:true})
  for(const [path,digest] of Object.entries(threeFixtures))
    fetchFile('https://raw.githubusercontent.com/mrdoob/three.js/'+threeCommit+'/examples/textures/'+path,join(fixtures,path.split('/').pop()??path),digest)

  const here=fileURLToPath(new URL('.',import.meta.url))
  const sources=[join(here,'reference.cpp'),join(here,'..','decode','etc.cpp'),join(here,'..','decode','decode.h'),join(pvr,'PVRTDecompress.cpp')]
  const dll=join(dir,'gea-decode-reference.dll')
  if(!existsSync(dll)||sources.some(f=>statSync(f).mtimeMs>statSync(dll).mtimeMs)){
    const obj=join(dir,'obj')
    mkdirSync(obj,{recursive:true})
    const q=(s: string)=>'"'+s+'"',common='/nologo /O2 /MT /DNDEBUG /c /Fo"'+obj+'\\\\"'
    const detexSources=['decompress-etc.c','decompress-eac.c','clamp.c'].map(f=>q(join(detexDir,f)))
    const lines=['@echo off','call "%GEA_VC_ENV%" -no_logo -arch=x64 -host_arch=x64 || exit /b 1',
      'cl.exe '+common+' /std:c11 /FI'+q(join(here,'msvc.h'))+' '+detexSources.join(' ')+' || exit /b 1',
      'cl.exe '+common+' /std:c++17 /EHsc /FI'+q(join(here,'msvc.h'))+' /I'+q(detexDir)+' /I'+q(pvr)+' '+
        [join(here,'reference.cpp'),join(here,'..','decode','etc.cpp'),join(pvr,'PVRTDecompress.cpp')].map(q).join(' ')+' || exit /b 1',
      'link.exe /nologo /DLL /OUT:'+q(dll)+' '+q(join(obj,'*.obj'))+' || exit /b 1']
    writeFileSync(join(dir,'build-reference.cmd'),lines.join('\r\n')+'\r\n')
    execFileSync(process.env.ComSpec??'cmd.exe',['/d','/c',join(dir,'build-reference.cmd')],
      {cwd:dir,windowsHide:true,stdio:'inherit',env:{...process.env,GEA_VC_ENV:visualStudio()}})
  }
  const api=dlopen(dll,{
    refEtcBlocks:{return:'int32',arguments:['int32','pointer','int32','pointer','pointer']},
    ownEtcBlocks:{return:'int32',arguments:['int32','pointer','int32','pointer']},
    refPvrtc:{return:'uint32',arguments:['pointer','uint32','uint32','uint32','pointer']},
    refEtc1Image:{return:'uint32',arguments:['pointer','uint32','uint32','pointer']}
  }).functions
  const p=getRawPointer
  return {
    dir,astcenc,fixtures,
    // Returns {pixels: 64 bytes per block, ok: per-block flags}.
    detexBlocks(kind: number,blocks: Uint8Array,count: number){
      const pixels=new Uint8Array(count*64),ok=new Uint8Array(count)
      api.refEtcBlocks(kind,p(blocks),count,p(pixels),p(ok))
      return {pixels,ok}
    },
    ownBlocks(kind: number,blocks: Uint8Array,count: number){
      const pixels=new Uint8Array(count*64)
      api.ownEtcBlocks(kind,p(blocks),count,p(pixels))
      return pixels
    },
    pvrtc(data: ArrayBufferView,twoBit: number|boolean,w: number,h: number){
      const out=new Uint8Array(w*h*4)
      api.refPvrtc(p(data),twoBit?1:0,w,h,p(out))
      return out
    },
    etc1(data: ArrayBufferView,w: number,h: number){
      const out=new Uint8Array(w*h*4)
      api.refEtc1Image(p(data),w,h,p(out))
      return out
    }
  }
}
