import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,rm,readFile,writeFile,access} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
const exec=promisify(execFile),cli=fileURLToPath(new URL('../dist/cli.mjs',import.meta.url)),fixture=new URL('./fixture-preload.mjs',import.meta.url).href;
const token='mb_cli_'+'a'.repeat(43);
async function run(directory,args,env={}){return exec(process.execPath,['--import',fixture,cli,...args],{env:{...process.env,MELONBUILD_CONFIG_DIR:directory,CLI_TEST_LOG:join(directory,'calls.log'),...env}});}
test('built CLI keeps stdout compact JSON, supports local-only retries and fails preflight before chargeable API',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'melonbuild CLI 中文路径-'));
 try {
  await writeFile(join(directory,'credential.json'),JSON.stringify({origin:'https://api.melonbuild.com',token,expiresAt:new Date(Date.now()+86400000).toISOString()}),{mode:0o600});
  const who=await run(directory,['whoami','--json']);assert.equal(JSON.parse(who.stdout).actor.displayName,'Fixture User');
  const result=await run(directory,['node-ast','https://www.figma.com/design/Abc123?node-id=1-2']);assert.ok(JSON.parse(result.stdout).nodes);assert.ok(!result.stdout.includes('\n'));assert.match(result.stderr,/剩余/);
  const output=join(directory,'ast.json'),images=join(directory,'images');
  await run(directory,['node-ast','Abc123','1:2','--output',output,'--image-dir',images]);
  assert.match(JSON.parse(await readFile(output,'utf8')).nodes[0].src,/^\.\/images\//);
  const remote=output+'.remote.json';assert.match(JSON.parse(await readFile(remote,'utf8')).nodes[0].src,/^https:/);
  const before=await readFile(join(directory,'calls.log'),'utf8');
  await assert.rejects(run(directory,['node-ast','Abc123','1:2','--output',output]));assert.equal(await readFile(join(directory,'calls.log'),'utf8'),before);
  await rm(join(directory,'credential.json'));
  await run(directory,['download-images',remote,'--image-dir',images,'--output',join(directory,'retried.json')]);
  assert.equal(await readFile(join(directory,'calls.log'),'utf8'),before);
  await assert.rejects(run(directory,['node-ast','Abc123','1:2','--format','xml']),e=>/固定输出紧凑 JSON/.test(e.stderr));
 }finally{await rm(directory,{recursive:true,force:true});}
});
test('built CLI browser login stores platform token and logout revokes it; quota returns exit code 3',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'melonbuild-cli-login-'));
 try {
  const login=await run(directory,['login','--no-browser']);assert.match(login.stderr,/https:\/\/www\.melonbuild\.com\/api\/cli\/authorize#code=ABCD123456/);
  assert.equal(login.stdout,'');
  const credential=JSON.parse(await readFile(join(directory,'credential.json'),'utf8'));
  assert.equal(credential.origin,'https://api.melonbuild.com');
  assert.equal(credential.token,token);
  await assert.rejects(run(directory,['node-ast','Abc123','1:2','--json'],{CLI_TEST_QUOTA:'1'}),e=>e.code===3&&JSON.parse(e.stderr.trim().split('\n').at(-1)).error.subscriptionUrl==='https://www.melonbuild.com/subscribe');
  await run(directory,['logout']);await assert.rejects(access(join(directory,'credential.json')));
 }finally{await rm(directory,{recursive:true,force:true});}
});
test('CLI re-login sends the chosen name and previous same-origin credential when supported',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'melonbuild-device-name-'));
 try {
  await writeFile(join(directory,'credential.json'),JSON.stringify({origin:'https://api.melonbuild.com',token,expiresAt:new Date(Date.now()+86400000).toISOString()}),{mode:0o600});
  const result=await run(directory,['login','--no-browser','--device-name','办公电脑'],{CLI_TEST_DEVICE_NAME:'办公电脑'});
  assert.match(result.stderr,/登录成功/);
 }finally{await rm(directory,{recursive:true,force:true});}
});

