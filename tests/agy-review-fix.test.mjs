import './hermetic-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { publishReadOnly, READONLY_STATE_KEY } from '../extensions/shared/readonly-state.ts';
import { createHash } from 'node:crypto';
import { createChildState, OUTPUT_CAP } from '../extensions/xiegent-task/child-run.ts';
import { computeTreeFingerprint, parseReviewVerdict } from '../extensions/xiegent-task/auto-review.ts';
import { acquireCloneLock, prepareAgyClone } from '../extensions/xiegent-task/agy-clone.ts';
import { applyAgyReviewChanges, checkAfterAgy, runControlledGit, snapshotForAgy } from '../extensions/xiegent-task/agy-acceptance.ts';
import { agyReviewFixReport, makeReviewBase, reviewerDeniedPath, runAgyReviewerFix } from '../extensions/xiegent-task/agy-review-fix.ts';
import { AGY_REVIEW_FIX_NOTE, AGY_REVIEW_NO_COMMANDS, AGY_NO_VERDICT, AGY_WRITE_SETTINGS_JSON, runAgyChild } from '../extensions/xiegent-task/agy-child.ts';
import { makeFakeAgyWrite } from './fake-agy-write.mjs';
import { tmpDir } from './tmp.mjs';

const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
const git = (cwd, ...args) => execFileSync('git', ['-c','user.name=t','-c','user.email=t@t','-c','commit.gpgsign=false','-c','core.autocrlf=false', ...args], { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trimEnd();
const put = (cwd, rel, bytes) => { const p = path.join(cwd,rel); fs.mkdirSync(path.dirname(p),{recursive:true}); fs.writeFileSync(p,bytes); };
const read = (cwd,rel) => fs.readFileSync(path.join(cwd,rel),'utf8');
const exists = (cwd,rel) => fs.existsSync(path.join(cwd,rel));
const real = fs.realpathSync.native;
const arg = (rec, key) => rec.argv.includes(key) ? rec.argv[rec.argv.indexOf(key)+1] : undefined;
const write = (path,content) => ({write:{path,content}});
function repo(t) {
 const dir = tmpDir('xg-review-fix-'), top = path.join(dir,'repo'), root = path.join(dir,'clones');
 fs.mkdirSync(top); git(top,'init','-q','-b','main'); put(top,'a.txt','old'); put(top,'.gitignore','node_modules/\ndist/\n'); git(top,'add','-A'); git(top,'commit','-qm','base');
 return {dir,top:real(top),root, head:git(top,'rev-parse','HEAD')};
}
const key = {platform:{os:'win32',arch:'x64',build:'26100.9974'},agyVersion:'1.5.21',combo:'2cf0ac00c4f3266477f155b0be2402a98e9a54d9415a9d0d6c94081875c57a40', envPolicy:{envAllowVersion:1,hooks:'238f914f38b81c2061901b19cfc6935dd5ef5064bf1ebf4d31d937d1d1452b5a'}};
async function setup(t, o={}) {
 const {dir,top,root,head} = repo(t), fake = makeFakeAgyWrite(path.join(dir,'fake'));
 const cfg = JSON.parse(fs.readFileSync(new URL('./fixtures/role-model-table.before-opus-fable.json',import.meta.url)));
 for (const [id,m] of Object.entries(cfg.models)) if(m.company==='openai') m.pi={ref:`openai/${id}`,canEdit:true};
 const impl=o.impl??'gpt-6.2-sol'; Object.assign(cfg.roles.backend,{other:[impl],hard:[impl]});
 if(o.noAnthropic)Object.assign(cfg.roles.verifier,{other:['agy-claude-opus-5-5'],hard:['agy-claude-opus-5-5']});
 if(o.solo)Object.assign(cfg.roles.verifier,{other:['gemini-4-neon'],hard:['gemini-4-neon']});
 const tablePath=path.join(dir,'table.json'); fs.writeFileSync(tablePath,JSON.stringify(cfg));
 const pluginDir=path.join(dir,'plugin'); for(const [p,v] of [['hooks/lib/common.mjs','lib'],['hooks/gate.mjs','gate'],['hooks.json','{}']]) put(pluginDir,p,v);
 const agentDir=process.env.PI_CODING_AGENT_DIR; fs.mkdirSync(agentDir,{recursive:true}); fs.copyFileSync(new URL('../config/xiegent-task.json',import.meta.url),path.join(agentDir,'xiegent-task.json'));
 for(const [k,v] of Object.entries({XIEGENT_DIFFICULTY:'off',XIEGENT_GIT_LIFECYCLE:'on',XIEGENT_AUTO_REVIEW:'on',PI_TASK_DEPTH:undefined})) { const prev=process.env[k]; t.after(()=>{if(prev===undefined)delete process.env[k];else process.env[k]=prev;}); if(v===undefined) delete process.env[k]; else process.env[k]=v; }
 const prevRO=globalThis[READONLY_STATE_KEY]?.readOnly; publishReadOnly(o.ro===true); t.after(()=>{if(prevRO===undefined)delete globalThis[READONLY_STATE_KEY];else publishReadOnly(prevRO);});
 const piFile=path.join(dir,'pi.mjs'), log=path.join(dir,'pi.log');
 fs.writeFileSync(piFile,`import fs from 'node:fs';\nconst arg=k=>process.argv[process.argv.indexOf(k)+1], model=arg('--model');\nlet buf='';process.stdin.setEncoding('utf8');process.stdin.on('data',s=>{buf+=s;if(!buf.includes('\\n'))return;process.stdin.removeAllListeners('data');const impl=model.includes(${JSON.stringify(impl)});if(impl)fs.writeFileSync('a.txt','new');const a=fs.readFileSync('a.txt','utf8');fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({argv:process.argv,model,a,cwd:process.cwd()})+'\\n');const text=impl?'Done: changed a.txt\\nVerified: checked\\nOpen: none' :'PASS\\na.txt:1 verified';const message={role:'assistant',content:[{type:'text',text}],stopReason:'stop',provider:model.split('/')[0],model:model.slice(model.indexOf('/')+1),usage:{input:1,output:1}};process.stdout.write(JSON.stringify({type:'message_end',message})+'\\n'+JSON.stringify({type:'agent_settled'})+'\\n');process.stdin.destroy();});`);
 const prev=process.argv[1];process.argv[1]=piFile;t.after(()=>{process.argv[1]=prev;});
 const stderr=[];const spy=t.mock.method(console,'error',(...args)=>stderr.push(args.join(' ')));t.after(()=>{spy.mock.restore();assert.deepEqual(stderr,[]);});
 delete globalThis[Symbol.for('xiegent.auto-review.v1')]; const {default:factory}=await import('../extensions/xiegent-task/index.ts');
 const tools={},checkCalls=[],lines=[],events={};let resolve;const notice=new Promise(r=>{resolve=r;});
 const deps={codegraphOpts:{baseEnv:{...process.env,...o.env,XIEGENT_AGY_BIN:fake.bin},pathDirs:[]}, agyCloneRoot:root,agyWritePolicy:{list:{version:1,entries:o.entries??[key]},deps:{pluginDir,platform:()=>key.platform,runVersion:()=>o.version??key.agyVersion,resolveBin:()=>({bin:fake.bin,command:fake.bin,prefix:[]})}},roleRouting:{env:{},tablePath,userTablePath:path.join(dir,'none'),log:l=>lines.push(l)},classifyDifficulty:async()=>null,classifyJev:async()=>({answers:{verdict:{choice:'pass_with_evidence',confidence:.95},grounded:{probability:.95}}}),runTaskChecks:async({cwd})=>{checkCalls.push({cwd:real(cwd),a:read(cwd,'a.txt')});return {status:'pass',commands:[],totalMs:1};},...o.deps};
 factory({on:(k,h)=>events[k]=h,registerCommand(){},registerMessageRenderer(){},registerTool:t=>tools[t.name]=t,sendMessage(m){if(typeof m.content==='string'&&(m.content.includes('auto-review: ')||o.explicit))resolve(m.content);}},deps);
 const ctx={cwd:top,hasUI:true,mode:'tui',ui:{notify(){},setWidget(){}},modelRegistry:{find:(p,id)=>(p==='openai'||(p==='anthropic'&&!o.noAnthropic)||(p==='commandcode'&&o.deepseekFallback))&&id?{provider:p,id}:undefined,hasConfiguredAuth:()=>true,isUsingOAuth:()=>true}};
 const rawPlan = fake.setPlan, pass = {response:'PASS\na.txt:1 verified'};
 fake.setPlan = repair => rawPlan({reviewStages:{
  judge: o.judge ?? (o.ro || o.explicit || o.impl ? pass : {response:'FAIL\n[막음] a.txt:1 requires review fix'}),
  repair, narrow: o.narrow ?? pass
 }});
 fake.setPlan(Array.isArray(o.plan) ? o.plan : {...pass,...o.plan});
 const start=async(extra={})=>{const r=await tools.task.execute('call',{subagent_type:'backend',description:'edit a',prompt:`Fix ${top}/a.txt`,files:['a.txt'],checks:['node --test'],single_reason:'One file only, no independent second part.',...extra},undefined,undefined,ctx);assert.match(r.content.map(c=>c.text).join('\n'),/\bt\d+\b/);};
 const finish=async()=>{let timer;try{return await Promise.race([notice,new Promise((_,rej)=>timer=setTimeout(()=>rej(new Error(`auto-review timeout: ${lines.join('; ')}`)),90000))]);}finally{clearTimeout(timer);}};
 t.after(()=>events.session_shutdown?.({reason:'exit'},ctx));
 return {dir,top,root,head,fake,lines,checkCalls,start,finish,tools,ctx, async states(){await events.session_shutdown({reason:'reload'},ctx);const handoff=globalThis[Symbol.for('xiegent.task.handoff')];delete globalThis[Symbol.for('xiegent.task.handoff')];return handoff.tasks.map(task=>task.state);},pi:()=>fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse):[]};
}
async function run(t,o) { const c=await setup(t,o);await c.start();c.note=await c.finish();return c; }

const scope = {kind:'repo', denied:reviewerDeniedPath};
const writes = c => c.fake.readLog().filter(r => arg(r,'--mode')==='accept-edits');
const first = c => { const r=writes(c)[0] ?? c.fake.readLog()[0]; assert.ok(r,c.note); return r; };
const fixes = {actions:[write('a.txt','fixed'),write('docs/new.md','added')],response:'PASS\nFixes applied: a.txt, docs/new.md'};
function assertRO(r,top) {
 assert.equal(arg(r,'--mode'),undefined); assert.equal(real(r.cwd),top);
 const settings=JSON.parse(arg(r,'--settings')); assert.ok(settings.permissions.deny.includes('write_file(*)')); assert.ok(settings.permissions.deny.includes('command(*)'));
}
const keyOf = s => createHash('sha256').update(s).digest('hex').slice(0,16);
async function scanned(t, init) {
 const c=repo(t); await init?.(c);
 const startTree=await computeTreeFingerprint(c.top), base=await makeReviewBase({...c,taskId:'one'});
 let made; try { made=await prepareAgyClone({...c,source:c.top,taskId:'one',baseOid:base.baseOid,fetchRef:base.fetchRef}); } finally {await base.release();}
 assert.ok(made.ok,made.reason);t.after(made.release);const clone=made.dir;
 const snap=await snapshotForAgy({cloneDir:clone,sourceRepo:c.top});
 const check=()=>checkAfterAgy(snap,{scope});
 const apply=async opts=>applyAgyReviewChanges(snap,await check(),{...c,startTree,...opts});
 return {...c,startTree,snap,clone,check,apply};
}
function tryLink(t,dest,target,type) {
 try {fs.symlinkSync(target,dest,type);return true;}
 catch(e){if(!['EPERM','EACCES','ENOTSUP'].includes(e.code))throw e;t.diagnostic('링크 생성 불가: '+e.code);t.skip('링크 권한 없음');return false;}
}
test('D1: a solo agy format retry cannot obtain accept-edits',async t=>{
 const c=await run(t,{solo:true,noAnthropic:true,judge:{response:'LGTM'},plan:fixes});
 assert.equal(writes(c).length,0);assert.equal(read(c.top,'a.txt'),'new');assert.ok(c.fake.readLog().length>=2);for(const r of c.fake.readLog())assertRO(r,c.top);
});
test('RW1-2: 통과 목록이 비거나 튜플이 다르면 읽기 전용 리뷰어가 repo cwd에서 돈다',async t=>{
 for(const opts of [{entries:[]},{version:'1.5.22'}]) await t.test(JSON.stringify(opts),async t=>{const c=await run(t,{...opts,deepseekFallback:true});assertRO(first(c),c.top);assert.deepEqual(writes(c),[]);assert.match(c.note,/auto-review: PASS/);assert.match(c.lines.join('\n'),opts.entries?/not started: empty pass list/:/not started: tuple mismatch/);});
});
test('RW1-3: 재확인 리뷰어와 명시 reviewer는 쓰지 않는다',async t=>{
 await t.test('RO mode',async t=>{const c=await run(t,{ro:true});assertRO(first(c),c.top);});
 await t.test('explicit',async t=>{const c=await setup(t,{explicit:true});await c.start({subagent_type:'reviewer',impl_model:'openai/gpt-6.2-sol',checks:undefined});await c.finish();assertRO(first(c),c.top);});
 await t.test('agy recheck',async t=>{const c=await run(t,{noAnthropic:true,plan:[fixes,{response:'PASS\na.txt:1 confirmed'}]});const [a]=writes(c),b=c.fake.readLog().find(r=>r.stdinContent.includes('Narrow read-only re-check:'));assert.equal(arg(a,'--mode'),'accept-edits');assert.ok(b,JSON.stringify([c.note,c.lines,c.pi().map(r=>r.model)]));assertRO(b,c.top);assert.notEqual(arg(a,'--model'),arg(b,'--model'));});
});
test('RW1-4: pi 첫 리뷰어는 클론을 만들지 않는다',async t=>{
 const c=await run(t,{impl:'claude-sonnet-5-5'});assert.equal(c.pi().at(-1).model,'openai/gpt-6.2-astra');for(const peer of c.fake.readLog())assertRO(peer,c.top);assert.deepEqual(writes(c),[]);assert.ok(!fs.existsSync(c.root));
});
test('RW2-1: 클론은 미커밋 수정·미추적·삭제를 담고 무시 파일은 담지 않는다',async t=>{
 let old,fresh,head;const prefix='refs/xiegent/review-base/';
 const c=await scanned(t,({top})=>{
  put(top,'x.txt','delete');git(top,'add','x.txt');git(top,'commit','-qm','track x');head=git(top,'rev-parse','HEAD');
  old=execFileSync('git',['-c','user.name=t','-c','user.email=t@t','commit-tree',git(top,'rev-parse','HEAD^{tree}'),'-m','old'],{cwd:top,env:{...gitEnv,GIT_COMMITTER_DATE:'2001-01-01T00:00:00Z'},encoding:'utf8'}).trim();fresh=head;
  for(const [ref,id] of [[prefix+'old',old],[prefix+'fresh',fresh],['refs/xiegent/agy/keep',old]])git(top,'update-ref',ref,id);
  put(top,'a.txt','new');put(top,'dirty.txt','dirty');put(top,'node_modules/m','ignore');fs.unlinkSync(path.join(top,'x.txt'));
 });
 assert.equal(git(c.clone,'rev-parse','HEAD^{tree}'),c.startTree);assert.equal(git(c.clone,'rev-parse','HEAD^'),head);
 assert.equal(read(c.clone,'a.txt'),'new');assert.equal(read(c.clone,'dirty.txt'),'dirty');assert.ok(!exists(c.clone,'x.txt'));assert.ok(!exists(c.clone,'node_modules'));
 assert.equal(git(c.top,'diff','--cached'),'');assert.equal(git(c.top,'symbolic-ref','--short','HEAD'),'main');assert.equal(git(c.top,'rev-parse','HEAD'),head);
 assert.equal(git(c.top,'for-each-ref','--format=%(refname)',prefix),prefix+'fresh');assert.equal(git(c.top,'rev-parse','refs/xiegent/agy/keep'),old);
 const spec={label:'review',prompt:'review',target:'agent:reviewer',model:'agy/gemini-4-neon-xhigh',cwd:c.top,tools:['write']};
 let reason;await runAgyReviewerFix(spec,createChildState(spec),1,undefined,()=>{},{},{...c,taskId:'broken',runGit:(cwd,args)=>{if(args.includes('fetch'))throw new Error('test fetch failure');return runControlledGit(cwd,args);}},async why=>{reason=why;});
 assert.match(reason,/test fetch failure/);assert.equal(git(c.top,'for-each-ref','--format=%(refname)',prefix),prefix+'fresh');
});
test('RW2-2: 실행 뒤 남은 클론이 리뷰 worktree의 지금 내용과 같다',async t=>{
 const c=await setup(t);put(c.top,'dirty.txt','uncommitted');await c.start();await c.finish();assert.notEqual(real(first(c).cwd),c.top);assert.equal(read(first(c).cwd,'dirty.txt'),'uncommitted');
});
test('RW2-3: 시작 트리 계산 실패면 클론 없이 읽기 전용으로 리뷰한다',async t=>{
 for(const ro of [false,true])await t.test('ro='+ro,async t=>{let n=0;const c=await run(t,{ro,deps:{agyReviewFix:{fingerprint:async()=>{n++;return 'unknown';}}}});assertRO(first(c),c.top);assert.equal(c.fake.readLog().length,1);assert.equal(n,ro?0:1);assert.ok(!fs.existsSync(c.root));});
});
test('RW2-4: 밖을 가리키는 추적 링크는 읽기 전용으로 폴백한다',async t=>{
 const c=repo(t);put(c.dir,'outside','marker');if(!tryLink(t,path.join(c.top,'link'),path.join(c.dir,'outside'),'file'))return;
 git(c.top,'config','core.symlinks','true');git(c.top,'add','link');git(c.top,'commit','-qm','link');
 const spec={label:'review',prompt:'review',systemPrompt:'review',cwd:c.top,target:'agent:reviewer',tools:['write'],model:'agy/gemini-4-neon-xhigh'};let reason;
 await runAgyReviewerFix(spec,createChildState(spec),1,undefined,()=>{},{},{...c,taskId:'external'},async why=>{reason=why;},async()=>assert.fail('write process started'));
 assert.match(reason,/external link|unexpected link or special file/);assert.match(reason,/external|link/);assert.equal(read(c.dir,'outside'),'marker');
});
test('RW3-1: 저장소 전체의 새 파일과 수정을 허용한다',async t=>{
 const c=await setup(t,{plan:{actions:[write('src/a.ts','updated'),write('docs/new.md','added')],response:'PASS\nFixes applied: src/a.ts, docs/new.md'}});put(c.top,'src/a.ts','old');
 await c.start();await c.finish();assert.equal(read(c.top,'src/a.ts'),'updated');assert.equal(read(c.top,'docs/new.md'),'added');assert.equal(git(c.top,'diff','--cached'),'');
});
test('RW3-2: 제외 경로 변경은 대소문자·중첩·삭제를 포함해 전체 폐기한다',async t=>{
 const c=await scanned(t,({top})=>{put(top,'.pi/x','keep');put(top,'src/a.ts','keep');});
 put(c.clone,'src/a.ts','edited');
 for(const p of ['.pi/agents/reviewer.md','.XIEGENT/verify.json','pkg/.Pi/x','extensions/xiegent-guard/gate/index.ts','other/xiegent-guard/index.ts','.env','.gitmodules','.pi/x']){
  if(p==='.pi/x')fs.unlinkSync(path.join(c.clone,p));else put(c.clone,p,'edit');
  const result=await c.check();assert.equal(result.reason,'changes in excluded paths',JSON.stringify(result));assert.ok(result.paths.includes(p),p);
  if(p==='.pi/x')put(c.clone,p,'keep');else {fs.unlinkSync(path.join(c.clone,p));let parent=path.dirname(path.join(c.clone,p));while(parent!==c.clone&&!fs.readdirSync(parent).length){fs.rmdirSync(parent);parent=path.dirname(parent);}}
 }
 for(const p of ['.pip/x','.pi.bak','pi/x','a.pi','.pi-notes/a'])put(c.clone,p,'allowed');
 const ok=await c.check();assert.ok(ok.ok,JSON.stringify(ok));assert.equal(ok.changed.length,6);
 const e=await run(t,{plan:{response:'PASS',actions:[write('src/a.ts','ordinary'),write('pkg/.Pi/x','excluded')]}});assert.ok(!exists(e.top,'src/a.ts'));assert.ok(!exists(e.top,'pkg'));assert.match(e.note,/changes in excluded paths/);
});
test('RW3-3: .git 변경은 새 규칙이 아니라 기존 사유로 거부된다',async t=>{
 const c=await scanned(t);put(c.clone,'.git/hooks/test-marker','changed');assert.equal((await c.check()).reason,'git metadata changed');
 fs.unlinkSync(path.join(c.clone,'.git/hooks/test-marker'));if(!c.snap.git.has('hooks'))fs.rmdirSync(path.join(c.clone,'.git/hooks'));put(c.clone,'pkg/.git/config','changed');assert.match((await c.check()).reason,/^work tree check failed: invalid or embedded repository path/);
});
test('RW3-4: 무시된 경로의 변경은 폐기한다',async t=>{
 const c=await scanned(t);put(c.clone,'dist/deep/out.js','hidden');put(c.clone,'a.txt','changed');assert.equal((await c.check()).reason,'ignored path changed');assert.equal(read(c.top,'a.txt'),'old');
});
test('RW3-5: 링크 생성과 제외 파일 하드 링크는 거부한다',async t=>{
 const c=await scanned(t,({top})=>put(top,'.pi/x','keep'));
 for(const [label,type,src] of [['symbolic','file','a.txt'],['junction',process.platform==='win32'?'junction':'dir','.pi'],['hard',null,'.pi/x']])await t.test(label,async t=>{
  const dest=path.join(c.clone,'link'),target=path.join(c.clone,src);
  if(type){if(!tryLink(t,dest,target,type))return;}else fs.linkSync(target,dest);
  try {assert.equal((await c.check()).ok,false);assert.ok(!exists(c.top,'link'));}finally{fs.unlinkSync(dest);}
 });
});
test('RW4-1: 반영은 커밋 없는 파일 변경이고 루프가 checks와 재확인을 이어 간다',async t=>{
 const c=await run(t,{plan:fixes});assert.match(c.note,/auto-review: PASS/);
 assert.equal(read(c.top,'a.txt'),'fixed');assert.equal(read(c.top,'docs/new.md'),'added');assert.equal(git(c.top,'status','--porcelain','-uall'),' M a.txt\n?? docs/new.md');assert.equal(git(c.top,'diff','--cached'),'');assert.equal(git(c.top,'rev-parse','HEAD'),c.head);assert.equal(git(c.top,'for-each-ref','refs/xiegent'),'');
 assert.deepEqual(c.checkCalls,[{cwd:c.top,a:'new'},{cwd:c.top,a:'fixed'}]);const pi=c.pi();assert.equal(pi.length,3);assert.equal(pi[1].a,'new');assert.equal(pi[2].a,'fixed');assert.doesNotMatch(arg(pi[2],'--tools'),/\b(edit|write)\b/);
});
test('RW4-2: 리뷰 중 worktree가 바뀌면 반영하지 않는다',async t=>{
 const c=await setup(t);c.fake.setPlan({response:'PASS\na.txt:1',actions:[write('a.txt','fix'),write(path.join(c.top,'other'),'live')]});await c.start();const note=await c.finish();assert.match(note,/review tree changed/);assert.match(note,/\nPASS\na.txt:1/);assert.equal(read(c.top,'a.txt'),'new');assert.equal(read(c.top,'other'),'live');
});
test('RW4-3: 반영 직전 상위 폴더가 링크로 바뀌면 거부하고 밖은 불변이다',async t=>{
 for(const hook of ['beforeApply','beforeWrite'])await t.test(hook,async t=>{
  const c=await scanned(t,({top,dir})=>{put(top,'z/marker','inside');put(dir,'out/marker','outside');});const outside=path.join(c.dir,'out'),probe=path.join(c.dir,'probe'),type=process.platform==='win32'?'junction':'dir';if(!tryLink(t,probe,outside,type))return;fs.unlinkSync(probe);
  put(c.clone,'a.txt','fix');put(c.clone,'z/new','added');const swap=()=>{fs.renameSync(path.join(c.top,'z'),path.join(c.dir,'saved'));fs.symlinkSync(outside,path.join(c.top,'z'),type);};
  const r=await c.apply({[hook]:hook==='beforeApply'?swap:(_,i)=>{if(i===1)swap();}});assert.equal(r.reason,'ancestor is a link');assert.equal(read(outside,'marker'),'outside');assert.ok(!exists(outside,'new'));assert.equal(read(c.top,'a.txt'),'old');
 });
});
test('RW4-4: 반영 중간 실패는 이미 쓴 파일을 되돌린다',async t=>{
 const c=await scanned(t,({top})=>{put(top,'b','original');put(top,'z','last');});fs.unlinkSync(path.join(c.clone,'a.txt'));put(c.clone,'b','replacement');put(c.clone,'c/new','new');put(c.clone,'z','changed');
 const r=await c.apply({beforeWrite:rel=>{if(rel==='z')put(c.top,'z','concurrent change');}});assert.equal(r.reason,'live file changed during apply');assert.equal(read(c.top,'a.txt'),'old');assert.equal(read(c.top,'b'),'original');assert.ok(!exists(c.top,'c'));assert.equal(read(c.top,'z'),'concurrent change');
});
test('RW4-5: 반영 락이 사용 중이면 반영하지 않는다',async t=>{
 const c=await scanned(t);put(c.clone,'a.txt','fix');const lock=await acquireCloneLock({root:c.root,repoId:keyOf(real(path.join(c.top,'.git'))),taskId:'apply-'+keyOf(c.top)});assert.ok(lock.ok);
 try{assert.equal((await c.apply()).reason,'apply lock busy');assert.equal(read(c.top,'a.txt'),'old');}finally{lock.release();}
});
test('RW4-5b: 비정상 종료가 남긴 반영 락은 지울 파일을 보고서에 적고, 그 파일을 지우면 반영된다',async t=>{
 const c=await scanned(t);put(c.clone,'a.txt','fix');const repoId=keyOf(real(path.join(c.top,'.git'))),taskId='apply-'+keyOf(c.top);
 assert.ok((await acquireCloneLock({root:c.root,repoId,taskId})).ok);
 const report=agyReviewFixReport(await c.apply(),'kept');const file=path.join(c.root,repoId,`.${taskId}.lock`);
 assert.ok(exists(c.root,path.join(repoId,`.${taskId}.lock`)));assert.match(report,/apply lock busy/);assert.ok(report.includes(path.basename(file)),report);assert.match(report,/delete it only when that process is gone/);
 fs.unlinkSync(file);const r=await c.apply();assert.equal(r.ok,true);assert.equal(read(c.top,'a.txt'),'fix');assert.doesNotMatch(agyReviewFixReport(r,'removed'),/delete it/);
});
test('RW4-6: info/exclude가 숨기는 경로로의 반영은 되돌린다',async t=>{
 const c=await scanned(t,({top})=>put(top,'.git/info/exclude','.vscode/\n'));put(c.clone,'.vscode/tasks.json','hidden');put(c.clone,'a.txt','fix');const r=await c.apply();assert.equal(r.reason,'change not visible to the tree fingerprint');assert.ok(!exists(c.top,'.vscode'));assert.equal(read(c.top,'a.txt'),'old');
});
test('RW4-7: 짧은 이름 별칭으로 제외 경로에 쓰는 반영을 거부한다',async t=>{
 if(process.platform!=='win32'){t.diagnostic('8.3은 Windows 전용');return t.skip();}
 const c=await scanned(t);fs.mkdirSync(path.join(c.top,'.pi'));const short=execFileSync('cmd.exe',['/d','/c','for %I in (.pi) do @echo %~snxI'],{cwd:c.top,encoding:'utf8'}).trim();
 if(!short||short==='.pi'||!exists(c.top,short)){t.diagnostic('8.3 별칭 없음');return t.skip();}
 put(c.clone,short+'/x','blocked');assert.equal((await c.apply()).reason,'path alias');assert.ok(!exists(c.top,'.pi/x'));
});

test('RW5-1: 거절된 쓰기 턴은 반영 0이고 다음 리뷰어로 간다',async t=>{
 const c=await run(t,{noAnthropic:true,solo:true,deepseekFallback:true,plan:[{actions:[write('a.txt','denied')],response:'PASS',denied:['write_file']},{response:'PASS\na.txt:1 reviewed'}]});
 const [a,b]=writes(c);assert.equal(arg(a,'--mode'),'accept-edits');assert.ok(b,c.note);assert.equal(arg(b,'--mode'),'accept-edits');assert.notEqual(arg(a,'--model'),arg(b,'--model'));assert.notEqual(a.cwd,b.cwd);assert.equal(read(c.top,'a.txt'),'new');assert.equal(read(b.cwd,'a.txt'),'new');assert.match(c.note,/auto-review: PASS/,JSON.stringify([c.lines,c.pi().map(r=>r.model)]));
});
test('RW5-2: 사후 검사 실패의 PASS는 review-fix-discarded로 올린다',async t=>{
 await t.test('discard',async t=>{const c=await run(t,{plan:{actions:[write('a.txt','fixed'),write('.pi/x','excluded')],response:'PASS\nFixes applied: a.txt'}});assert.match(c.note,/auto-review: ESCALATED \(review-fix-discarded\)/);assert.equal(c.checkCalls.length,1);assert.equal(c.pi().length,2);assert.equal(read(c.top,'a.txt'),'new');assert.ok(!exists(c.top,'.pi/x'));
 const reviewer=(await c.states()).find(s=>s.reviewFixDiscarded);assert.ok(reviewer);const out={content:[{text:reviewer.output}]};assert.match(out.content[0].text,/PASS\nFixes applied: a.txt\n\nagy review fix applied 0 changes: changes in excluded paths/);assert.equal(reviewer.status,'completed');assert.ok(reviewer.reviewFixDiscarded);});
 await t.test('model text is not a host verdict',async t=>{const c=await run(t,{plan:{response:'PASS\nagy review fix applied 0 changes: changes in excluded paths'}});assert.match(c.note,/auto-review: PASS/);});
});
test('RW5-3: 한도 확인 실패는 그 agy 후보를 건너뛴다',async t=>{
 for(const early of [true,false])await t.test(early?'before selection':'before spawn',async t=>{
  let c;const failUsage=()=>put(path.dirname(c.fake.bin),'usage.json',JSON.stringify({command:{}}));c=await setup(t,early?{}:{deepseekFallback:true,deps:{agyReviewFix:{fingerprint:async top=>{failUsage();return computeTreeFingerprint(top);}}}});
  if(early)failUsage();await c.start();assert.match(await c.finish(),/auto-review: PASS/);assert.equal(writes(c).length,0);assert.equal(c.fake.readLog().length,early?0:1);assert.equal(fs.existsSync(c.root),!early);assert.equal(c.pi().length,early?2:4);assert.equal(read(c.top,'a.txt'),'new');assert.match(c.lines.join('\n'),/agy-usage-unavailable/);
 });
});
test('RW6-1: 지시를 따른 출력의 첫 줄이 판정이다',async t=>{
 const answer='PASS\nFixes applied: a.txt',c=await run(t,{plan:{answers:['working on a.txt',answer],response:'working on a.txt\n'+answer}});assert.match(c.note,/auto-review: PASS/);assert.equal(c.pi().length,3);const out=(await c.states()).find(s=>s.output.startsWith(answer)).output;assert.ok(out.startsWith(answer));assert.equal(parseReviewVerdict(out),'pass');
});
test('RW6-2: 판정 없는 쓰기 리뷰는 에러이고 반영 0이다',async t=>{
 const c=await run(t,{deepseekFallback:true,plan:{actions:[write('a.txt','partial')],answers:['I fixed it.'],response:'I fixed it.'}});assert.equal(read(c.top,'a.txt'),'new');assert.equal(c.pi().length,4);assert.match(c.note,/auto-review: PASS/,JSON.stringify([c.lines,c.pi().map(r=>r.model)]));
 const spec={label:'review',model:'agy/gemini-4-neon-xhigh',target:'agent:reviewer',cwd:c.top,timeoutMs:20000,prompt:'fix',systemPrompt:'review',tools:['edit']};const st=await runAgyChild(spec,createChildState(spec),1,undefined,()=>{},{codegraphOpts:{baseEnv:{...process.env,XIEGENT_AGY_BIN:c.fake.bin}},write:{cloneDir:first(c).cwd}});assert.equal(st.status,'error');assert.equal(st.error,AGY_NO_VERDICT);
});
test('RW6-3: 프롬프트의 top 경로가 클론 경로로 바뀐다',async t=>{
 const c=await run(t),r=first(c),text=r.stdinContent.replaceAll('\\','/');assert.ok(text.includes(AGY_REVIEW_FIX_NOTE));assert.ok(!text.includes(AGY_REVIEW_NO_COMMANDS));assert.ok(!text.includes(c.top.replaceAll('\\','/')));assert.ok(text.includes(r.cwd.replaceAll('\\','/')+'/a.txt'));
});
test('RW6-4: NUL과 긴 프롬프트는 stdin으로만 간다',async t=>{
 const c=await setup(t);const long='review-marker-'.repeat(2600);await c.start({prompt:'Fix a.txt. '+long+'\0tail-marker'});await c.finish();const r=first(c);assert.ok(r.stdinContent.includes(long));assert.ok(r.stdinContent.includes('tail-marker'));assert.ok(!r.stdinContent.includes('\0'));assert.ok(r.argv.every(a=>!a.includes('review-marker-')));
});
test('RW6-5: 자르기 경계의 비밀 조각이 남지 않는다',async t=>{
 const c=repo(t),fake=makeFakeAgyWrite(path.join(c.dir,'fake')),token=['github','pat','A'.repeat(40)].join('_');
 const answer='PASS\n'+'x'.repeat(OUTPUT_CAP-31)+' '+token+' '+'y'.repeat(20000);fake.setPlan({response:answer});const spec={label:'review',model:'agy/gemini-4-neon-xhigh',target:'agent:reviewer',cwd:c.top,timeoutMs:20000,prompt:'fix',systemPrompt:'review',tools:['write']};
 const st=await runAgyChild(spec,createChildState(spec),1,undefined,()=>{},{write:{cloneDir:c.top},codegraphOpts:{baseEnv:{...process.env,XIEGENT_AGY_BIN:fake.bin}}});assert.equal(st.status,'completed',st.error);assert.match(st.output,/\[truncated:/);assert.ok(!st.output.includes(token.slice(0,14)));
 const r=agyReviewFixReport({ok:false,reason:'excluded',paths:['x'.repeat(180)+' '+token]},'cleanup');assert.ok(!r.includes(token.slice(0,14)));assert.match(r,/Related paths:/);
});
test('RW7-1: 리뷰어는 agyAdopted·binding·refs/xiegent/agy를 만들지 않는다',async t=>{
 const c=await run(t,{plan:fixes});assert.equal(c.pi().at(-1).model,'anthropic/claude-opus-5-5');assert.doesNotMatch(arg(c.pi().at(-1),'--tools'),/\b(write|edit)\b/);assert.equal(git(c.top,'for-each-ref','refs/xiegent/agy'),'');
 const states=await c.states();const reviewer=states.find(s=>s.model?.startsWith('agy/'));assert.ok(reviewer);assert.equal(reviewer.agyAdopted,undefined);
});
test('RW7-2: FAIL 판정과 반영은 escalated로 끝나고 파일이 남는다',async t=>{
 const c=await run(t,{noAnthropic:true,narrow:{response:'FAIL\n[막음] a.txt:1 more work needed'},plan:{actions:[write('a.txt','fixed')],response:'FAIL\na.txt:1 more work needed'}});assert.match(c.note,/auto-review: ESCALATED \(recheck-max: recheck 2\/2 FAIL\)/);assert.equal(c.checkCalls.length,3);assert.equal(read(c.top,'a.txt'),'fixed');
});
test('RW8-1: 자식 env는 허용 키만 갖는다',async t=>{
 let c,live,apply;const tokenKey=['DUMMY','TOKEN'].join('_');const env={GIT_DIR:'not-a-git-dir',NODE_OPTIONS:'--no-warnings',[tokenKey]:'sentinel'};
 const lockOf=async dir=>acquireCloneLock({root:c.root,repoId:path.basename(path.dirname(dir)),taskId:path.basename(dir)});
 c=await setup(t,{env,plan:{...fixes,delayMs:650},deps:{agyReviewFix:{beforeApply:async()=>{apply=await lockOf(first(c).cwd);}}}});
 const watch=fs.watch(path.dirname(c.fake.bin),(_event,file)=>{if(file==='log.jsonl'&&!live){const r=writes(c)[0];if(r)live=lockOf(r.cwd);}});
 try{await c.start();await c.finish();}finally{watch.close();}const r=first(c);assert.equal((await live)?.reason,'busy');assert.equal(apply?.reason,'busy');const after=await lockOf(r.cwd);assert.ok(after.ok);after.release();
 const fake=makeFakeAgyWrite(path.join(c.dir,'compare'));fake.setPlan({response:'written'});const spec={label:'implementation',target:'agent:backend',model:'agy/gemini-4-neon-medium',cwd:c.top,prompt:'edit',systemPrompt:'',timeoutMs:20000};assert.equal((await runAgyChild(spec,createChildState(spec),1,undefined,()=>{},{write:{cloneDir:r.cwd},codegraphOpts:{baseEnv:{...process.env,...env,XIEGENT_AGY_BIN:fake.bin}}})).status,'completed');
 assert.deepEqual(r.envKeys,fake.readLog()[0].envKeys);for(const k of Object.keys(env))assert.ok(!r.envKeys.includes(k));
});
test('RW8-2: 리뷰 effort 모델 이름으로도 통과 목록이 일치한다',async t=>{
 const c=await run(t);assert.equal(arg(first(c),'--model'),'gemini-4-neon-xhigh');assert.equal(arg(first(c),'--mode'),'accept-edits');
});
test('RW1-1: 통과 목록이 허용하면 첫 agy 리뷰어가 클론에서 accept-edits로 돈다',async t=>{
 const c=await run(t), [r]=writes(c);assertRO(c.fake.readLog()[0],c.top);assert.ok(r,JSON.stringify([c.note,c.lines,c.pi()]));assert.equal(arg(r,'--mode'),'accept-edits');assert.equal(arg(r,'--settings'),AGY_WRITE_SETTINGS_JSON);assert.ok(real(r.cwd).startsWith(real(c.root)+path.sep));assert.notEqual(real(r.cwd),c.top);
});
