import {copyFileSync,existsSync} from 'node:fs'
import {join,resolve} from 'node:path'

// NVIDIA Streamline SDK checkout: GEA_STREAMLINE_ROOT, else `Streamline`
// beside the folder holding the Windows target. Headers only; nothing links it.
export function streamlineRoot(source: string){
  return resolve(process.env.GEA_STREAMLINE_ROOT??join(source,'..','..','..','..','..','..','..','Streamline'))
}
export function streamlineFlags(source: string){
  const include=join(streamlineRoot(source),'include')
  if(existsSync(join(include,'sl.h')))return `/I"${include}"`
  console.log(`Streamline headers not found in ${include}: building with DLSS unavailable`)
  return ''
}

// The run-time libraries are NVIDIA redistributables, not built here.
// GEA_STREAMLINE_BIN names the folder holding sl.interposer.dll, else the
// binary release unpacked as `Streamline-bin` beside the SDK checkout.
// Only the features dlss.inl loads, plus what development builds need.
export const streamlineLibraries=['sl.interposer','sl.common','sl.dlss','sl.dlss_d','sl.dlss_g','sl.reflex','sl.pcl','sl.imgui',
  'nvngx_dlss','nvngx_dlssd','nvngx_dlssg','WinPixEventRuntime'].map(name=>name+'.dll')
export function installStreamline(out: string,source: string){
  const bin=resolve(process.env.GEA_STREAMLINE_BIN??join(source,'..','..','..','..','..','..','..','Streamline-bin','bin','x64'))
  if(!existsSync(join(bin,'sl.interposer.dll'))){
    console.log('Streamline run-time skipped: set GEA_STREAMLINE_BIN to the folder holding sl.interposer.dll')
    return
  }
  const dlls=streamlineLibraries.filter(name=>existsSync(join(bin,name)))
  for(const name of dlls)copyFileSync(join(bin,name),join(out,name))
  // Ship NVIDIA's licence terms with the libraries.
  // bin\x64 or bin\x64\development: the release root holds license.txt.
  const root=[resolve(bin,'..','..'),resolve(bin,'..','..','..')].find(d=>existsSync(join(d,'license.txt')))??bin
  for(const [from,to] of [[join(root,'license.txt'),'streamline-license.txt'],
    [join(root,'3rd-party-licenses.md'),'streamline-3rd-party-licenses.md']])
    if(existsSync(from))copyFileSync(from,join(out,to))
  for(const name of ['nvngx_dlss.license.txt','reflex.license.txt'])
    if(existsSync(join(bin,name)))copyFileSync(join(bin,name),join(out,name))
  console.log(`Streamline run-time installed from ${bin}: ${dlls.join(', ')}`)
}
