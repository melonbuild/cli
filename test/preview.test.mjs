import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {previewItems,preview} from '../src/preview.mjs';

const ast={fileKey:'abcde',templates:{S1:{body:{width:375}}},nodes:[{id:'0:1',tag:'CANVAS',children:[
  {id:'1:1',tag:'FRAME',width:750},{id:'1:2',tag:'SECTION',canvasXY:{width:1500}},{id:'1:3',t:'S1'}]}]};

test('previewItems 默认按 1× 原尺寸出图，并支持自定义 scale（范围 0.25–1）', ()=>{
  assert.deepEqual(previewItems(['1:1','1:2','1:3']),[{id:'1:1',scale:1},{id:'1:2',scale:1},{id:'1:3',scale:1}]);
  assert.deepEqual(previewItems(['1:1','1:2'],0.5),[{id:'1:1',scale:0.5},{id:'1:2',scale:0.5}]);
  assert.deepEqual(previewItems(['1:9'],2),[{id:'1:9',scale:1}]);
  assert.deepEqual(previewItems(['1:9'],0.01),[{id:'1:9',scale:0.25}]);
});

test('isPreviewableFrame 跳过细长横幅与极小碎片，保留正常界面帧', async()=>{
  const {isPreviewableFrame}=await import('../src/preview.mjs');
  assert.equal(isPreviewableFrame({width:1440,height:1024}),true);
  assert.equal(isPreviewableFrame({width:400,height:214}),true);
  assert.equal(isPreviewableFrame({width:31129,height:152}),false);
  assert.equal(isPreviewableFrame({width:2904,height:24}),false);
  assert.equal(isPreviewableFrame({width:160,height:32}),false);
  assert.equal(isPreviewableFrame({width:92,height:82}),false);
});

test('下载渲染图，失败的单元单独列出', async()=>{
  const dir=await mkdtemp(join(tmpdir(),'mb-preview-'));
  const api=async(path,body)=>{assert.equal(path,'/api/cli/v1/previews');assert.equal(body.fileKey,'abcde');
    return {images:{'1:1':'https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/a','1:2':null}};};
  const fetchImpl=async()=>new Response(Buffer.from('jpg'),{headers:{'content-type':'image/jpeg'}});
  const r=await preview(api,ast,['1:1','1:2'],{dir,quiet:true,fetchImpl});
  assert.deepEqual(r.failed,['1:2']);
  assert.equal(String(await readFile(join(dir,'1-1.jpg'))),'jpg');
});

test('拒绝非 Figma 图片地址', async()=>{
  const api=async()=>({images:{'1:1':'https://evil.example.com/x.png'}});
  await assert.rejects(preview(api,ast,['1:1'],{dir:await mkdtemp(join(tmpdir(),'mb-preview-')),quiet:true}),/仅支持/);
});

test('转发地址失败时直连 Figma 原地址；原图失效（403）不重试', async()=>{
  const {download}=await import('../src/assets.mjs');
  const source='https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/a';
  const relay='https://www.melonbuild.com/api/preview-image-v4/1900000000/sig_x/'+Buffer.from(source).toString('base64url');
  const seen=[];
  const down=async u=>{seen.push(new URL(u).host);if(new URL(u).host==='api.melonbuild.com')throw new TypeError('fetch failed');return new Response('ok',{headers:{'content-type':'image/png'}});};
  const r=await download(relay,{fetchImpl:down});
  assert.equal(String(r.data),'ok');assert.deepEqual(seen,['api.melonbuild.com','figma-alpha-api.s3.us-west-2.amazonaws.com']);
  seen.length=0;
  const gone=async u=>{seen.push(new URL(u).host);return new Response('',{status:403});};
  await assert.rejects(download(relay,{fetchImpl:gone}),/403/);
  assert.deepEqual(seen,['api.melonbuild.com']);
  // 转发地址里编码的不是 Figma 地址：拒绝
  const evil='https://www.melonbuild.com/api/preview-image-v4/1900000000/sig_x/'+Buffer.from('https://evil.example.com/a.png').toString('base64url');
  await assert.rejects(download(evil,{fetchImpl:down}),/仅支持/);
});