test('CLI distinguishes the uncapped trial from 30 KB access after trial and still accepts a successful AST at zero',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'melonbuild-cli-trial-'));
 try {
  await writeFile(join(directory,'credential.json'),JSON.stringify({origin:'https://api.melonbuild.com',token,expiresAt:new Date(Date.now()+86400000).toISOString()}),{mode:0o600});
  const trial=await run(directory,['whoami']);assert.match(trial.stdout,/不限 AST 大小/);assert.doesNotMatch(trial.stdout,/100 KB/);assert.doesNotMatch(trial.stdout,/试用已用完/);
  const after=await run(directory,['whoami'],{CLI_TEST_AFTER_TRIAL:'1'});assert.match(after.stdout,/试用已用完.*30 KB/);assert.doesNotMatch(after.stdout,/不限 AST 大小/);
  const ast=await run(directory,['node-ast','Abc123','1:2'],{CLI_TEST_AFTER_TRIAL:'1'});assert.ok(JSON.parse(ast.stdout).nodes);assert.match(ast.stderr,/后续 AST 不超过 30 KB 的设计仍可免费获取 AST 或生成 HTML/);
  const help=await run(directory,['--help']);assert.match(help.stdout,/累计 10 次，不限 AST 大小/);assert.match(help.stdout,/不超过 30 KB 的设计不限次数/);
 }finally{await rm(directory,{recursive:true,force:true});}
});

test('logout --all requests account-scoped revocation and does not claim success for an expired login',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'melonbuild-cli-revoke-all-'));
 try {
  await writeFile(join(directory,'credential.json'),JSON.stringify({origin:'https://api.melonbuild.com',token,expiresAt:new Date(Date.now()+86400000).toISOString()}),{mode:0o600});
  const result=await run(directory,['logout','--all']);assert.match(result.stderr,/全部 CLI 登录凭据已撤销/);await assert.rejects(access(join(directory,'credential.json')));
  await assert.rejects(run(directory,['logout','--all']),e=>e.code===2&&/需要先运行/.test(e.stderr));
 }finally{await rm(directory,{recursive:true,force:true});}
});

test('resource limit errors preserve the observed amount, specific maximum and a single subscription link',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'melonbuild-cli-limit-message-'));
 try {
  await writeFile(join(directory,'credential.json'),JSON.stringify({origin:'https://api.melonbuild.com',token,expiresAt:new Date(Date.now()+86400000).toISOString()}),{mode:0o600});
  await assert.rejects(run(directory,['node-ast','Abc123','1:2'],{CLI_TEST_LIMIT:'nodes'}),e=>{
   assert.equal(e.stdout,'');assert.match(e.stderr,/6,000/);assert.match(e.stderr,/至少 6,001/);assert.match(e.stderr,/本次不扣/);assert.match(e.stderr,/limit-request/);
   assert.equal(e.stderr.match(/https:\/\/www\.melonbuild\.com\/subscribe/g)?.length,1);return true;
  });
  await assert.rejects(run(directory,['node-ast','Abc123','1:2','--json'],{CLI_TEST_LIMIT:'nodes'}),e=>{
   const details=JSON.parse(e.stderr.trim().split('\n').at(-1)).error;assert.deepEqual(details.limit,{kind:'nodes',max:6000,actual:6001,atLeast:true});assert.equal(details.subscriptionUrl,'https://www.melonbuild.com/subscribe');return true;
  });
  await assert.rejects(run(directory,['node-ast','Abc123','1:2'],{CLI_TEST_LIMIT:'member'}),e=>{assert.match(e.stderr,/50,000/);assert.doesNotMatch(e.stderr,/subscribe|订阅：/);return true;});
 }finally{await rm(directory,{recursive:true,force:true});}
});

 test('dev login isolates credentials and both conversion commands select dev without exposing help',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'melonbuild-cli-dev-'));
 try {
  await run(directory,['login','--dev','--no-browser']);
  const devCredential=JSON.parse(await readFile(join(directory,'dev','credential.json'),'utf8'));assert.equal(devCredential.token,token);
  await assert.rejects(access(join(directory,'credential.json')));
  await run(directory,['whoami','--dev']);
  await assert.rejects(run(directory,['whoami']));
  await run(directory,['node-ast','Abc123','1:2','--dev'],{CLI_TEST_DEV:'1'});
  await run(directory,['node-summary','Abc123','1:2','--dev'],{CLI_TEST_DEV:'1'});
  assert.doesNotMatch((await run(directory,['--help'])).stdout,/(?:^|\s)--dev(?:\s|$)/);
  await run(directory,['logout','--dev']);await assert.rejects(access(join(directory,'dev','credential.json')));
 }finally{await rm(directory,{recursive:true,force:true});}
});

