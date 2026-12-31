import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {copyFileSync,existsSync,mkdirSync,readFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

// Git and MSYS put GNU tar first on PATH, which treats C: as a remote host.
const systemTar=join(process.env.SystemRoot??'C:\\Windows','System32','tar.exe')

// Build the two Khronos libraries from matching Vulkan SDK 1.4.370.0
// revisions. No global tool installation or Vulkan runtime is required.
const packages: readonly (readonly [string,string,string,string])[]=[
  ['glslang','d1af4663be4afac702c852479b233a93272165b9','74806a9792383a064bff66be49fa205aaef241a13b4fb517ccb3a41b0a089413','LICENSE.txt'],
  ['SPIRV-Cross','9386697ee5848b5244ebd39009568822a9d915bb','092a12319ae7d8d37ed9e98664e14d86e76ca7dcbe511e9deac8f59bb8ef8614','LICENSE']
]

// Keep the runtime and validator from the same signed Microsoft release.
// The renderer also supports machines with only the in-box SM 5.1 compiler.
export function installDxc(out: string,work: string){
  const file='dxc_2026_11_26.zip'
  const zip=join(work,file)
  const hash='c3a3a2ae487b80907671eb2b141749a875fe316f50de228d1bf20eb96374f113'
  const options={windowsHide:true}
  if(!existsSync(zip))execFileSync('curl.exe',['--fail','--silent','--show-error','--location','--retry','3',
    'https://github.com/microsoft/DirectXShaderCompiler/releases/download/v1.10.2611/'+file,'-o',zip],options)
  if(createHash('sha256').update(readFileSync(zip)).digest('hex')!==hash)
    throw Error('Unexpected DXC archive hash in '+zip)
  const licenses=join(out,'licenses','DXC')
  mkdirSync(licenses,{recursive:true})
  execFileSync(systemTar,['-xf',zip,'--strip-components','2','-C',out,
    'bin/x64/dxcompiler.dll','bin/x64/dxil.dll'],options)
  execFileSync(systemTar,['-xf',zip,'-C',licenses,
    'LICENCE-MIT.txt','LICENSE-LLVM.txt','LICENSE-MS.txt'],options)
}
function dependency(dir: string,licenses: string,[name,revision,digest,license]: readonly [string,string,string,string]){
  const dst=join(dir,name+'-'+revision)
  const archive=dst+'.tar.gz'
  if(!existsSync(archive)){
    const url='https://codeload.github.com/KhronosGroup/'+name+'/tar.gz/'+revision
    execFileSync('curl.exe',['--fail','--silent','--show-error','--location','--retry','3',url,'-o',archive],{windowsHide:true})
  }
  if(createHash('sha256').update(readFileSync(archive)).digest('hex')!==digest){
    throw Error('Unexpected '+name+' archive hash in '+archive)
  }
  if(!existsSync(join(dst,'CMakeLists.txt')))execFileSync(systemTar,['-xf',archive,'-C',dir],{windowsHide:true})
  copyFileSync(join(dst,license),join(licenses,name+'.txt'))
  return dst
}

export async function buildShaders(out: string,work: string): Promise<void>{
  const dir=resolve(work,'shaders'),licenses=resolve(out,'licenses')
  mkdirSync(dir,{recursive:true})
  mkdirSync(licenses,{recursive:true})
  const [glslang,cross]=packages.map(pkg=>dependency(dir,licenses,pkg))
  const src=fileURLToPath(new URL('./shader/',import.meta.url))
  const locator=join(process.env['ProgramFiles(x86)']??'C:\\Program Files (x86)','Microsoft Visual Studio','Installer','vswhere.exe')
  const installed=execFileSync(locator,['-products','*','-requires','Microsoft.VisualStudio.Component.VC.Tools.x86.x64','-property','installationVersion'],{windowsHide:true,encoding:'utf8'}).trim().split(/\s+/).map(v=>Number(v.split('.')[0]))
  const generators=execFileSync('cmake',['--help'],{windowsHide:true,encoding:'utf8'})
  const gen=[...generators.matchAll(/Visual Studio (\d+) \d{4}/g)].find(m=>installed.includes(Number(m[1])))
  if(!gen)throw Error('CMake and Visual Studio Build Tools with x64 C++ are required')
  const build=join(dir,'vs'+gen[1])
  const options={windowsHide:true,stdio:'inherit'} as const
  execFileSync('cmake',['-S',src,'-B',build,'-G',gen[0],'-A','x64','-DGEA_GPU_INCLUDE='+resolve(process.env.GEA_GPU_INCLUDE??fileURLToPath(new URL('../../../../../../core/packages/host/gpu',import.meta.url))),'-DGLSLANG='+glslang,'-DSPIRV_CROSS='+cross],options)
  execFileSync('cmake',['--build',build,'--config','Release','--target','gea-shaders','--parallel','8'],options)
  copyFileSync(join(build,'Release','gea-shaders.dll'),resolve(out,'gea-shaders.dll'))
}
