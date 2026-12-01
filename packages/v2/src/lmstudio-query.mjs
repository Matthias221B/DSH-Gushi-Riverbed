import http from 'node:http';

// The query model sees only the current utterance and its trusted time. It
// never receives old records, candidate lists, hearts/stars or source bodies.
export const QUERY_SYSTEM_PROMPT=`你是本机聊天原文检索的查询转换器，不是聊天回答者，也不是记忆评价者。
任务：根据当前一句发言，提出能在过去聊天的原话中核查的、并列的字面查找表达。可以利用语义理解，覆盖同一话题的口语说法、相关动作和先前行为；不要只把当前整句照抄或机械改写。
你没有看到过去记录，不知道任何旧经历是否发生。不得补写具体旧事，不得凭空增加具体人名、物品名称、地点或食物名称。不得评价经历的价值、重要性、情感、感受、偏好，不得给建议，不得解释鱼鱼，不得生成分数、等级或优先顺序。
输出只有JSON对象clauses。每个子句的all是必须在同一原文块中同时出现的短字符串；子句之间是并集，顺序无优先含义。表达尽量使用自然原话可能出现的短词或动作片段，不要只用抽象类别名。不要将回忆指令或相对时间词强行AND进原文；时间范围由程序单独核对。
sources可省略：human是人类自己的发言，assistant是助手正文/思考，tool是工具文字，control是系统控制文字。sources只表示说话者/生产者；可按当前句的指代提出来源假设，不能按来源评价价值。没有依据时省略来源限制。
当前输入是人类发言。若它是通用知识、编程等不需要个人过去记录的问题，或没有可核实的历史关联线索，返回空clauses。不要为了凑结果而扩展。
只提出查找假设，不给出候选记忆，不决定向鱼鱼展示哪些旧事，不输出解释。/no_think`;

export const QUERY_SCHEMA={type:'object',additionalProperties:false,required:['clauses'],properties:{clauses:{type:'array',maxItems:8,items:{type:'object',additionalProperties:false,required:['all'],properties:{all:{type:'array',minItems:1,maxItems:3,items:{type:'string',minLength:1,maxLength:32}},sources:{type:'array',minItems:1,maxItems:4,items:{type:'string',enum:['human','assistant','tool','control']}}}}}}};

// Generic revision after the first live model merely echoed its input. It
// contains no target-food/example vocabulary and is evaluated across topics.
export const QUERY_PROMPT_REVISION_2=`你只做一件事：把人类当前发言转换成“补充查找旧原话”的短表达。当前整句已经由程序单独查找，不要再次输出当前整句。
先理解当前话题和动作，再提出同一话题里不同的、可能先前发生的动作或准备过程的口语片段。旧原话不一定含当前句里的对象名；不要只替换同义词，也不要只给抽象主题名。片段不是事实断言。
每个子句all列出同一文字块必须同时包含的短字符串；不同子句取并集。使用短动词/过程片段，不把人称、语气词和相对时间强粘在动作上。若需同时查几个条件，用all分开。最多8个并列子句，顺序不表示优先。
sources可省略。human=人类原话；assistant=助手原话/思考；tool=工具文字；control=控制文字。按当前指代提出来源假设：“我”指当前人类，“你”指助手。第三人称或没有来源根据时不硬限定。来源不是价值等级。
你没有看过旧记录。不得凭空发明具体食物、人物、物品、地点或旧事；不得判断过去感受、重要性、偏好；不得推荐怎样回应或给分排序。只输出查询JSON，不回答当前发言。
纯知识、纯技术问题或明确不涉及真实过去的内容，可返回空clauses。其余情况也允许不确定时返回空，不凑结果。时间范围由程序处理。/no_think`;

export const QUERY_TERMS_PROMPT=`你是本机全文查找的关键词扩展器。输入是人类当前发言，不是过去档案。
理解当前话题，给出可能帮助找到相关旧原话的并列关键词、相关事物名称、短动作片段。可以用当前句中没有出现的关联词；它们只是查找猜测，不代表说话者真的经历过任何事。不要只复述整句或只做同义改写。
当前原句已经由程序单独搜索，你只补充简短表达。最多12项，每项是词或短片段。所有项取并集，不排序推荐；不要给分，不挑重要经历。
不得评价鱼鱼的经历价值、感受、情感、偏好，不解释过去，不给回应建议，不编写旧事叙述或出处。你没有看到旧档案。由程序保留全部命中并逐字核对。
如果只是一般知识、代码问题，或明确不涉及个人真实过去的内容，返回空terms；无可核实的查找方向也可以为空，不凑结果。
只输出JSON对象terms，其值是字符串数组。/no_think`;
export const TERMS_SCHEMA={type:'object',additionalProperties:false,required:['terms'],properties:{terms:{type:'array',maxItems:12,items:{type:'string',minLength:1,maxLength:16}}}};

