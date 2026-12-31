import {mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {compile} from './compile.mts'
import {buildShaders,installDxc} from './shader-build.mts'
import {installStreamline} from './streamline-build.mts'
import {buildWgsl} from './wgsl-build.mts'

export interface BuildOptions {
  shaders?: boolean
  dxc?: boolean
}

// The frontend and compiler use the same published WebGL numeric constants.
// Store only the values in the redistributable, without shipping TypeScript.
export function webglEnums(): Record<string, number> {
  const declarations=readFileSync(createRequire(import.meta.url).resolve('typescript/lib/lib.dom.d.ts'),'utf8')
  const constants: Record<string,number>={}
  for(const s of declarations.matchAll(/interface WebGL(?:2)?RenderingContextBase[^{]*\{([\s\S]*?)\n\}/g)){
    for(const [,name,value] of s[1].matchAll(/readonly ([A-Z0-9_]+): (0x[0-9a-fA-F]+|[0-9]+);/g))constants[name]=Number(value)
  }
  if(constants.RGBA16F!==0x881a||constants.RGBA!==0x1908||constants.INVALID_INDEX!==0xffffffff)
    throw Error('WebGL enum table unavailable')
  return constants
}

export async function buildD3D12(directory: string,intermediates: string,{shaders=true,dxc=shaders}: BuildOptions={}): Promise<void> {
  if(process.platform!=='win32'||process.arch!=='x64')throw Error('Requires x64 Windows')
  const out=resolve(directory),work=resolve(intermediates)
  mkdirSync(out,{recursive:true})
  mkdirSync(work,{recursive:true})
  writeFileSync(resolve(out,'gea-webgl.json'),JSON.stringify(webglEnums()))
  await compile(out,work)
  if(shaders)await buildShaders(out,work)
  if(dxc)installDxc(out,work)
  installStreamline(out,fileURLToPath(new URL('.',import.meta.url)))
  buildWgsl(out,work)
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const [out,work]=process.argv.slice(2).filter(s=>!s.startsWith('--'))
  const shaders=!process.argv.includes('--no-shaders')
  await buildD3D12(out??'coverage/d3d12',work??'coverage/d3d12-build',
    {shaders,dxc:shaders&&!process.argv.includes('--no-dxc')})
}
