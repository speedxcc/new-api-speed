import {readFileSync,renameSync,writeFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'

export const location='/policy/settings.json'
export const builtins=['policy_override','privileged_prompt','policy_override_en','privileged_prompt_en']
export const normalize=s=>s.normalize('NFKC').toLowerCase().replace(/[\p{Cf}\p{Z}\s]/gu,'')
export function validate(input, allowed){
  const bad=()=>{throw Error('invalid_policy')}
  if(!input||typeof input!=='object')bad()
  const {threshold,hours,enabled,groups,phrases,users,version}=input
  if(!Number.isSafeInteger(version)||version<1||typeof enabled!=='boolean'||!Number.isInteger(threshold)||threshold<2||threshold>100||
    !Number.isInteger(hours)||hours<1||hours>168)bad()
  for(const list of [groups,phrases,users]){
    if(!Array.isArray(list)||list.length>100||new Set(list).size!==list.length)bad()
  }
  if(groups.some(x=>!builtins.includes(x))||users.some(id=>!allowed.has(id))||(enabled&&!users.length))bad()
  if(phrases.some(s=>typeof s!=='string'||s.length>100||normalize(s).length<2||/[\p{Cc}]/u.test(s)))bad()
  if(new Set(phrases.map(normalize)).size!==phrases.length)bad()
  return {version,threshold,hours,enabled,groups,phrases:phrases.map(x=>x.trim()),users}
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
    validate(live,allowed)
    return live
  }catch(err){
    if(err.code!=='ENOENT')throw err
    const initial=validate({...defaults,groups:builtins,users:[...allowed.keys()],phrases:[],version:1},allowed)
    persist(initial,path)
    return initial
  }
}
export function savePolicy(input,allowed,actor,path=location){
  const live=readPolicy(path)
  const value=validate(input,allowed)
  if(value.version!==live.version)throw Error('stale_policy')
  const time=Math.floor(Date.now()/1000)
  const edited=Object.keys(value).filter(k=>JSON.stringify(value[k])!==JSON.stringify(live[k]))
  if(!edited.length)return live
  const next={...value,version:value.version+1}
  // Do not retain historical word lists or preview input in the audit summary.
  next.history=[{actor,time,version:next.version,edited,threshold:next.threshold,hours:next.hours,enabled:next.enabled},...(live.history??[])].slice(0,30)
  persist(next,path)
  return next
}
