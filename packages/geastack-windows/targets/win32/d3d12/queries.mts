// WebGL2 query objects and EXT_disjoint_timer_query_webgl2 on D3D12 query
// heaps. Following the WebGL 2.0 specification, a result never becomes
// available in the task that ended the query: availability is re-evaluated
// only after control has returned to the event loop, and polling it never
// blocks. Reading QUERY_RESULT waits for the GPU when necessary.
const ANY_SAMPLES_PASSED=0x8c2f,ANY_SAMPLES_PASSED_CONSERVATIVE=0x8d6a
const TRANSFORM_FEEDBACK_PRIMITIVES_WRITTEN=0x8c88
const QUERY_COUNTER_BITS_EXT=0x8864,CURRENT_QUERY=0x8865,QUERY_RESULT=0x8866,QUERY_RESULT_AVAILABLE=0x8867
const TIME_ELAPSED_EXT=0x88bf,TIMESTAMP_EXT=0x8e28,GPU_DISJOINT_EXT=0x8fbb
import type {Driver} from './driver.mts'
import type {Gl} from './gl.mts'

export const TIMER_EXTENSION='EXT_disjoint_timer_query_webgl2'

class WebGLQuery {}

/** EXT_disjoint_timer_query_webgl2. */
export interface TimerQuery {
  readonly QUERY_COUNTER_BITS_EXT: 0x8864
  readonly CURRENT_QUERY_EXT: 0x8865
  readonly QUERY_RESULT_EXT: 0x8866
  readonly QUERY_RESULT_AVAILABLE_EXT: 0x8867
  readonly TIME_ELAPSED_EXT: 0x88bf
  readonly TIMESTAMP_EXT: 0x8e28
  readonly GPU_DISJOINT_EXT: 0x8fbb
  queryCounterEXT(query: WebGLQuery, target: GLenum): void
}
/** Hook through which transform feedback reports primitives to TRANSFORM_FEEDBACK_PRIMITIVES_WRITTEN queries. */
export interface PrimitiveCounter {
  enabled: boolean
  enable(): void
  /** Adds primitives written by the transform feedback draw just recorded. */
  reportPrimitivesWritten(count: number): void
}
export interface QueryObjects {
  transformFeedback: PrimitiveCounter
  timer?: TimerQuery
}
type Slot='samples'|'primitives'|'time'
interface QueryRecord {id: number, target: number, state: 'new'|'active'|'ended', count: number, result: number|null, endEpoch: number, deleted: boolean}

