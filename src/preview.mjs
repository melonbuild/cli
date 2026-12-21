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

/** 在 AST 里找节点的设计稿宽度。复用模板内的节点可能没有单独出现在节点树里。 */
export function unitWidths(ast,ids) {
  const want=new Set(ids),found=new Map();
  (function walk(list){for(const n of list??[]){if(!n||typeof n!=='object')continue;
    if(n.id!==undefined&&want.has(String(n.id))&&!found.has(String(n.id))){
      const body=typeof n.t==='string'?ast.templates?.[n.t]?.body:null;
      found.set(String(n.id),[n.width,n.canvasXY?.width,body?.width].find(w=>typeof w==='number'&&w>0));
    }
    walk(n.children);}})(ast.nodes);
  return ids.map(id=>({id,width:found.get(id)}));
}
export function previewItems(ast,ids,targetWidth) {
  return unitWidths(ast,ids).map(({id,width})=>({id,scale:width?Math.max(0.05,Math.min(1,Math.round(targetWidth/width*100)/100)):0.5}));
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
const screenWidth=frames=>{const w=frames.map(f=>f.width).filter(w=>w>=100);const m=new Map();for(const x of w)m.set(x,(m.get(x)||0)+1);return [...m].sort((a,b)=>b[1]-a[1])[0]?.[0]??375;};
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

/** 整张画布用细节图倍率渲染，在本地按坐标裁出每一帧。 */
async function previewCanvas(api,ast,{dir,width,quiet,fetchImpl,clientMode,signal,skipOverview,onlyFrames}) {
  const {roots,box,frames}=canvasLayout(ast);
  if(roots.length!==1||!box||!frames.length)return null;
  const bw=box.x1-box.x0,bh=box.y1-box.y0,sw=screenWidth(frames),scale=Math.max(0.05,clamp(width/sw));
  const targets=onlyFrames ? frames.filter(frame=>onlyFrames.has(frame.id)) : frames;
  const fallbackIds=()=>{
    // 超大画布回退按帧渲染时，跳过画布零散小标注/细长标题条（短边 <100px 或长宽比 >8），只渲染真实界面单元
    const list=!onlyFrames&&targets.length>24
      ? targets.filter(f=>{const mn=Math.min(f.width,f.height),mx=Math.max(f.width,f.height);return mn>=100&&mx/Math.max(1,mn)<=8;})
      : targets;
    return (list.length?list:targets).map(f=>f.id);
  };
  // Figma 单图渲染上限 4096px；提前算单屏有效像素宽，不够目标 75% 时直接跳过整图请求，改走按帧分批高清渲染
  const expectedScreenPx=sw*Math.min(scale,4096/Math.max(1,bw,bh));
  if(expectedScreenPx<width*0.75){
    const overview=skipOverview?null:await previewOverview(api,ast,{dir,quiet,fetchImpl,clientMode,signal});
    return {saved:overview?[overview]:[],failed:fallbackIds()};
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
  const {dir,width:optWidth,quiet=false,fetchImpl=fetch,clientMode,signal,skipOverview,onlyFrames}=options;
  const sw=screenWidth(canvasLayout(ast).frames);
  const width=optWidth??Math.min(sw,800);
  if(!/^[a-zA-Z0-9]{5,128}$/.test(ast.fileKey??''))throw new CliError('INVALID_AST','AST 缺少 fileKey，请用 node-ast 重新获取。');
  const saved=[],failed=[];
  if(!ids.length) {
    const r=await previewCanvas(api,ast,{dir,width,quiet,fetchImpl,clientMode,signal,skipOverview,onlyFrames});
    if(r){
      saved.push(...r.saved);
      ids=r.failed;
      if(!ids.length)return {saved,failed};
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
  // 按 60 个一批自动分批
  for(let i=0;i<ids.length;i+=60){const r=await previewFrames(api,ast,ids.slice(i,i+60),{dir,width,quiet,fetchImpl,clientMode,signal});saved.push(...r.saved);failed.push(...r.failed);}
  return {saved,failed};
}
async function previewFrames(api,ast,ids,{dir,width=400,quiet=false,fetchImpl=fetch,clientMode,signal}={}) {
  const items=previewItems(ast,ids,width);
  const result=await api('/api/cli/v1/previews',{fileKey:ast.fileKey,items,...(clientMode?{clientMode}:{})});
  const out=resolve(dir);await mkdir(out,{recursive:true});
  const saved=[],failed=[];
  for(const id of ids) {
    const link=result.images?.[id];
    if(!link){failed.push(id);continue;}
    try {
      const {data,extension}=await download(link,{fetchImpl,signal,maxImageBytes:20*1024*1024});
      const file=join(out,fileStem(id)+'.'+extension);
      await atomicWrite(file,data,{overwrite:true});
      saved.push(file);if(!quiet)console.error('已保存：'+file);
    }catch(e){if(signal?.aborted||e instanceof CliError&&e.code==='UNSUPPORTED_IMAGE_HOST')throw e;failed.push(id);}
  }
  return {saved,failed};
}