test('画布结构：CANVAS 和嵌套 SECTION 始终作为容器递归展开其中的帧', async()=>{
  const {canvasLayout}=await import('../src/preview.mjs');
  const ast={fileKey:'abcde',templates:{},nodes:[{id:'0:1',tag:'CANVAS',children:[{id:'1:1',tag:'SECTION',width:5000,height:3000,canvasXY:{x:-100,y:-50},children:[
    {id:'2:1',tag:'FRAME',width:750,height:1334,canvasXY:{x:0,y:0}},
    {id:'2:2',tag:'SECTION',width:978,height:94,canvasXY:{x:800,y:0},children:[
      {id:'3:1',tag:'FRAME',width:310,height:94,canvasXY:{x:800,y:0}},
      {id:'3:2',tag:'FRAME',width:310,height:94,canvasXY:{x:1134,y:0}}]}]}]}]};
  const l=canvasLayout(ast);
  assert.deepEqual(l.roots,['0:1']);assert.deepEqual(l.box,{x0:-100,y0:-50,x1:4900,y1:2950});
  assert.deepEqual(l.frames.map(f=>f.id),['2:1','3:1','3:2']);
});

test('PNG 裁剪：解码后按坐标裁出的像素和原图一致', async()=>{
  const {decodePng,cropPng}=await import('../src/png-crop.mjs');
  const {deflateSync}=await import('node:zlib');
  // 造一张 4x3 的 RGBA 图，再裁出中间 2x2
  const w=4,h=3,raw=[];for(let y=0;y<h;y++){raw.push(0);for(let x=0;x<w;x++)raw.push(x*10,y*10,7,255);}
  const png=cropPng({width:w,height:h,channels:4,data:Buffer.from(raw.filter((_,i)=>i%(w*4+1)!==0))},0,0,w,h);
  const img=decodePng(png);assert.equal(img.width,4);
  const part=decodePng(cropPng(img,1,1,2,2));
  assert.deepEqual([...part.data.subarray(0,4)],[10,10,7,255]);assert.equal(part.width,2);assert.equal(part.height,2);
  assert.equal(cropPng(img,10,10,2,2),null);
});

test('整图无法裁剪时，保留总览图并按帧重试', async()=>{
  const dir=await mkdtemp(join(tmpdir(),'mb-preview-'));
  const page={fileKey:'abcde',nodes:[{id:'0:1',tag:'CANVAS',children:[
    {id:'1:1',tag:'FRAME',width:400,height:800,canvasXY:{x:0,y:0}},
    {id:'1:2',tag:'FRAME',width:400,height:800,canvasXY:{x:400,y:0}},
  ]}]};
  const url='https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/';
  const calls=[];
  const api=async(_,body)=>{
    const ids=body.items.map(item=>item.id);
    calls.push(ids);
    return {images:Object.fromEntries(ids.map(id=>[id,url+id]))};
  };
  const fetchImpl=async()=>new Response('not a decodable PNG',{headers:{'content-type':'image/png'}});
  const result=await preview(api,page,[],{dir,quiet:true,fetchImpl});
  assert.deepEqual(calls,[['0:1'],['0:1'],['1:1','1:2']]);
  assert.deepEqual(result,{saved:['overview.png','1-1.png','1-2.png'].map(file=>join(dir,file)),failed:[]});
});

test('超大画布提前识别 Figma 4096px 缩放上限，跳过整图裁剪直接按帧分批高清渲染', async()=>{
  const dir=await mkdtemp(join(tmpdir(),'mb-preview-huge-'));
  const page={fileKey:'abcde',nodes:[{id:'0:1',tag:'CANVAS',children:[
    {id:'1:1',tag:'FRAME',width:1440,height:1200,canvasXY:{x:0,y:0}},
    {id:'1:2',tag:'FRAME',width:1440,height:1200,canvasXY:{x:20000,y:0}},
  ]}]};
  const url='https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/';
  const calls=[];
  const api=async(_,body)=>{
    calls.push(body.items.map(item=>item.id));
    return {images:Object.fromEntries(body.items.map(item=>[item.id,url+item.id]))};
  };
  const fetchImpl=async()=>new Response('png-bytes',{headers:{'content-type':'image/png'}});
  const result=await preview(api,page,[],{dir,quiet:true,fetchImpl});
  // 只请求 1 次 overview + 1 次按帧分批渲染，不再多打一次无用的整画布细节图请求
  assert.deepEqual(calls,[['0:1'],['1:1','1:2']]);
  assert.deepEqual(result,{saved:['overview.png','1-1.png','1-2.png'].map(file=>join(dir,file)),failed:[]});
});

