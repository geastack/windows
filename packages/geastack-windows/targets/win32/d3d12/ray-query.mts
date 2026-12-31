export {prepareRayQuery,lowerRayQuery} from '../../../../../../core/packages/host/gpu/ray-query.mts'
import type {Driver} from './driver.mts'

declare const sceneHandle: unique symbol
export interface RayScene {
  readonly [sceneHandle]: true
  readonly triangleCount: number
}
/** GEA_ray_query: inline ray queries against one bound triangle scene. */
export interface RayQuery {
  readonly scene: RayScene | null
  createScene(positions: Float32Array, indices?: Uint32Array | Uint16Array | Uint8Array | null): RayScene
  bindScene(scene: RayScene | null): void
  deleteScene(scene: RayScene | null): void
}

// The optional fragment shader API is enabled by the application and only
// when the adapter supports inline ray queries. No scene format is assumed.
export function createRayQuery(gl: {isContextLost(): boolean},{api,check,ptr}: Driver): RayQuery{
  let next=1,bound: RayScene|null=null
  const scenes=new Map<RayScene,number>()
  function assertScene(scene: RayScene) {
    const id=scenes.get(scene)
    if(gl.isContextLost()||id===undefined)throw Error('Invalid ray scene')
    return id
  }
  return {
    createScene(positions: Float32Array,source: Uint32Array|Uint16Array|Uint8Array|null=null){
      let indices: Uint32Array|null=null
      if(gl.isContextLost())throw Error('D3D12 context closed')
      if(!(positions instanceof Float32Array)||positions.length%3||!positions.length)
        throw TypeError('Expected tightly packed Float32 xyz positions')
      if(source instanceof Uint32Array)indices=source
      else if(source!==null){
        if(!(source instanceof Uint16Array||source instanceof Uint8Array))
          throw TypeError('Expected unsigned indices')
        indices=Uint32Array.from(source)
      }
      const n=positions.length/3,ix=indices?.length??0
      if(n>0x7fffffff||ix>0x7fffffff||(ix||n)%3||indices&&!ix)
        throw RangeError('Expected a complete triangle list')
      const id=next++
      check(api.dxRayBuild(id,n,ptr(positions),ix,indices?ptr(indices):0n))
      const scene=Object.freeze({triangleCount:(ix||n)/3}) as RayScene
      scenes.set(scene,id)
      return scene
    },
    bindScene(scene: RayScene|null){
      if(gl.isContextLost())throw Error('D3D12 context closed')
      check(api.dxRayBind(scene===null?0:assertScene(scene)))
      bound=scene
    },
    get scene(){return bound},
    deleteScene(scene: RayScene|null){
      if(!scene)return
      check(api.dxRayDelete(assertScene(scene)))
      if(scene===bound)bound=null
      scenes.delete(scene)
    }
  }
}
