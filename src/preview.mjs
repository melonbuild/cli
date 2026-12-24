// 设计稿图：整张画布的总览图 + 每一帧的图，让 Agent 先看懂画面，再用 AST 取精确值。
import {mkdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {CliError} from './api.mjs';
import {download} from './assets.mjs';
import {atomicWrite} from './storage.mjs';
import {decodePng,cropPng} from './png-crop.mjs';

const nodeIdPattern=/^(?:\d{1,20}:\d{1,20}|I\d{1,20}:\d{1,20}(?:;\d{1,20}:\d{1,20})+)$/;
// 为文件扩展名和 atomicWrite 的临时后缀留出空间。
const maxNodeIdLength=200;
const fileStem=id=>id.replaceAll(':','-').replaceAll(';','_');

/** 过滤掉画布上不需要单独渲染预览图的细长横幅/批注条/极小碎片（短边 <100px 或长宽比 >8）。 */
export function isPreviewableFrame(f) {
  const w=f?.width??0,h=f?.height??0;
  if(!(w>0&&h>0))return true;
  const mn=Math.min(w,h),mx=Math.max(w,h);
  return mn>=100&&mx/mn<=8;
}
export function previewItems(ids,scale=1) {
  const s=Math.max(0.25,Math.min(1,Math.round(scale*100)/100));
  return ids.map(id=>({id,scale:s}));
}
/** 简单的受控并发执行器，任一任务抛出即传播错误。 */
async function mapPool(items,limit,fn) {
  if(!items.length)return [];
  const results=new Array(items.length);let cursor=0;
  const worker=async()=>{while(cursor<items.length){const i=cursor++;results[i]=await fn(items[i],i);}};
  await Promise.all(Array.from({length:Math.min(limit,items.length)},worker));
  return results;
}
/** 节点的设计稿尺寸：自身宽高、canvasXY 里的宽高，或模板主体的宽高 */
function sizeOf(ast,n) {
  const body=typeof n.t==='string'?ast.templates?.[n.t]?.body:null,pick=k=>[n[k],n.canvasXY?.[k==='width'?'width':'height'],body?.[k]].find(v=>typeof v==='number'&&v>0);
  return {width:pick('width'),height:pick('height')};
}
const FRAME_TAGS=new Set(['FRAME','GROUP','COMPONENT','COMPONENT_SET','INSTANCE']);
/** 画布结构：顶层节点（渲染对象）、它们合起来的范围、每一帧（分区 / 画布里的容器帧）的位置 */
export function canvasLayout(ast) {
  const roots=(ast.nodes??[]).filter(n=>n?.id!==undefined),rawFrames=[];let box=null;
  const grow=(x,y,w,h)=>{box=box?{x0:Math.min(box.x0,x),y0:Math.min(box.y0,y),x1:Math.max(box.x1,x+w),y1:Math.max(box.y1,y+h)}:{x0:x,y0:y,x1:x+w,y1:y+h};};
  (function walk(list,top){for(const n of list??[]){
    if(!n||typeof n!=='object')continue;
    const p=n.canvasXY,{width,height}=sizeOf(ast,n),placed=p&&typeof p.x==='number'&&width&&height;
    if(top&&placed)grow(p.x,p.y,width,height);
    // CANVAS 和 SECTION 始终是画布容器（含后端矫正为 SECTION 的多帧容器），统一继续递归找里面的帧
    if(n.tag==='CANVAS'||n.tag==='SECTION'){walk(n.children,top&&!placed);continue;}
    const tag=typeof n.t==='string'?ast.templates?.[n.t]?.body?.tag:n.tag;
    if(placed&&n.id!==undefined&&FRAME_TAGS.has(tag))rawFrames.push({id:String(n.id),x:p.x,y:p.y,width,height});
  }})(roots.flatMap(r=>r.tag==='CANVAS'?(r.children??[]):[r]),true);
  // 物理中心落在更大容器帧内部且尺寸更小的漂浮元素（如悬浮角标/滚动条）归属为该帧的 overlay，不单独成帧
  const frames=rawFrames.filter(f=>{
    const cx=f.x+f.width/2,cy=f.y+f.height/2;
    return !rawFrames.some(o=>o!==f&&f.width<o.width&&f.height<o.height&&cx>=o.x&&cx<=o.x+o.width&&cy>=o.y&&cy<=o.y+o.height);
  });
  return {roots:roots.map(r=>String(r.id)),box,frames};
}
const clamp=s=>Math.max(0.01,Math.min(1,Math.round(s*1000)/1000));

/** 只取低清总览，供确定实现范围。 */
export async function previewOverview(api,ast,{dir,quiet,fetchImpl,clientMode,signal}={}) {
  const {roots,box}=canvasLayout(ast);
  if(roots.length!==1||!box)return null;
  const scale=Math.max(0.05,clamp(2400/Math.max(box.x1-box.x0,box.y1-box.y0)));
  const result=await api('/api/cli/v1/previews',{fileKey:ast.fileKey,items:[{id:roots[0],scale}],...(clientMode?{clientMode}:{})});
  const link=result.images?.[roots[0]];
  if(!link)return null;
  const {data}=await download(link,{fetchImpl,signal,timeoutMs:60000});
  const file=resolve(dir,'overview.png');
  await atomicWrite(file,data,{overwrite:true});
  if(!quiet)console.error('已保存总览图：'+file);
  return file;
}

/** 判断画布能否通过单次整图渲染在本地按目标倍率裁出所有帧（未触及 Figma 4096px 上限）。 */
export function canCropCanvas(ast,scale=1) {
  const {roots,box,frames}=canvasLayout(ast);
  if(roots.length!==1||!box||!frames.length)return false;
  const bw=box.x1-box.x0,bh=box.y1-box.y0;
  return Math.max(bw,bh)*scale<=4096;
}

/** 整张画布按目标倍率渲染，在本地按坐标裁出每一帧。 */
async function previewCanvas(api,ast,{dir,scale,quiet,fetchImpl,clientMode,signal,skipOverview,onlyFrames}) {
  const {roots,box,frames}=canvasLayout(ast);
  if(roots.length!==1||!box||!frames.length)return null;
  const bw=box.x1-box.x0;
  const targets=onlyFrames ? frames.filter(frame=>onlyFrames.has(frame.id)) : frames;
  const fallbackIds=()=>{
    // 超大画布回退按帧渲染时，跳过画布零散小标注/细长标题条，只渲染真实界面单元
    const list=!onlyFrames&&targets.length>24 ? targets.filter(isPreviewableFrame) : targets;
    return (list.length?list:targets).map(f=>f.id);
  };
  // 超出 Figma 单图 4096px 渲染上限时跳过整图请求，改走按帧分批渲染（总览图与帧批次并发执行）
  if(!canCropCanvas(ast,scale)){
    return {
      saved:[],
      failed:fallbackIds(),
      overviewTask:skipOverview?null:()=>previewOverview(api,ast,{dir,quiet,fetchImpl,clientMode,signal}),
    };
  }
  const [overview,b]=await Promise.all([
    skipOverview?null:previewOverview(api,ast,{dir,quiet,fetchImpl,clientMode,signal}),
    api('/api/cli/v1/previews',{fileKey:ast.fileKey,items:[{id:roots[0],scale}],...(clientMode?{clientMode}:{})})
  ]);
  const out=resolve(dir);await mkdir(out,{recursive:true});
  const saved=overview?[overview]:[];
  const link=b.images?.[roots[0]];
  if(!link)return {saved,failed:fallbackIds()};
  let img;
  try {
    const {data}=await download(link,{fetchImpl,signal,maxImageBytes:256*1024*1024,timeoutMs:60000});
    img=decodePng(data);
  }catch(error){
    if(signal?.aborted||error.code==='UNSUPPORTED_IMAGE_HOST')throw error;
  }
  if(!img)return {saved,failed:fallbackIds()};
  // 渲染图的像素比例按实际尺寸算
  const k=img.width/bw,failed=[];
  for(const f of targets) {
    const png=cropPng(img,(f.x-box.x0)*k,(f.y-box.y0)*k,f.width*k,f.height*k);
    if(!png){failed.push(f.id);continue;}
    const file=join(out,fileStem(f.id)+'.png');await atomicWrite(file,png,{overwrite:true});saved.push(file);
  }
  if(!quiet)console.error(`已从整张画布裁出 ${targets.length-failed.length} 帧`);
  return {saved,failed};
}

export async function preview(api,ast,ids,options={}) {
  const {dir,scale:optScale=1,quiet=false,fetchImpl=fetch,clientMode,signal,skipOverview,onlyFrames}=options;
  const scale=Math.max(0.25,Math.min(1,Math.round(optScale*100)/100));
  if(!/^[a-zA-Z0-9]{5,128}$/.test(ast.fileKey??''))throw new CliError('INVALID_AST','AST 缺少 fileKey，请用 node-ast 重新获取。');
  const saved=[],failed=[];
  let overviewTask=null;
  if(!ids.length) {
    const r=await previewCanvas(api,ast,{dir,scale,quiet,fetchImpl,clientMode,signal,skipOverview,onlyFrames});
    if(r){
      saved.push(...r.saved);
      overviewTask=r.overviewTask??null;
      ids=r.failed;
      if(!ids.length){
        if(overviewTask){const file=await overviewTask();if(file)saved.push(file);}
        return {saved,failed};
      }
    }else{
      ids=onlyFrames ? [...onlyFrames] : canvasLayout(ast).frames.map(f=>f.id);
    }
    if(!ids.length)throw new CliError('INVALID_AST','AST 里没有可渲染的帧。');
  }
  ids=ids.map(rawId=>{
    const id=rawId.replaceAll('-',':');
    if(id.length>maxNodeIdLength||!nodeIdPattern.test(id)) {
      throw new CliError('INVALID_OPTIONS','节点 ID 须为 12:34 或 I12:34;56:78 格式，最多 200 个字符。收到 '+rawId);
    }
    return id;
  });
  // 按 60 个一批分批，总览图与各批次受控并发（最多 2 个，与服务端 per-token 上限对齐）
  const batches=[];
  for(let i=0;i<ids.length;i+=60)batches.push(ids.slice(i,i+60));
  const tasks=[
    ...(overviewTask?[async()=>{const file=await overviewTask();return {saved:file?[file]:[],failed:[]};}]:[]),
    ...batches.map(batch=>()=>previewFrames(api,ast,batch,{dir,scale,quiet,fetchImpl,clientMode,signal})),
  ];
  const results=await mapPool(tasks,2,fn=>fn());
  for(const r of results){saved.push(...r.saved);failed.push(...r.failed);}
  return {saved,failed};
}
async function previewFrames(api,ast,ids,{dir,scale=1,quiet=false,fetchImpl=fetch,clientMode,signal}={}) {
  const items=previewItems(ids,scale);
  const result=await api('/api/cli/v1/previews',{fileKey:ast.fileKey,items,...(clientMode?{clientMode}:{})});
  const out=resolve(dir);await mkdir(out,{recursive:true});
  const outcomes=await mapPool(ids,6,async id=>{
    const link=result.images?.[id];
    if(!link)return {ok:false,id};
    try {
      const {data,extension}=await download(link,{fetchImpl,signal,maxImageBytes:20*1024*1024});
      const file=join(out,fileStem(id)+'.'+extension);
      await atomicWrite(file,data,{overwrite:true});
      if(!quiet)console.error('已保存：'+file);
      return {ok:true,file};
    }catch(e){
      if(signal?.aborted||e instanceof CliError&&e.code==='UNSUPPORTED_IMAGE_HOST')throw e;
      return {ok:false,id};
    }
  });
  const saved=[],failed=[];
  for(const o of outcomes){if(o.ok)saved.push(o.file);else failed.push(o.id);}
  return {saved,failed};
}