test('超大画布回退按帧渲染时，总览图、多批渲染与图片下载均并发执行', async()=>{
  const dir=await mkdtemp(join(tmpdir(),'mb-preview-par-'));
  const children=Array.from({length:65},(_,i)=>({id:`1:${i+1}`,tag:'FRAME',width:1440,height:1200,canvasXY:{x:i*1600,y:0}}));
  const page={fileKey:'abcde',nodes:[{id:'0:1',tag:'CANVAS',children}]};
  const url='https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/';
  let inflightApi=0,maxApi=0,inflightDown=0,maxDown=0;
  const api=async(_,body)=>{
    inflightApi++;maxApi=Math.max(maxApi,inflightApi);
    await new Promise(r=>setTimeout(r,20));
    inflightApi--;
    return {images:Object.fromEntries(body.items.map(item=>[item.id,url+item.id]))};
  };
  const fetchImpl=async()=>{
    inflightDown++;maxDown=Math.max(maxDown,inflightDown);
    await new Promise(r=>setTimeout(r,10));
    inflightDown--;
    return new Response('png-bytes',{headers:{'content-type':'image/png'}});
  };
  const result=await preview(api,page,[],{dir,quiet:true,fetchImpl});
  assert.equal(result.failed.length,0);
  assert.equal(result.saved.length,66);
  assert.ok(maxApi>=2,`expected concurrent preview API calls, got max=${maxApi}`);
  assert.ok(maxDown>=2,`expected concurrent image downloads, got max=${maxDown}`);
});

test('prepare --all 遇到无法整图裁剪的多帧画布（>12 帧）时，只出总览图并交由模型按需预览', async()=>{
  const {prepareDesign}=await import('../src/prepare.mjs');
  const dir=await mkdtemp(join(tmpdir(),'mb-prepare-huge-'));
  const children=Array.from({length:15},(_,i)=>({id:`1:${i+1}`,tag:'FRAME',name:`Screen ${i+1}`,width:1440,height:1024,canvasXY:{x:i*1600,y:0}}));
  const ast={fileKey:'abcde',name:'Huge',templates:{},globalStyles:{},nodes:[{id:'0:1',tag:'CANVAS',children}]};
  const calls=[];
  const api=async(path,body)=>{
    calls.push([path,body.items.map(i=>i.id)]);
    return {images:Object.fromEntries(body.items.map(i=>[i.id,'https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/'+i.id]))};
  };
  const fetchImpl=async()=>new Response('png-bytes',{headers:{'content-type':'image/png'}});
  const res=await prepareDesign({
    url:'https://www.figma.com/design/abcde/Huge?node-id=0-1',
    ids:[],all:true,guide:true,dir,imageDir:join(dir,'assets'),forceRefresh:false,
    origin:'https://api.melonbuild.com',fetchAst:async()=>ast,api,fetchImpl,
  });
  assert.equal(res.failed.length,0);
  assert.equal(res.deferredPreviews,true);
  assert.deepEqual(calls,[['/api/cli/v1/previews',['0:1']]]);
  const guideTxt=await readFile(res.guide,'utf8');
  assert.match(guideTxt,/Frame previews deferred/);
  assert.match(guideTxt,/melonbuild preview /);
  assert.match(guideTxt,/on-demand/);
});

test('packPreviewSheets 将 >=3 张小图按 1:1 拼入 <=1568px 拼版图，大图保持独立', async()=>{
  const {encodePng,decodePng}=await import('../src/png-crop.mjs');
  const {packPreviewSheets}=await import('../src/png-sheet.mjs');
  const {writeFile}=await import('node:fs/promises');
  const dir=await mkdtemp(join(tmpdir(),'mb-sheet-'));
  const make=async(name,w,h)=>{
    const f=join(dir,name);
    await writeFile(f,encodePng(w,h,Buffer.alloc(w*h*3,200),3));
    return f;
  };
  const files=[
    await make('1-10.png',1440,900),
    await make('1-11.png',400,200),
    await make('1-12.png',360,180),
    await make('1-13.png',500,260),
    await make('1-14.png',240,160),
  ];
  const {sheets,packedFiles}=await packPreviewSheets(files,dir);
  assert.equal(sheets.length,1);
  assert.deepEqual(sheets[0].ids,['1:13','1:11','1:12','1:14']);
  assert.equal(packedFiles.has(files[0]),false);
  assert.equal(packedFiles.size,4);
  const decoded=decodePng(await readFile(sheets[0].path));
  assert.ok(decoded.width<=1568&&decoded.height<=1568);
  // 手机竖屏（375x812）与中弹窗（980x640）也应被拼版，1440x1024 桌面整页保持独立；单张落单不强行成版
  const mixed=[
    await make('2-1.png',1440,1024),
    await make('2-2.png',375,812),
    await make('2-3.png',375,812),
    await make('2-4.png',980,640),
    await make('2-5.png',980,640),
  ];
  const res2=await packPreviewSheets(mixed,dir);
  assert.equal(res2.packedFiles.has(mixed[0]),false);
  assert.equal(res2.sheets.length,1);
  assert.equal(res2.packedFiles.size,3);
  for(const s of res2.sheets){const d=decodePng(await readFile(s.path));assert.ok(d.width<=1568&&d.height<=1568);}
});