export function installQueryObjects(gl: Gl,driver: Driver,register: (name: string,extension: object)=>void): QueryObjects {
  const {api,check,ptr}=driver
  const support=api.dxQuerySupport()
  const out=new Float64Array(1),outPtr=ptr(out)
  const records=new WeakMap<object,QueryRecord>(),active=new Map<Slot,object>()
  let next=1,epoch=0,scheduled=false
  function schedule(){
    if(scheduled)return
    scheduled=true
    setImmediate(()=>{scheduled=false;epoch++}).unref()
  }
  function record(query: object|null){
    const r=query&&records.get(query)
    if(!r||r.deleted)throw Error('INVALID_OPERATION: invalid or deleted WebGLQuery')
    return r
  }
  // ANY_SAMPLES_PASSED and its conservative variant share one binding.
  function slotOf(target: number): Slot{
    switch(target){
      case ANY_SAMPLES_PASSED:case ANY_SAMPLES_PASSED_CONSERVATIVE:return 'samples'
      case TRANSFORM_FEEDBACK_PRIMITIVES_WRITTEN:return 'primitives'
      case TIME_ELAPSED_EXT:if(support&2)return 'time'
    }
    throw Error('INVALID_ENUM: unsupported query target 0x'+Number(target).toString(16))
  }
  function finish(r: QueryRecord){
    r.state='ended'
    r.result=null
    r.endEpoch=epoch
    schedule()
  }
  // Transform feedback owns primitive counting. Until it enables this
  // hook, TRANSFORM_FEEDBACK_PRIMITIVES_WRITTEN queries are rejected.
  const transformFeedback: PrimitiveCounter={
    enabled:false,
    enable(){transformFeedback.enabled=true},
    reportPrimitivesWritten(count){
      const query=active.get('primitives')
      const r=query&&records.get(query)
      if(r)r.count+=count
    }
  }
  gl.createQuery=()=>{
    const query=new WebGLQuery()
    records.set(query,{id:next++,target:0,state:'new',count:0,result:null,endEpoch:0,deleted:false})
    return query
  }
  gl.isQuery=query=>{
    const r=query&&records.get(query)
    return !!r&&!r.deleted&&r.target!==0
  }
  gl.deleteQuery=query=>{
    const r=query&&records.get(query)
    if(!r||r.deleted)return
    for(const [slot,q] of active)if(q===query)active.delete(slot)
    if(r.target!==TRANSFORM_FEEDBACK_PRIMITIVES_WRITTEN&&r.target)check(api.dxQueryDelete(r.id))
    r.deleted=true
  }
  gl.beginQuery=(target,query)=>{
    const slot=slotOf(target),r=record(query)
    if(active.has(slot))throw Error('INVALID_OPERATION: a query is already active for this target')
    if(r.state==='active')throw Error('INVALID_OPERATION: query is already active')
    if(r.target&&r.target!==target)throw Error('INVALID_OPERATION: query was used with another target')
    if(slot==='primitives'){
      if(!transformFeedback.enabled)throw Error('TRANSFORM_FEEDBACK_PRIMITIVES_WRITTEN queries need transform feedback')
      r.count=0
    }else check(api.dxQueryBegin(r.id,slot==='samples'?1:2))
    r.target=target
    r.state='active'
    r.result=null
    active.set(slot,query)
  }
  gl.endQuery=target=>{
    const slot=slotOf(target),query=active.get(slot)
    const r=query&&records.get(query)
    if(!r||r.target!==target)throw Error('INVALID_OPERATION: no active query for this target')
    if(slot!=='primitives')check(api.dxQueryEnd(r.id))
    active.delete(slot)
    finish(r)
    if(slot==='primitives')r.result=r.count
  }
  gl.getQuery=(target,pname)=>{
    if(pname===QUERY_COUNTER_BITS_EXT){
      if((target===TIME_ELAPSED_EXT||target===TIMESTAMP_EXT)&&support&2)return 64
      throw Error('INVALID_ENUM: QUERY_COUNTER_BITS_EXT needs a timer target')
    }
    if(pname!==CURRENT_QUERY)throw Error('INVALID_ENUM: unsupported query parameter')
    if(target===TIMESTAMP_EXT&&support&2)return null
    const query=active.get(slotOf(target))
    return query&&records.get(query)?.target===target?query:null
  }
  function poll(r: QueryRecord,block: boolean){
    if(r.result!==null)return true
    let status=check(api.dxQueryResult(r.id,block?1:0,outPtr))
    // A browser submits pending work when the task ends. Do the same on
    // the first poll after that point instead of keeping it until present.
    if(status===3){
      check(api.dxFlush())
      status=check(api.dxQueryResult(r.id,0,outPtr))
    }
    if(status!==1)return false
    r.result=out[0]
    return true
  }
  gl.getQueryParameter=(query,pname)=>{
    const r=record(query)
    if(r.state!=='ended')throw Error('INVALID_OPERATION: query has not ended')
    switch(pname){
      case QUERY_RESULT_AVAILABLE:return epoch>r.endEpoch&&poll(r,false)
      case QUERY_RESULT:poll(r,true);return r.result
      default:throw Error('INVALID_ENUM: unsupported query parameter')
    }
  }
  if(!(support&2))return {transformFeedback}
  const timer: TimerQuery={
    QUERY_COUNTER_BITS_EXT,CURRENT_QUERY_EXT:CURRENT_QUERY,QUERY_RESULT_EXT:QUERY_RESULT,
    QUERY_RESULT_AVAILABLE_EXT:QUERY_RESULT_AVAILABLE,TIME_ELAPSED_EXT,TIMESTAMP_EXT,GPU_DISJOINT_EXT,
    queryCounterEXT(query,target){
      if(target!==TIMESTAMP_EXT)throw Error('INVALID_ENUM: queryCounterEXT needs TIMESTAMP_EXT')
      const r=record(query)
      if(r.state==='active')throw Error('INVALID_OPERATION: query is active')
      if(r.target&&r.target!==TIMESTAMP_EXT)throw Error('INVALID_OPERATION: query was used with another target')
      check(api.dxQueryCounter(r.id))
      r.target=TIMESTAMP_EXT
      finish(r)
    }
  }
  const getParameter=gl.getParameter
  gl.getParameter=k=>{
    if(k===GPU_DISJOINT_EXT)return api.dxQueryDisjoint()!==0
    if(k===TIMESTAMP_EXT){
      const ns=api.dxQueryClock()
      if(ns<0)check(0)
      return ns
    }
    return getParameter(k)
  }
  register(TIMER_EXTENSION,timer)
  return {transformFeedback,timer}
}