export const QUERY_PLAN_PROMPT=`你只辅助查找聊天原文，不回答用户，也不解释旧经历。你没看到任何旧档案。
先判断当前发言是否给真实个人过去提供查找入口：本人生活活动、相关事物、回忆或纠正可以查；独立的一般知识/代码问题、明确只谈虚构且不联系本人过去时不扩展。
只输出查询假设JSON。should_search表示是否补充查找，false时三个词组都为空。source表示拟查原话来源：当前说“我”指人类本人可用human，指助手自己可用assistant，第三人称或无依据用any。来源不是价值等级。
topics给核心话题短词；entities给该话题中可能相关的事物或对象名称；actions给不同的可观察动作、准备过程或状态的短动词片段，尽量短到能匹配口语，不把人称、时间和语气词粘在动作上。
三组可以包含输入里没有的关联词，都是待核实猜测，不代表旧事发生。不要全部围绕原词拼长词，不能只换同义句。三个组都取并集，组和项的顺序不代表优先。
仅扩展客观事物和动作。当前没有明确情绪内容时，不追加情感、心情、性格或价值词；当前本来在问感受时也不能替它解释过去。不得评价任何经历的意义、重要性、偏好，不给分排名，不推荐回答方式，不编事实和出处。
原始句已由程序另查一次；你只补充短词，不复制整句。输出之外不解释。/no_think`;
export const PLAN_SCHEMA={type:'object',additionalProperties:false,required:['should_search','source','topics','entities','actions'],properties:{should_search:{type:'boolean'},source:{type:'string',enum:['human','assistant','any']},topics:{type:'array',maxItems:3,items:{type:'string',minLength:1,maxLength:16}},entities:{type:'array',maxItems:6,items:{type:'string',minLength:1,maxLength:16}},actions:{type:'array',maxItems:4,items:{type:'string',minLength:1,maxLength:16}}}};

export const QUERY_SHORT_PLAN_PROMPT=`你为全文查找提出语义联想词，不叙述过去。当前句没有要求回忆也可以有日常关联；不知道旧记录是否存在，不等于不能提出查找假设。
先判断当前话题kind：日常关联=现实生活或可能牵到真实过去的事物/活动；一般问答=独立公共知识或代码问题、不借助个人过去也能回答；纯虚构=明确只讨论虚构且不联系本人过去；不确定=无法区分。
objects不是从当前句抄实体，而是联想这个话题中多种具体常见事物/对象的短名称，不反复给同一个主题词加修饰。actions是多种可观察动作的短动词或短片段，包括相关准备过程，尽量不用完整句、不粘人称和时态。两组全部并列取并集，不排序、不精选记忆。可以为空。
这些词仅是查询假设，不代表以前发生过。你没有旧档案，不能评价任何经历的价值、情感、重要性、偏好，不给建议，不解释鱼鱼，不编旧事或出处。当前未提感受时，不另加心情、人格或意义词。
只输出kind、objects、actions的JSON。/no_think`;
export const SHORT_PLAN_SCHEMA={type:'object',additionalProperties:false,required:['kind','objects','actions'],properties:{kind:{type:'string',enum:['日常关联','一般问答','纯虚构','不确定']},objects:{type:'array',maxItems:16,items:{type:'string',minLength:1,maxLength:12}},actions:{type:'array',maxItems:4,items:{type:'string',minLength:1,maxLength:12}}}};