test('--image-scale is validated locally and forwarded only when it is not the auto default',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'melonbuild-cli-scale-'));
 try {
  await writeFile(join(directory,'credential.json'),JSON.stringify({origin:'https://api.melonbuild.com',token,expiresAt:new Date(Date.now()+86400000).toISOString()}),{mode:0o600});
  const bodies=join(directory,'bodies.log');
  await run(directory,['node-ast','Abc123','1:2','--image-scale','1'],{CLI_TEST_BODY:bodies});
  await run(directory,['node-ast','Abc123','1:2','--image-scale','auto'],{CLI_TEST_BODY:bodies});
  const [fixed,auto]=(await readFile(bodies,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(fixed.imageScale,1);assert.equal('imageScale' in auto,false);
  await assert.rejects(run(directory,['node-ast','Abc123','1:2','--image-scale','5']),e=>e.code===1&&/只接受 1、2、3、4 或 auto/.test(e.stderr));
 }finally{await rm(directory,{recursive:true,force:true});}
});
test('semantic enhancement is forwarded only for an explicitly enabled exact AST',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'melonbuild-cli-semantics-'));
 try {
  await writeFile(join(directory,'credential.json'),JSON.stringify({origin:'https://api.melonbuild.com',token,expiresAt:new Date(Date.now()+86400000).toISOString()}),{mode:0o600});
  const bodies=join(directory,'bodies.log'),env={CLI_TEST_BODY:bodies};
  await run(directory,['node-ast','Abc123','1:2'],env);
  await run(directory,['node-ast','Abc123','1:2','--semantic-enhancement'],env);
  await assert.rejects(run(directory,['node-summary','Abc123','1:2','--semantic-enhancement'],env),e=>e.code===1&&/仅用于 AST/.test(e.stderr));
  const [ordinary,enhanced,...other]=(await readFile(bodies,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  assert.equal('semanticEnhancement' in ordinary,false);
  assert.equal(enhanced.reuse,'exact');
  assert.equal(enhanced.semanticEnhancement,true);
  assert.equal(other.length,0);
 }finally{await rm(directory,{recursive:true,force:true});}
});
test('node-html writes a standalone page; --image-dir downloads only image references and rewrites them to local paths',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'melonbuild html 中文-'));
 try {
  await writeFile(join(directory,'credential.json'),JSON.stringify({origin:'https://api.melonbuild.com',token,expiresAt:new Date(Date.now()+86400000).toISOString()}),{mode:0o600});
  const bodies=join(directory,'bodies.log');
  const remote=await run(directory,['node-html','Abc123','1:2'],{CLI_TEST_BODY:bodies});
  assert.match(remote.stdout,/<img src="https:\/\/s3-alpha\.figma\.com\/icon\.svg\?a=1&amp;b=2">/);assert.match(remote.stderr,/临时链接/);
  assert.deepEqual(JSON.parse((await readFile(bodies,'utf8')).trim()).outputs,['html']);
  const output=join(directory,'site','page.html'),images=join(directory,'site','img dir');
  const local=await run(directory,['node-html','Abc123','1:2','--output',output,'--image-dir',images]);
  const html=await readFile(output,'utf8');
  assert.match(html,/<img src="\.\/img%20dir\/icon-image-[a-f0-9]{4}\.svg">/);
  assert.match(html,/url\(\.\/img%20dir\/icon-image-[a-f0-9]{4}\.svg\)/);
  assert.match(html,/<p>https:\/\/www\.figma\.com\/design\/Abc123<\/p>/);
  assert.match(local.stderr,/Inter/);assert.doesNotMatch(local.stderr,/临时链接/);
  await assert.rejects(run(directory,['node-html','Abc123','1:2','--output',output]),e=>e.code===1);
 }finally{await rm(directory,{recursive:true,force:true});}
});

