import {createHash,randomUUID} from 'node:crypto';
import {mkdir,readFile,rename,rm,lstat} from 'node:fs/promises';
import {resolve,relative,dirname,join,sep} from 'node:path';
import {atomicWrite} from './storage.mjs';
import {CliError,readBounded,DEFAULT_ORIGIN,WEBSITE_ORIGIN} from './api.mjs';
import {svgHint} from './svg-hint.mjs';
import {optimizeSvg} from './svg-optimize.mjs';
import {createPngOptimizer} from './png.mjs';
import {findProportionalSvgDuplicates} from './asset-sheet.mjs';
const digest=value=>createHash('sha256').update(value).digest('hex');
const assetKey=value=>digest(relaySource(new URL(value))??value);
export function assetUrl(value) {
  let url;try{url=new URL(value);}catch{throw new CliError('INVALID_IMAGE_URL','AST 图片链接无效。');}
  const host=url.hostname;
  if(relaySource(url)) {
    // The relay signature covers the expiry and source, so both production hosts can serve it.
    if(url.origin===WEBSITE_ORIGIN&&relayOrigin()===DEFAULT_ORIGIN)
      return new URL(url.pathname+url.search,DEFAULT_ORIGIN);
    return url;
  }
  const allowed=host==='figma.com'||host.endsWith('.figma.com')||host.endsWith('.figmausercontent.com')||
    /^figma-[a-z0-9-]+\.s3(?:[.-][a-z0-9-]+)*\.amazonaws\.com$/.test(host);
  if(url.protocol!=='https:'||url.username||url.password||url.port||!allowed)
    throw new CliError('UNSUPPORTED_IMAGE_HOST','仅支持 HTTPS 的 Figma 图片地址：'+host);
  return url;
}
// 国内网络下服务端把 Figma 图片地址换成 MelonBuild 的转发地址：/api/preview-image-v4/<过期>/<签名>/<原地址 base64url>
const relayOrigin=()=>{try{return new URL(process.env.MELONBUILD_API_URL??DEFAULT_ORIGIN).origin;}catch{return DEFAULT_ORIGIN;}};
/** 转发地址里编码的 Figma 原地址；不是转发地址返回 null */
export function relaySource(url) {
  const origin=relayOrigin();
  if(url.protocol!=='https:'||url.username||url.password||
     (url.origin!==origin&&!(origin===DEFAULT_ORIGIN&&url.origin===WEBSITE_ORIGIN)))return null;
  const m=url.pathname.match(/^\/api\/preview-image-v4\/\d+\/[A-Za-z0-9_-]+\/([A-Za-z0-9_-]+)$/);
  if(!m)return null;
  try{const source=Buffer.from(m[1],'base64url').toString('utf8');return /^https:\/\//.test(source)?source:null;}catch{return null;}
}
// Track image parameters through nested templates, so a text parameter containing a URL
// is never downloaded or changed merely because an image uses the same URL.
function mapImages(ast,mapSource) {
  const parameters=new Map(Object.keys(ast.templates??{}).map(name=>[name,new Set()]));
  function imageParams(value,out) {
    if(value&&typeof value==='object') {
      if(typeof value.$param==='string')out.add(value.$param);
      else if(Array.isArray(value))value.forEach(v=>imageParams(v,out));
    }
  }
  function discover(value,out) {
    if(!value||typeof value!=='object')return;
    if(Array.isArray(value)){value.forEach(v=>discover(v,out));return;}
    for(const [key,v] of Object.entries(value)) {
      if(key==='src'||key==='backgroundImage')imageParams(v,out);
      if(key==='args'&&value.t)for(const name of parameters.get(value.t)??[])imageParams(v?.[name],out);
      if(!['text','name','label'].includes(key))discover(v,out);
    }
  }
  let changed=true;
  while(changed) {
    changed=false;
    for(const [name,template] of Object.entries(ast.templates??{})) {
      const marked=parameters.get(name),before=marked.size;discover(template.body,marked);if(marked.size!==before)changed=true;
    }
  }
  function source(value) {
    if(typeof value!=='string')return value;
    if(/^https?:\/\//.test(value))return mapSource(value);
    return css(value);
  }
  function css(value) {
    return value.replace(/url\(\s*['"]?(https?:\/\/[^\s)'"<>]+)['"]?\s*\)/g,(whole,url)=>{
      const replaced=mapSource(url);return replaced===url?whole:'url('+JSON.stringify(replaced)+')';
    });
  }
  function walk(value,key='') {
    if(['text','name','label','fileKey'].includes(key))return value;
    if(typeof value==='string')return key==='src'?source(value):css(value);
    if(Array.isArray(value))return value.map(v=>walk(v,key));
    if(!value||typeof value!=='object')return value;
    const result={};
    for(const [k,v] of Object.entries(value)) {
      if(k==='args'&&value.t&&v&&typeof v==='object') {
        const names=parameters.get(value.t)??new Set();
        result[k]=Object.fromEntries(Object.entries(v).map(([n,item])=>[n,names.has(n)?source(item):walk(item,n)]));
      }else result[k]=walk(v,k);
    }
    return result;
  }
  const result=walk(ast);
  for(const [name,template] of Object.entries(ast.templates??{})) {
    for(const field of ['params'])if(template[field])for(const key of parameters.get(name)??[])
      if(Object.hasOwn(template[field],key))result.templates[name][field][key]=source(template[field][key]);
    for(const [variant,values] of Object.entries(template.variants??{}))for(const key of parameters.get(name)??[])
      if(Object.hasOwn(values,key))result.templates[name].variants[variant][key]=source(values[key]);
  }
  return result;
}
export function imageLinks(ast) {
  const links=new Set();mapImages(ast,url=>{assetUrl(url);links.add(url);return url;});return [...links];
}
export function replaceLinks(ast,replacements) {
  return mapImages(ast,url=>replacements.get(url)??url);
}
const extensions={'image/svg+xml':'svg','image/png':'png','image/jpeg':'jpg','image/gif':'gif','image/webp':'webp','image/avif':'avif','image/bmp':'bmp','image/x-icon':'ico','application/pdf':'pdf'};
const mediaTypes=Object.fromEntries(Object.entries(extensions).map(([type,extension])=>[extension,type]));
// Figma's SVG export sometimes leaves a <g> unclosed; browsers then refuse to draw the whole image.
// Close what is still open right before the tag that ends it, so the drawing order is unchanged.
export function repairSvg(text) {
  const open=[];let out='',last=0,changed=false;
  for(const m of text.matchAll(/<(\/?)([a-zA-Z][\w:.-]*)(?:\s[^>]*?)?(\/?)>/g)) {
    if(m[3])continue;
    if(!m[1]){open.push(m[2]);continue;}
    if(!open.includes(m[2]))continue;
    let close='';while(open.length&&open.at(-1)!==m[2]){close+='</'+open.pop()+'>';changed=true;}
    open.pop();out+=text.slice(last,m.index)+close;last=m.index;
  }
  return changed?out+text.slice(last):text;
}
// Readable, stable file names: the Figma layer that shows the image, plus part of the URL digest.
// Strictly anchored full-name match for official Figma/Sketch default layer names only;
// semantic icon names like "Copy", "Star", "Arrow", or "Line" are never treated as generic.
const GENERIC_BASE='(?:Frame|Group|Section|Slice|Rectangle|Ellipse|Oval|Polygon|Vector|Path|Shape|Combined\\s+Shape|Union|Subtract|Intersect|Exclude|Boolean|Mask(?:\\s+group)?|Image|Bitmap|画框|画板|编组|切片|矩形|椭圆形?|多边形|矢量|路径|形状(?:结合)?|布尔|蒙版组?|位图|图片)';
const GENERIC_SUFFIX='(?:\\s*(?:\\(Stroke\\)|Copy|备份|\\d+))*';
const NUMBERED_SHAPE='(?:Line|Star|直线|星形)(?:\\s*(?:\\(Stroke\\)|Copy|备份|\\d+))+';
export const GENERIC=new RegExp(`^(?:${GENERIC_BASE}${GENERIC_SUFFIX}|${NUMBERED_SHAPE})$`,'i');
export function slugName(name) {
  const parts=String(name??'').split('/').map(part=>part.trim()).filter(Boolean);
  for(const part of [parts.at(-1),...parts.slice(0,-1).reverse()]) {
    if(!part||GENERIC.test(part))continue;
    const clean=part.toLowerCase().replace(/\b(frame|group|vector|rectangle|union|subtract|mask|layer)\b/g,' ').replace(/\b\d+\b/g,' ');
    if(/[\u4e00-\u9fff]/.test(clean)){const cjk=clean.replace(/[^a-z0-9\u4e00-\u9fff]+/g,'-').replace(/^[-\d]+|-+$/g,'');if(cjk)return cjk.slice(0,24);}
    const ascii=clean.replace(/[^a-z0-9]+/g,'-').replace(/^[-\d]+|-+$/g,'');if(ascii.length>=2)return ascii.slice(0,40);
  }
  return 'image';
}
export function imageNames(ast) {
  const names=new Map(),templates=ast.templates??{},styles=ast.globalStyles??{};
  const label=chain=>{for(let i=chain.length-1;i>=0&&i>=chain.length-6;i--){const n=chain[i]?.name;if(typeof n==='string'&&n&&!GENERIC.test(n))return n;}return chain.at(-1)?.name;};
  const note=(value,name)=>{if(typeof value==='string'&&/^https?:\/\//.test(value)&&name&&!names.has(value))names.set(value,name);};
  const paramNames={},styleOwner={};
  (function bodies(){for(const [t,def] of Object.entries(templates))(function walk(node,chain){
    if(!node||typeof node!=='object')return;const next=[...chain,node];
    for(const [k,v] of Object.entries(node))if(v&&typeof v==='object'&&typeof v.$param==='string'&&(k==='src'||k==='fills'||k==='maskFills'))(paramNames[t]??={})[v.$param]=label(next);
    (node.children??[]).forEach(c=>walk(c,next));
  })(def.body,[]);})();
  const visit=(node,chain)=>{
    if(!node||typeof node!=='object')return;const next=[...chain,node];
    if(typeof node.t==='string'){const pn=paramNames[node.t]??{},t=templates[node.t]??{};
      for(const src of [node.args??{},t.params??{},...Object.values(t.variants??{})])for(const [k,v] of Object.entries(src)){
        if(pn[k]){note(v,pn[k]);if(typeof v==='string'&&v in styles)styleOwner[v]??=pn[k];}}
      (node.children??[]).forEach(c=>visit(c,next));return;}
    note(node.src,label(next));
    for(const k of ['fills','maskFills'])if(typeof node[k]==='string')styleOwner[node[k]]??=label(next)+(k==='maskFills'?' mask':'');
    (node.children??[]).forEach(c=>visit(c,next));
  };
  (ast.nodes??[]).forEach(n=>visit(n,[]));for(const def of Object.values(templates))visit(def.body,[]);
  for(const [key,value] of Object.entries(styles))for(const m of JSON.stringify(value).matchAll(/url\(\\?"?(https?:\/\/[^)"\\]+)/g))note(m[1],styleOwner[key]??'image');
  return names;
}
export const FALLBACK_ASSET_FILE=/^(?:icon(?:-image)?|image)-[0-9a-f]{4}\.[a-z0-9]+$/i;
export const isFallbackAssetFile=name=>FALLBACK_ASSET_FILE.test(String(name??''));

function fileName(name,id,extension) {
  const slug=slugName(name),photo=extension!=='svg';
  const base=photo||/icon|logo/.test(slug)?slug:'icon-'+slug;
  return base+'-'+id.slice(0,4)+'.'+extension;
}
function resourceInfo(data,extension) {
  // Inspect locally without copying the SVG (and its encoded pixels) into the AST or manifest.
  return {mediaType:mediaTypes[extension],...(extension==='svg'?{
    containsEmbeddedImages:/\b(?:xlink:)?href\s*=\s*["']\s*data:image\//i.test(data.toString('utf8')),
  }:{})};
}
/**
 * 下载一张图。转发地址失败（连不上、超时、服务端出错）时自动直连 Figma 原地址；
 * 原图本身失效（403 / 404 / 410）不重试，直连也一样拿不到。
 */
export async function download(url,options) {
  const source=relaySource(assetUrl(url));
  if(!source)return fetchImage(url,options);
  try{return await fetchImage(url,options);}
  catch(e){
    if(options.signal?.aborted||[403,404,410].includes(e.status))throw e;
    return fetchImage(source,options);
  }
}
async function fetchImage(url,{fetchImpl=fetch,signal,maxImageBytes=64*1024*1024,timeoutMs=20000}) {
  let current=assetUrl(url);
  for(let redirects=0;redirects<=5;redirects++) {
    const response=await fetchImpl(current,{redirect:'manual',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(timeoutMs)]):AbortSignal.timeout(timeoutMs)});
    if([301,302,303,307,308].includes(response.status)) {
      await response.body?.cancel();
      const location=response.headers.get('location');if(!location)throw new CliError('IMAGE_REDIRECT','图片重定向缺少目标地址。');
      current=assetUrl(new URL(location,current).href);continue;
    }
    if(!response.ok){await response.body?.cancel();throw new CliError(response.status===403?'IMAGE_URL_EXPIRED':'IMAGE_DOWNLOAD_FAILED','图片下载失败，HTTP '+response.status,{status:response.status});}
    const type=(response.headers.get('content-type')||'').split(';')[0].trim().toLowerCase();
    const extension=extensions[type];
    if(!extension){await response.body?.cancel();throw new CliError('INVALID_IMAGE_TYPE','图片返回了不支持的文件类型。');}
    const data=await readBounded(response,maxImageBytes);
    if(!data.length)throw new CliError('EMPTY_IMAGE','图片内容为空。');
    return {data,extension};
  }
  throw new CliError('IMAGE_REDIRECT','图片重定向次数过多。');
}
export async function localizeImages(ast,options) {
  const local=await downloadImages(imageLinks(ast),imageNames(ast),options);
  return {...local,ast:replaceLinks(ast,local.replacements)};
}
// HTML 中图片只出现在 src 属性（&amp; 转义）和 CSS url() 里；正文里的链接文字不动
const HTML_IMAGE=/(\bsrc=["']|url\(\s*["']?)(https:\/\/[^\s"'<>\\)]+)/g;
export function htmlImageLinks(html) {
  const links=new Set();
  for(const [,,raw] of html.matchAll(HTML_IMAGE)) {
    const url=raw.replaceAll('&amp;','&');
    try{assetUrl(url);links.add(url);}catch{}
  }
  return [...links];
}
export async function localizeHtmlImages(html,options) {
  const local=await downloadImages(htmlImageLinks(html),new Map(),options);
  // 本地路径逐段编码，放进属性和未加引号的 CSS url() 都安全
  const safe=path=>path.split('/').map(part=>part==='.'||part==='..'?part:encodeURIComponent(part).replace(/[()']/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase())).join('/');
  const result=html.replace(HTML_IMAGE,(whole,prefix,raw)=>{const path=local.replacements.get(raw.replaceAll('&amp;','&'));return path?prefix+safe(path):whole;});
  return {...local,html:result};
}
async function downloadImages(urls,names,{svgHints,imageDir,output,manifestPath,fetchImpl=fetch,signal,onProgress=()=>{},maxImageBytes=64*1024*1024,maxTotalBytes=512*1024*1024}) {
  const directory=resolve(imageDir),base=output?dirname(resolve(output)):process.cwd();
  await mkdir(directory,{recursive:true});
  manifestPath??=join(directory,'.melonbuild-assets.json');
  let previous={};try{previous=JSON.parse(await readFile(manifestPath,'utf8')).assets??{};}catch{}
  const png=createPngOptimizer(),assets={},failed=[],replacements=new Map(),written=new Set();let cursor=0,totalBytes=0;
  const worker=async()=>{
    while(cursor<urls.length) {
      if(signal?.aborted)throw new CliError('CANCELED','图片下载已取消。');
      // 转发地址每小时会变，下载记录按 Figma 原地址记，重试时能复用已下载的文件
      const url=urls[cursor++],id=assetKey(url);
      try {
        let file,checksum,bytes,info,hint,restored=false;
        const cached=previous[id];
        if(cached&&/^[^/\\]{1,120}\.(svg|png|jpg|gif|webp|avif|bmp|ico|pdf)$/.test(cached.file??'')&&!cached.file.startsWith('.')) {
          file=join(directory,cached.file);
          const stat=await lstat(file).catch(()=>null);
          if(stat?.isFile()&&!stat.isSymbolicLink()&&stat.size<=maxImageBytes) {
            const data=await readFile(file);
            if(digest(data)===cached.sha256){
              checksum=cached.sha256;bytes=data.length;info=resourceInfo(data,cached.file.split('.').pop());
              if(svgHints&&cached.file.endsWith('.svg'))hint=svgHint(data);
              restored=true;
            }
          }
        }
        if(!restored) {
          let result;
          for(let attempt=0;attempt<2;attempt++) {
            try{result=await download(url,{fetchImpl,signal,maxImageBytes});break;}
            catch(e){if(signal?.aborted||e instanceof CliError&&!(e.status>=500)||attempt===1)throw e;}
          }
          if(result.extension==='svg') {
            const text=result.data.toString('utf8'),fixed=repairSvg(text),optimized=optimizeSvg(fixed);
            if(fixed!==text)result.repaired=true;
            if(optimized!==text)result.data=Buffer.from(optimized,'utf8');
            if(svgHints)hint=svgHint(result.data);
          }
          // PNG 做无损压缩：格式不变、逐像素一致
          if(result.extension==='png')result.data=await png.optimize(result.data);
          bytes=result.data.length;checksum=digest(result.data);
          file=join(directory,fileName(names.get(url),id,result.extension));
          info={...resourceInfo(result.data,result.extension),...(result.repaired?{repairedSvg:true}:{})};
          if(totalBytes+bytes>maxTotalBytes)throw new CliError('IMAGE_TOTAL_TOO_LARGE','图片总体积超过本次下载上限。');
          const existing=await lstat(file).catch(()=>null);
          if(existing) {
            if(!existing.isFile()||existing.isSymbolicLink()||existing.size>maxImageBytes||digest(await readFile(file))!==checksum)
              throw new CliError('IMAGE_FILE_CONFLICT','图片文件已存在且内容不一致：'+file);
          }else {await atomicWrite(file,result.data);written.add(file);}
        }
        totalBytes+=bytes;
        if(totalBytes>maxTotalBytes)throw new CliError('IMAGE_TOTAL_TOO_LARGE','图片总体积超过本次下载上限。');
        const filename=file.split(sep).pop();
        assets[id]={url,file:filename,sha256:checksum,bytes,...info};
        const local=relative(base,file).split(sep).join('/');
        const src=local.startsWith('.')?local:'./'+local;
        replacements.set(url,src);
        if(hint)svgHints.set(src,hint);
        onProgress({ok:true,restored,file,total:urls.length});
      }catch(e){if(signal?.aborted)throw new CliError('CANCELED','图片下载已取消。');failed.push({url,code:e.code||'IMAGE_DOWNLOAD_FAILED',message:e instanceof CliError?e.message:'图片下载失败，请检查网络后重试。'});onProgress({ok:false,total:urls.length});}
    }
  };
  let renderedCache;
  try{
    const outcomes=await Promise.allSettled(Array.from({length:Math.min(4,urls.length)},worker));const rejected=outcomes.find(r=>r.status==='rejected');if(rejected)throw rejected.reason;
    // 内容完全相同的图片（不同节点导出了同一张图）只留一份：优先保留非兜底占位名（避开 icon-image-xxxx / icon-xxxx / image-xxxx），否则按首次出现顺序留第一个
    const groups=new Map();
    for(const url of urls) {
      const id=assetKey(url),entry=assets[id];if(!entry)continue;
      const list=groups.get(entry.sha256)??[];
      list.push({url,id,entry});
      groups.set(entry.sha256,list);
    }
    for(const list of groups.values()) {
      if(list.length<2)continue;
      const chosen=list.find(x=>!isFallbackAssetFile(x.entry.file))??list[0];
      const keepLocal=replacements.get(chosen.url);
      for(const item of list) {
        if(item.entry.file===chosen.entry.file)continue;
        const duplicate=join(directory,item.entry.file);
        if(written.has(duplicate))await rm(duplicate,{force:true});
        assets[item.id]={...item.entry,file:chosen.entry.file};
        replacements.set(item.url,keepLocal);
      }
    }
    // 严格等比缩放的重复 SVG（同宽高比、渲染像素严格一致，仅整体尺寸不同）保留最大尺寸的一份，
    // 并同步更新 manifest 里的 file/sha256/bytes，保证断点续传校验一致；渲染缓存供后续总览拼图复用。
    try {
      const uniqueFiles=[...new Set(Object.values(assets).map(e=>join(directory,e.file)))];
      const prop=await findProportionalSvgDuplicates(uniqueFiles);
      renderedCache=prop.renderedCache;
      if(prop.duplicates.size) {
        const entryByPath=new Map();
        const localByPath=new Map();
        for(const url of urls) {
          const entry=assets[assetKey(url)];if(!entry)continue;
          const p=join(directory,entry.file);
          if(!entryByPath.has(p))entryByPath.set(p,entry);
          if(!localByPath.has(p))localByPath.set(p,replacements.get(url));
        }
        const dupGroups=new Map();
        for(const [dupPath,keepPath] of prop.duplicates) {
          const list=dupGroups.get(keepPath)??[];
          list.push(dupPath);
          dupGroups.set(keepPath,list);
        }
        for(const [keepPath,dupPaths] of dupGroups) {
          let keepEntry=entryByPath.get(keepPath),keepLocal=localByPath.get(keepPath);
          if(!keepEntry||!keepLocal)continue;
          let keepFile=keepEntry.file;
          // 跨尺寸合并保留最大尺寸的 SVG 内容；若最大尺寸那份是兜底占位名而同组存在语义名，则继承语义名（保留原哈希后缀防冲突）
          if(isFallbackAssetFile(keepFile)&&written.has(keepPath)) {
            const semanticDup=dupPaths.map(p=>p.split(sep).pop()).find(f=>!isFallbackAssetFile(f));
            const suffix=keepFile.match(/(-[0-9a-f]{4}\.svg)$/i)?.[1];
            const stem=semanticDup?.replace(/-[0-9a-f]{4}\.svg$/i,'');
            if(stem&&suffix&&stem+suffix!==keepFile) {
              const betterFile=stem+suffix,betterPath=join(directory,betterFile);
              if(!(await lstat(betterPath).catch(()=>null))) {
                await rename(keepPath,betterPath);
                written.delete(keepPath);written.add(betterPath);
                const cached=renderedCache.get(keepPath);
                if(cached){renderedCache.delete(keepPath);renderedCache.set(betterPath,{...cached,fp:betterPath,name:betterFile});}
                const nextLocal=relative(base,betterPath).split(sep).join('/');
                const betterLocal=nextLocal.startsWith('.')?nextLocal:'./'+nextLocal;
                for(const url of urls) {
                  const id=assetKey(url),entry=assets[id];
                  if(!entry||entry.file!==keepFile)continue;
                  assets[id]={...entry,file:betterFile};
                  replacements.set(url,betterLocal);
                }
                if(svgHints&&svgHints.has(keepLocal)){svgHints.set(betterLocal,svgHints.get(keepLocal));svgHints.delete(keepLocal);}
                keepEntry={...keepEntry,file:betterFile};
                keepFile=betterFile;
                keepLocal=betterLocal;
              }
            }
          }
          for(const dupPath of dupPaths) {
            if(written.has(dupPath))await rm(dupPath,{force:true});
            renderedCache.delete(dupPath);
            const dupFile=dupPath.split(sep).pop();
            for(const url of urls) {
              const id=assetKey(url),entry=assets[id];
              if(!entry||entry.file!==dupFile)continue;
              const prevLocal=replacements.get(url);
              assets[id]={...entry,file:keepFile,sha256:keepEntry.sha256,bytes:keepEntry.bytes};
              replacements.set(url,keepLocal);
              if(svgHints&&prevLocal&&!svgHints.has(keepLocal)&&svgHints.has(prevLocal))svgHints.set(keepLocal,svgHints.get(prevLocal));
            }
          }
        }
      }
    }catch{}
  }
  finally{await png.close();await atomicWrite(manifestPath,JSON.stringify({version:1,assets:{...previous,...assets},failed},null,2)+'\n',{overwrite:true,privateFile:true});}
  return {replacements,total:urls.length,downloaded:replacements.size,failed,manifestPath,assets,renderedCache};
}