function address(baseURL){
 const url=new URL(baseURL);if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||url.username||url.password||url.search||url.hash||!['','/','/v1','/v1/'].includes(url.pathname))throw new Error('LM Studio endpoint must be explicit HTTP 127.0.0.1, no credentials or redirect');
 return {hostname:'127.0.0.1',port:Number(url.port||80)};
}
export function loopbackJSON(baseURL,path,{method='GET',body,signal,timeoutMs=60000,maxResponseBytes=262144}={}){
 const target=address(baseURL);if(!['/v1/models','/v1/chat/completions','/api/v0/models'].includes(path))throw new Error('local query endpoint outside allowlist');
 const payload=body===undefined?null:Buffer.from(JSON.stringify(body));
 return new Promise((resolve,reject)=>{
  const request=http.request({...target,path,method,agent:false,signal,headers:payload?{'content-type':'application/json','content-length':payload.length}:{}},response=>{
   const chunks=[];let bytes=0;response.on('data',chunk=>{bytes+=chunk.length;if(bytes>maxResponseBytes){request.destroy(new Error('local response capacity exceeded'));return;}chunks.push(chunk);});
   response.on('error',reject);response.on('end',()=>{const text=Buffer.concat(chunks).toString('utf8');if(response.statusCode<200||response.statusCode>=300){reject(Object.assign(new Error('LM Studio HTTP '+response.statusCode),{status:response.statusCode,responseText:text.slice(0,2048)}));return;}
    try{resolve(JSON.parse(text));}catch{reject(new Error('LM Studio response was not JSON'));}});
  });request.setTimeout(timeoutMs,()=>request.destroy(new Error('local model request timed out')));request.on('error',reject);if(payload)request.write(payload);request.end();
 });
}
export function createLmStudioQuery({baseURL='http://127.0.0.1:1234',model,maxTokens=512,timeoutMs=60000,transport=loopbackJSON,onTrace,systemPrompt=QUERY_SYSTEM_PROMPT,format='clauses',temperature=0.2,presencePenalty=0}={}){
 address(baseURL);if(typeof model!=='string'||!model||!Number.isSafeInteger(maxTokens)||maxTokens<64||maxTokens>1024)throw new TypeError('explicit model and bounded output capacity required');
 if(!['clauses','terms','semantic-plan','short-plan'].includes(format)||!Number.isFinite(temperature)||temperature<0||temperature>2||!Number.isFinite(presencePenalty)||presencePenalty<0||presencePenalty>2)throw new Error('unknown query output contract or sampling configuration');let busy=false;let calls=0;
 const run=async({query,now,signal})=>{
  if(busy)throw new Error('local query model already busy');if(typeof query!=='string'||!query.length||query.length>2048||!Number.isSafeInteger(now))throw new Error('current input exceeds local query capacity or lacks trusted time');signal?.throwIfAborted();
  const request={model,messages:[{role:'system',content:systemPrompt},{role:'user',content:JSON.stringify({current_utterance:query,utterance_time:new Date(now).toISOString(),time_zone:'Asia/Hong_Kong'})}],
   temperature,presence_penalty:presencePenalty,seed:417,max_tokens:maxTokens,stream:false,response_format:{type:'json_schema',json_schema:{name:'literal_search_hypotheses',strict:true,schema:format==='short-plan'?SHORT_PLAN_SCHEMA:format==='semantic-plan'?PLAN_SCHEMA:format==='terms'?TERMS_SCHEMA:QUERY_SCHEMA}}};
  busy=true;calls++;const started=performance.now();
  try{
   const response=await transport(baseURL,'/v1/chat/completions',{method:'POST',body:request,signal,timeoutMs});
   onTrace?.({request,response,elapsedMs:performance.now()-started,endpoint:baseURL,queryOnly:true,oldSourceTextSent:false});
   const choice=response.choices?.[0];if(choice?.finish_reason!=='stop')throw new Error('local query output incomplete: '+choice?.finish_reason);
   const text=choice.message?.content;if(typeof text!=='string')throw new Error('local query returned no textual JSON');
   const value=JSON.parse(text);
   if(format==='short-plan'){
    if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!['kind','objects','actions'].includes(k))||!['日常关联','一般问答','纯虚构','不确定'].includes(value.kind))throw new Error('short query plan outside contract');
    for(const [key,limit] of [['objects',16],['actions',4]])if(!Array.isArray(value[key])||value[key].length>limit||value[key].some(term=>typeof term!=='string'||!term.length||term.length>12))throw new Error('short query term outside capacity');
    return {clauses:['日常关联','不确定'].includes(value.kind)?[...new Set([...value.objects,...value.actions])].map(term=>({all:[term]})):[]};
   }
   if(format==='semantic-plan'){
    if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!['should_search','source','topics','entities','actions'].includes(k))||typeof value.should_search!=='boolean'||!['human','assistant','any'].includes(value.source))throw new Error('local query plan outside contract');
    for(const [key,limit] of [['topics',3],['entities',6],['actions',4]])if(!Array.isArray(value[key])||value[key].length>limit||value[key].some(term=>typeof term!=='string'||!term.length||term.length>16))throw new Error('local query plan term outside capacity');
    if(!value.should_search&&[...value.topics,...value.entities,...value.actions].length)throw new Error('inconsistent no-search query plan');
    return {clauses:value.should_search?[...new Set([...value.topics,...value.entities,...value.actions])].map(term=>({all:[term],...value.source==='any'?{}:{sources:[value.source]}})):[]};
   }
   const field=format==='terms'?'terms':'clauses';if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>k!==field)||!Array.isArray(value[field]))throw new Error('local query output outside query-only contract');
   if(format==='terms'){
    if(value.terms.length>12||value.terms.some(term=>typeof term!=='string'||!term.length||term.length>16))throw new Error('local query term outside capacity');
    return {clauses:[...new Set(value.terms)].map(term=>({all:[term]}))};
   }
   // The existing evidence-search validator applies the complete clause and
   // source checks. No response repair, guessed query or automatic retry.
   return value;
  }finally{busy=false;}
 };
 return {run,get status(){return {busy,calls,model,baseURL,maxTokens,timeoutMs,concurrency:1};}};
}