test('preview renders instance descendants even when the AST omits their node IDs',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'melonbuild-preview-nodes-'));
 try {
  const ast=join(directory,'ast.json'),dir=join(directory,'images'),previewLog=join(directory,'preview.jsonl');
  await writeFile(join(directory,'credential.json'),JSON.stringify({origin:'https://api.melonbuild.com',token,expiresAt:new Date(Date.now()+86400000).toISOString()}),{mode:0o600});
  await writeFile(ast,JSON.stringify({fileKey:'Abc123',nodes:[{id:'1:2',tag:'FRAME',width:400}],templates:{}}));
  const args=['preview',ast,'--dir',dir,'--json'];
  const missing='I1:2;3:5';
  const env={CLI_TEST_PREVIEW_BODY:previewLog,CLI_TEST_PREVIEW_MISSING:missing};
  await assert.rejects(run(directory,[...args,'1-2','I1-2;3-4;5-6',missing],env),error=>{
   assert.equal(error.code,4);
   assert.deepEqual(JSON.parse(error.stdout),{
    saved:[join(dir,'1-2.png'),join(dir,'I1-2_3-4_5-6.png')],failed:[missing],
   });
   return true;
  });
  await access(join(dir,'I1-2_3-4_5-6.png'));
  const body=await readFile(previewLog,'utf8');
  assert.deepEqual(JSON.parse(body),[
   {id:'1:2',scale:1},{id:'I1:2;3:4;5:6',scale:1},{id:missing,scale:1},
  ]);
  await assert.rejects(run(directory,[...args,'I1:2;../3:4'],env),error=>error.code===1&&/INVALID_OPTIONS/.test(error.stderr));
  assert.equal(await readFile(previewLog,'utf8'),body);
 }finally{await rm(directory,{recursive:true,force:true});}
});

