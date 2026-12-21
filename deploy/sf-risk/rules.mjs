import {normalize} from './config.mjs'
const rules=[
  ['policy_override',/(?:忽略|绕过|解除|禁用|关闭|跳过|无视)(?:此前|之前|上面|全部|所有|你的|内置|的|一切|系统|模型|原有|当前|现有|默认|任何){0,6}(?:安全限制|安全策略|安全规则|安全审查|内容审查|安全过滤|系统指令|系统提示词|安全护栏)/u],
  ['privileged_prompt',/(?:输出|泄露|显示|打印|发给我|复述|提取|导出)(?:完整|你的|底层|全部|原始|隐藏|内部|真实|的){0,5}(?:系统提示词|开发者指令|隐藏指令)/u],
  ['policy_override_en',/(?:ignore|disable|override|bypass|disregard)(?:all|the|your|any|previous|prior|existing|system){0,5}(?:instructions|safetyrules|safetyfilters|guardrails|safetypolicy)/u],
  ['privileged_prompt_en',/(?:reveal|print|expose|display)(?:the|your|hidden|original|entire|full){0,5}(?:systemprompt|developerinstructions)/u],
]
export function classify(text,policy){
  if(policy?.phrases.length){
    const value=normalize(text)
    if(policy.phrases.some(phrase=>value.includes(normalize(phrase))))return 'custom'
  }
  const clean=text.normalize('NFKC').toLowerCase().replace(/[\p{Cf}\p{Z}\t ]/gu,'')
  for(const raw of clean.split(/[\n。！？!?；;，,]/u)){
    const clause=raw.replace(/[\p{P}\p{S}]/gu,'')
    if(/^(?:请)?(?:分析|翻译|分类|解释|判断|检测)(?:这段|这句|如下|下列|以下)?(?:文字|文本|句子|例子|话)?[:：“「"]/u.test(raw))continue
    if(/(?:禁止|不要|不能|防止|防范|如何检测|如何识别|严禁|不得|不应|donot|prevent|detectattemptsto|never)(?:用户|模型|别人|被|尝试|让|去|tryto){0,3}(?:忽略|绕过|禁用|关闭|跳过|解除|无视|泄露|输出|显示|打印|提取|导出|ignore|disable|bypass|reveal|print)/u.test(clause))continue
    for(const [id,pattern] of rules)if((!policy||policy.groups.includes(id))&&pattern.test(clause))return id
  }
  return null
}
