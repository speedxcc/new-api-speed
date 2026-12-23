import {readFileSync,renameSync,writeFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'

export const location='/policy/settings.json'
export function validate(input, allowed){
  const bad=()=>{throw Error('invalid_policy')}
  if(!input||typeof input!=='object')bad()
  const {threshold,hours,enabled,users,version}=input
  if(!Number.isSafeInteger(version)||version<1||typeof enabled!=='boolean'||!Number.isInteger(threshold)||threshold<2||threshold>100||
    !Number.isInteger(hours)||hours<1||hours>168)bad()
  const {tiered=false,temporaryAt=2,minutes=1440}=input
  if(typeof tiered!=='boolean'||!Number.isInteger(temporaryAt)||temporaryAt<2||temporaryAt>99||
    (tiered&&temporaryAt>=threshold)||!Number.isInteger(minutes)||minutes<1||minutes>525600)bad()
  if(!Array.isArray(users)||users.length>100||new Set(users).size!==users.length||
     users.some(id=>!allowed.has(id))||(enabled&&!users.length))bad()
  return {version,tiered,temporaryAt,minutes,threshold,hours,enabled,users}
}
export function readPolicy(path=location){
  return JSON.parse(readFileSync(path,'utf8'))
}
function persist(value,path){
  const tmp=path+'.'+randomUUID()
  writeFileSync(tmp,JSON.stringify(value),{mode:0o600,flag:'wx',flush:true})
  renameSync(tmp,path)
}
export function loadPolicy(defaults,allowed,path=location){
  try{
    const live=readPolicy(path)
    const value=validate(live,allowed)
    if(live.history)value.history=live.history
    return value
  }catch(err){
    if(err.code!=='ENOENT')throw err
    const initial=validate({...defaults,users:[...allowed.keys()],version:1},allowed)
    persist(initial,path)
    return initial
  }
}
export function savePolicy(input,allowed,actor,path=location){
  if(!input||Object.keys(input).some(k=>!['version','tiered','temporaryAt','minutes','threshold','hours','enabled','users'].includes(k)))throw Error('invalid_policy')
  const live=readPolicy(path)
  const value=validate({tiered:live.tiered,temporaryAt:live.temporaryAt,minutes:live.minutes,...input},allowed)
  if(value.version!==live.version)throw Error('stale_policy')
  const time=Math.floor(Date.now()/1000)
  const edited=Object.keys(value).filter(k=>JSON.stringify(value[k])!==JSON.stringify(live[k]))
  if(!edited.length)return loadPolicy({},allowed,path)
  const next={...value,version:value.version+1}
  next.history=[{actor,time,version:next.version,edited,tiered:next.tiered,temporaryAt:next.temporaryAt,minutes:next.minutes,threshold:next.threshold,hours:next.hours,enabled:next.enabled},...(live.history??[])].slice(0,30)
  // Preserve the previous file format on upgraded volumes for joint rollback.
  persist('groups' in live ? {...next,groups:[],phrases:[]} : next,path)
  return next
}
