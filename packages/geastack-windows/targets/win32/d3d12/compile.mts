import {execFileSync} from 'node:child_process'
import {mkdirSync,writeFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {join} from 'node:path'
import {decoderCommands} from './decoder-build.mts'
import {streamlineFlags} from './streamline-build.mts'

// Use the x64 compiler and Windows SDK from the same Visual Studio installation.
export async function compile(out: string,work: string): Promise<void>{
  const source=fileURLToPath(new URL('.',import.meta.url))
  const locator=join(process.env['ProgramFiles(x86)']??'C:\\Program Files (x86)','Microsoft Visual Studio','Installer','vswhere.exe')
  const options={encoding:'utf8',windowsHide:true} as const
  const vs: string=execFileSync(locator,['-latest','-products','*','-requires','Microsoft.VisualStudio.Component.VC.Tools.x86.x64','-property','installationPath','-utf8'],options).trim()
  if(!vs)throw Error('Install Visual Studio Build Tools with Desktop development with C++ and Windows SDK.')
  mkdirSync(work,{recursive:true})
  mkdirSync(out,{recursive:true})
  const lines=[
    '@echo off',
    'call "%GEA_VC_ENV%" -no_logo -arch=x64 -host_arch=x64 || exit /b 1'
  ]
  lines.push(...decoderCommands(out,work))
  lines.push('cl.exe /nologo /std:c++17 /EHsc /permissive- /W4 /O2 /MT /LD %GEA_SL_FLAGS% "%GEA_SOURCE%native.cpp" /link /OUT:"%GEA_OUT%" /IMPLIB:gea-d3d12.lib /INCREMENTAL:NO d3d12.lib dxgi.lib dxguid.lib d3dcompiler.lib bcrypt.lib version.lib gea-decode.lib || exit /b 1')
  writeFileSync(join(work,'compile-native.cmd'),lines.join('\r\n')+'\r\n')
  execFileSync(process.env.ComSpec??'cmd.exe',['/d','/c',join(work,'compile-native.cmd')],{
    cwd:work,windowsHide:true,stdio:'inherit',
    env:{...process.env,GEA_SOURCE:source,GEA_SL_FLAGS:streamlineFlags(source),GEA_OUT:join(out,'gea-d3d12.dll'),GEA_VC_ENV:join(vs,'Common7','Tools','VsDevCmd.bat')}
  })
}