test('prepare reuses AST, overview, frame previews and assets across separate invocations', async()=>{
 const directory=await mkdtemp(join(tmpdir(),'melonbuild-prepare-'));
 try {
  const cache=join(directory,'cache'),images=join(directory,'images');
  const previewLog=join(directory,'preview.jsonl'), log=join(directory,'calls.log');
  const env={CLI_TEST_PREPARE:'1',CLI_TEST_PREVIEW_BODY:previewLog};
  const link='https://www.figma.com/design/Abc123?node-id=0-1';
  const flags=['--dir',cache,'--image-dir',images];
  await writeFile(join(directory,'credential.json'),JSON.stringify({origin:'https://api.melonbuild.com',token,expiresAt:new Date(Date.now()+86400000).toISOString()}),{mode:0o600});
  const first=JSON.parse((await run(directory,['prepare',link,...flags],env)).stdout);
  assert.deepEqual(first.frames.map(frame=>frame.id),['1:1','1:2']);
  assert.equal(first.notes[0].text,'原稿注释');
  assert.equal(first.connectors[0].from,'1:1/0');
  assert.equal(first.imageMap,null);
  const detailArgs=['prepare',link,...flags,'--frames','1:1,1-2'];
  const selected=JSON.parse((await run(directory,detailArgs,env)).stdout);
  assert.equal(selected.overview,first.overview);
  assert.equal(selected.sourceAst,first.sourceAst);
  assert.deepEqual(selected.frames.map(frame=>frame.preview.split(/[\\/]/).at(-1)),['1-1.png','1-2.png']);
  const local=JSON.parse(await readFile(selected.ast,'utf8'));
  assert.equal(local.connectors[0].to,'1:2');
  assert.equal(local.templates.C1.body.tag,'IMAGE-SVG');
  const mapping=JSON.parse(await readFile(selected.imageMap,'utf8'));
  assert.deepEqual(mapping.map(entry=>entry.path),['1:1/0','1:2/0']);
  assert.ok(mapping.every(entry=>entry.files.length===2&&entry.files.every(file=>file.startsWith(images))));
  const previewRequests=(await readFile(previewLog,'utf8')).trim().split('\n').map(line=>JSON.parse(line).map(item=>item.id));
  assert.deepEqual(previewRequests,[['0:1'],['1:1','1:2']]);
  const calls=await readFile(log,'utf8');
  assert.equal(calls.match(/\/conversions/g).length,1);
  await rm(join(directory,'credential.json'));
  assert.deepEqual(JSON.parse((await run(directory,detailArgs,env)).stdout),selected);
  const brief=JSON.parse((await run(directory,[...detailArgs,'--guide'],env)).stdout);
  assert.equal(brief.frames,undefined);
  assert.equal(brief.ast,selected.ast);
  const index=JSON.parse(await readFile(brief.index,'utf8'));
  assert.deepEqual(index.frames,selected.frames);
  assert.equal(index.guide,brief.guide);
  const text=await readFile(brief.guide,'utf8');
  assert.match(text,/原稿注释/);
  assert.match(text,/1:1\/0 → 1:2/);
  for(const frame of index.frames){
    const path=join(brief.guide,'..',frame.id.replace(':','-')+'.txt');
    const detail=await readFile(path,'utf8');
    assert.match(detail,/IMAGE-SVG .*src="[^"]+\.svg".* svg=/);
    assert.deepEqual(JSON.parse(detail.split(' svg=')[1].split('\n')[0]),{
      viewBox:'0 0 44 86',shape:'path',d:'M43 86H0L43 43 0 0H43Z',fill:'#0066FF'
    });
    assert.doesNotMatch(detail,/https?:\/\//);
  }
  await assert.rejects(run(directory,['node-ast','Abc123','1:2','--guide']),/--guide/);
  assert.deepEqual(JSON.parse((await run(directory,detailArgs,env)).stdout),selected);
  assert.equal(await readFile(log,'utf8'),calls);
 } finally {await rm(directory,{recursive:true,force:true});}
});

test('prepare exposes partial results and retries a missing frame without re-fetching the AST',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'melonbuild-prepare-retry-'));
 try {
  const cache=join(directory,'cache'),previewLog=join(directory,'preview.jsonl');
  const args=['prepare','Abc123','0-1','--dir',cache,'--frames','1:1,1:2'];
  const env={CLI_TEST_PREPARE:'1',CLI_TEST_PREVIEW_BODY:previewLog};
  await writeFile(join(directory,'credential.json'),JSON.stringify({origin:'https://api.melonbuild.com',token,expiresAt:new Date(Date.now()+86400000).toISOString()}),{mode:0o600});
  await assert.rejects(run(directory,args,{...env,CLI_TEST_PREVIEW_MISSING:'1:2'}),error=>{
   const result=JSON.parse(error.stdout);
   return error.code===4&&result.overview&&result.imageMap&&result.frames[0].preview&&result.frames[1].preview===null;
  });
  const restored=JSON.parse((await run(directory,args,env)).stdout);
  assert.ok(restored.frames[1].preview.endsWith('1-2.png'));
  assert.deepEqual(JSON.parse((await readFile(previewLog,'utf8')).trim().split('\n').at(-1)).map(item=>item.id),['1:2']);
  await rm(restored.frames[1].preview);
  const original=await readFile(restored.frames[0].preview);
  const all=JSON.parse((await run(directory,['prepare','Abc123','0-1','--dir',cache,'--all'],env)).stdout);
  assert.equal(all.frames.length,2);
  assert.ok(all.frames.every(frame=>frame.preview));
  assert.deepEqual(await readFile(all.frames[0].preview),original);
  assert.deepEqual(JSON.parse((await readFile(previewLog,'utf8')).trim().split('\n').at(-1)).map(item=>item.id),['0:1']);
  const single=JSON.parse((await run(directory,['prepare','Abc123','1-1','--dir',cache],env)).stdout);
  assert.equal(single.overview,null);
  assert.equal(single.frames[0].id,'1:1');
  assert.ok(single.frames[0].preview);
  const refreshed=JSON.parse((await run(directory,[...args,'--force-refresh'],env)).stdout);
  assert.notEqual(refreshed.index,restored.index);
  assert.equal(JSON.parse(await readFile(refreshed.sourceAst,'utf8')).name,'Updated');
 } finally {await rm(directory,{recursive:true,force:true});}
});
