// 使用 @resvg/resvg-wasm（纯 WebAssembly，零浏览器依赖）将本地导出的 SVG/位图素材
// 渲染并拼版为中性灰蓝底的资产总览图（<=1568px），并生成编号 ↔ 文件名 + 原始尺寸映射表。
import {readFile,mkdir} from 'node:fs/promises';
import {basename,extname,join} from 'node:path';
import {initWasm,Resvg} from '@resvg/resvg-wasm';
import {encodePng} from './png-crop.mjs';
import {drawText,fillRect,measureText} from './png-sheet.mjs';
import {atomicWrite} from './storage.mjs';

const RASTER_MIME={
  '.png':'image/png',
  '.jpg':'image/jpeg',
  '.jpeg':'image/jpeg',
};

let wasmReady=null;
async function ensureWasm() {
  if(!wasmReady) {
    wasmReady=(async()=>{
      const candidates=[
        new URL('./resvg_bg.wasm',import.meta.url),
        new URL('../node_modules/@resvg/resvg-wasm/index_bg.wasm',import.meta.url),
      ];
      let bytes=null;
      for(const url of candidates) {
        try{bytes=await readFile(url);break;}catch{}
      }
      if(!bytes)throw new Error('resvg_bg.wasm not found');
      await initWasm(bytes);
    })().catch(err=>{wasmReady=null;throw err;});
  }
  return wasmReady;
}

function svgDimensions(svg) {
  const open=/<svg\b([^<>]*)>/i.exec(svg);
  if(!open)return null;
  const attrs=open[1];
  const wM=/\bwidth\s*=\s*["']([\d.]+)(?:px)?["']/i.exec(attrs);
  const hM=/\bheight\s*=\s*["']([\d.]+)(?:px)?["']/i.exec(attrs);
  if(wM&&hM)return {w:Math.round(Number(wM[1])),h:Math.round(Number(hM[1]))};
  const vb=/\bviewBox\s*=\s*["']([^"']+)["']/i.exec(attrs);
  if(vb) {
    const p=vb[1].trim().split(/[\s,]+/).map(Number);
    if(p.length===4&&p.every(Number.isFinite))return {w:Math.round(p[2]),h:Math.round(p[3])};
  }
  return null;
}

function renderSvgFit(svgStr,maxSide) {
  let resvg=new Resvg(svgStr,{fitTo:{mode:'width',value:maxSide}});
  let img;
  try {
    img=resvg.render();
    if(img.height>maxSide) {
      img.free?.();img=null;
      resvg.free?.();resvg=new Resvg(svgStr,{fitTo:{mode:'height',value:maxSide}});
      img=resvg.render();
    }
    return {w:img.width,h:img.height,rgba:new Uint8Array(img.pixels)};
  } finally {
    img?.free?.();
    resvg?.free?.();
  }
}

function pngDimensions(buf) {
  if(buf.length>=24&&buf[0]===0x89&&buf[1]===0x50&&buf[2]===0x4e&&buf[3]===0x47) {
    return {w:buf.readUInt32BE(16),h:buf.readUInt32BE(20)};
  }
  return null;
}

function jpegDimensions(buf) {
  if(buf.length<4||buf[0]!==0xff||buf[1]!==0xd8)return null;
  let i=2;
  while(i+9<buf.length) {
    if(buf[i]!==0xff){i++;continue;}
    const m=buf[i+1];
    if(m===0xd9||m===0xda)break;
    const len=buf.readUInt16BE(i+2);
    if((m>=0xc0&&m<=0xc3)||(m>=0xc5&&m<=0xc7)||(m>=0xc9&&m<=0xcb)||(m>=0xcd&&m<=0xcf)) {
      return {h:buf.readUInt16BE(i+5),w:buf.readUInt16BE(i+7)};
    }
    if(len<2)break;
    i+=2+len;
  }
  return null;
}

function compositeRgba(dstRgb,dw,dh,dx,dy,rgba,sw,sh) {
  for(let y=0;y<sh;y++) {
    const ty=dy+y;
    if(ty<0||ty>=dh)continue;
    for(let x=0;x<sw;x++) {
      const tx=dx+x;
      if(tx<0||tx>=dw)continue;
      const si=(y*sw+x)*4;
      const a=rgba[si+3];
      if(!a)continue;
      const di=(ty*dw+tx)*3;
      if(a===255){dstRgb[di]=rgba[si];dstRgb[di+1]=rgba[si+1];dstRgb[di+2]=rgba[si+2];}
      else{
        const inv=255-a;
        dstRgb[di]=(rgba[si]*a+dstRgb[di]*inv+127)/255|0;
        dstRgb[di+1]=(rgba[si+1]*a+dstRgb[di+1]*inv+127)/255|0;
        dstRgb[di+2]=(rgba[si+2]*a+dstRgb[di+2]*inv+127)/255|0;
      }
    }
  }
}

function svgInnerBody(svg) {
  const m=/^<svg\b([^<>]*)>([\s\S]*)<\/svg>$/i.exec(svg.trim());
  if(!m)return null;
  if(!/\bviewBox\s*=\s*["']0(?:\.0+)?[\s,]+0(?:\.0+)?[\s,]+[\d.]+[\s,]+[\d.]+["']/i.test(m[1]))return null;
  const body=m[2].trim();
  return body||null;
}

async function renderFileItem(fp,iconMax) {
  const name=basename(fp);
  const ext=extname(fp).toLowerCase();
  if(ext!=='.svg'&&!Object.hasOwn(RASTER_MIME,ext))return null;
  let svgStr,origDim=null,innerBody=null;
  if(ext==='.svg') {
    svgStr=await readFile(fp,'utf8');
    origDim=svgDimensions(svgStr);
    innerBody=svgInnerBody(svgStr);
  }else {
    const buf=await readFile(fp);
    origDim=ext==='.png'?pngDimensions(buf):(ext==='.jpg'||ext==='.jpeg')?jpegDimensions(buf):null;
    svgStr=`<svg xmlns="http://www.w3.org/2000/svg" width="${iconMax}" height="${iconMax}" viewBox="0 0 ${iconMax} ${iconMax}"><image href="data:${RASTER_MIME[ext]};base64,${buf.toString('base64')}" width="${iconMax}" height="${iconMax}" preserveAspectRatio="xMidYMid meet"/></svg>`;
  }
  const {w,h,rgba}=renderSvgFit(svgStr,iconMax);
  return {fp,name,ext,origDim,innerBody,w,h,rgba};
}

// 视觉去重仅对图标/小图形生效（<=128px 时 64px 渲染最多 2x 降采样，细节不失真）；
// 超大插画/卡片只走无损 SHA-256 去重，避免微弱文字或角标差异在降采样时被抹平。
const MAX_PROP_SVG_SIDE=128;

function sameProportionalSvg(a,b) {
  if(!a.origDim||!b.origDim||!a.origDim.w||!a.origDim.h||!b.origDim.w||!b.origDim.h)return false;
  if(a.w!==b.w||a.h!==b.h)return false;
  const arA=a.origDim.w/a.origDim.h,arB=b.origDim.w/b.origDim.h;
  if(Math.abs(arA-arB)>0.02)return false;
  const pa=a.rgba,pb=b.rgba;
  let maxA=0,maxB=0;
  for(let i=3;i<pa.length;i+=4){if(pa[i]>maxA)maxA=pa[i];if(pb[i]>maxB)maxB=pb[i];}
  const maxAlpha=Math.max(maxA,maxB);
  if(!maxAlpha||Math.abs(maxA-maxB)>=10)return false;
  // 按自身最大不透明度归一化像素差，避免低透明度浅灰图标（如 opacity 0.1~0.4）差值被压缩而误合并
  const scale=255/maxAlpha;
  const inkMin=Math.max(2,Math.round(maxAlpha*0.05));
  const totalPx=pa.length/4;
  let diffSum=0,inkPx=0,highDiffPx=0;
  let rA=0,gA=0,bA=0,aA=0,rB=0,gB=0,bB=0,aB=0;
  for(let i=0;i<pa.length;i+=4) {
    const aa=pa[i+3]/255,ab=pb[i+3]/255;
    const isInk=pa[i+3]>inkMin||pb[i+3]>inkMin;
    const dr=Math.abs(pa[i]*aa-pb[i]*ab);
    const dg=Math.abs(pa[i+1]*aa-pb[i+1]*ab);
    const db=Math.abs(pa[i+2]*aa-pb[i+2]*ab);
    const da=Math.abs(pa[i+3]-pb[i+3]);
    const d=Math.max(dr,dg,db,da)*scale;
    diffSum+=d;
    if(isInk) {
      inkPx++;
      if(d>24)highDiffPx++;
      rA+=pa[i]*aa;gA+=pa[i+1]*aa;bA+=pa[i+2]*aa;aA+=pa[i+3];
      rB+=pb[i]*ab;gB+=pb[i+1]*ab;bB+=pb[i+2]*ab;aB+=pb[i+3];
    }
  }
  if(!inkPx)return false;
  if(diffSum/totalPx>=1.5)return false;
  if(diffSum/inkPx>=10)return false;
  if(highDiffPx/inkPx>=0.06)return false;
  if(Math.abs(aA-aB)/inkPx*scale>=6)return false;
  const normA=aA/255,normB=aB/255;
  if(normA>1&&normB>1) {
    if(Math.max(Math.abs(rA/normA-rB/normB),Math.abs(gA/normA-gB/normB),Math.abs(bA/normA-bB/normB))>=4)return false;
  }
  return true;
}

/**
 * 对已落盘的图标类 SVG（<=128px）做严格等比视觉去重（仅合并同宽高比、渲染像素严格一致的等比缩放副本）。
 * 规则：保留最大边尺寸更大的一份（尺寸相同时优先非兜底名），并返回全部 SVG 的渲染缓存供 packAssetSheets 复用。
 *
 * @param {string[]} files 本地文件路径列表（按确定性顺序）
 * @returns {Promise<{duplicates:Map<string,string>,renderedCache:Map<string,object>}>}
 */
export async function findProportionalSvgDuplicates(files) {
  const svgs=[...new Set(files)].filter(f=>extname(f).toLowerCase()==='.svg');
  const duplicates=new Map();
  const renderedCache=new Map();
  if(svgs.length<2)return {duplicates,renderedCache};

  await ensureWasm();
  const ICON_MAX=64;
  const items=[];
  for(const fp of svgs) {
    try {
      const it=await renderFileItem(fp,ICON_MAX);
      if(it){renderedCache.set(fp,it);items.push(it);}
    }catch{}
  }

  const isFallback=name=>/^(?:icon(?:-image)?|image)-[0-9a-f]{4}\.[a-z0-9]+$/i.test(name);

  // 1) 确定性 1px 透明边缘取整去重：内部 SVG 源码逐字节完全一致、viewBox 起点同为 (0,0)、
  //    宽/高各差 <=1px 且宽高比差 <=0.02（如 Figma 亚像素取整导致的 43×87 vs 43×86），保留更紧凑的一份。
  const byBody=new Map();
  for(const it of items) {
    if(!it.innerBody||!it.origDim?.w||!it.origDim?.h)continue;
    const list=byBody.get(it.innerBody)??[];
    list.push(it);
    byBody.set(it.innerBody,list);
  }
  for(const list of byBody.values()) {
    if(list.length<2)continue;
    const clusters=[];
    for(const it of list) {
      const hit=clusters.find(c=>{
        const a=c[0];
        return Math.abs(a.origDim.w-it.origDim.w)<=1&&Math.abs(a.origDim.h-it.origDim.h)<=1&&
          Math.abs(a.origDim.w/a.origDim.h-it.origDim.w/it.origDim.h)<=0.02;
      });
      if(hit)hit.push(it);else clusters.push([it]);
    }
    for(const cluster of clusters) {
      if(cluster.length<2)continue;
      let keeper=cluster[0],bestSum=keeper.origDim.w+keeper.origDim.h;
      for(let i=1;i<cluster.length;i++) {
        const cur=cluster[i],curSum=cur.origDim.w+cur.origDim.h;
        if(curSum<bestSum||(curSum===bestSum&&isFallback(keeper.name)&&!isFallback(cur.name))) {
          keeper=cur;bestSum=curSum;
        }
      }
      for(const it of cluster)if(it.fp!==keeper.fp)duplicates.set(it.fp,keeper.fp);
    }
  }

  // 2) 按宽高比分桶，避免全量 O(N^2) 比对；超大 SVG 仅进渲染缓存、不参与降采样视觉去重
  const buckets=new Map();
  for(const it of items) {
    if(duplicates.has(it.fp)||!it.origDim?.w||!it.origDim?.h)continue;
    if(Math.max(it.origDim.w,it.origDim.h)>MAX_PROP_SVG_SIDE)continue;
    const key=`${it.w}x${it.h}`;
    const list=buckets.get(key)??[];
    list.push(it);
    buckets.set(key,list);
  }

  for(const list of buckets.values()) {
    if(list.length<2)continue;
    const clusters=[];
    for(const it of list) {
      const hit=clusters.find(c=>sameProportionalSvg(c[0],it));
      if(hit)hit.push(it);else clusters.push([it]);
    }
    for(const cluster of clusters) {
      if(cluster.length<2)continue;
      // 保留最大边尺寸更大的一份；同尺寸时优先保留非兜底占位名，其余按原始顺序留第一个
      let keeper=cluster[0];
      let bestMax=Math.max(keeper.origDim.w,keeper.origDim.h);
      for(let i=1;i<cluster.length;i++) {
        const cur=cluster[i],curMax=Math.max(cur.origDim.w,cur.origDim.h);
        if(curMax>bestMax||(curMax===bestMax&&isFallback(keeper.name)&&!isFallback(cur.name))) {
          keeper=cur;bestMax=curMax;
        }
      }
      for(const it of cluster) {
        if(it.fp!==keeper.fp)duplicates.set(it.fp,keeper.fp);
      }
    }
  }
  for(const [dup,keep] of duplicates) {
    let root=keep;
    while(duplicates.has(root))root=duplicates.get(root);
    if(root!==keep)duplicates.set(dup,root);
  }
  return {duplicates,renderedCache};
}

/**
 * 将本地导出的 SVG/位图素材拼版为 <=1568px 的资产总览图（中性蓝灰底，黑白与彩色图标均清晰可读），
 * 并写出 UTF-8 编号索引表（assets-sheet.txt）。
 *
 * @param {string[]} files 绝对或相对路径列表
 * @param {string} outDir 输出目录
 * @param {{prefix?:string,maxPerSheet?:number,renderedCache?:Map<string,object>}} [options]
 * @returns {Promise<{sheets:string[],indexFile:string|null,count:number}>}
 */
export async function packAssetSheets(files,outDir,{prefix='assets-sheet',maxPerSheet=120,renderedCache}={}) {
  const unique=[...new Set(files)].sort((a,b)=>basename(a).localeCompare(basename(b)));
  const supported=unique.filter(f=>{
    const ext=extname(f).toLowerCase();
    return ext==='.svg'||Object.hasOwn(RASTER_MIME,ext);
  });
  if(!supported.length)return {sheets:[],indexFile:null,count:0};

  const ICON_MAX=64;
  const items=[];
  let needWasm=false;
  for(const fp of supported)if(!renderedCache?.has(fp)){needWasm=true;break;}
  if(needWasm)await ensureWasm();

  for(const fp of supported) {
    try {
      const cached=renderedCache?.get(fp);
      const base=cached??await renderFileItem(fp,ICON_MAX);
      if(!base)continue;
      const idx=items.length+1;
      const hashM=base.name.match(/-([0-9a-f]{4,8})\.[^.]+$/i);
      const shortTag=`#${idx}`+(hashM?` ${hashM[1].toLowerCase()}`:'');
      items.push({...base,idx,shortTag});
    }catch{}
  }

  if(!items.length)return {sheets:[],indexFile:null,count:0};
  await mkdir(outDir,{recursive:true});

  const COLS=Math.min(10,items.length);
  const CELL_W=144,CELL_H=104,PAD=8;
  const BG=[188,200,214],BORDER=[164,178,194],INK=[24,34,46];
  const perSheet=Math.max(1,Math.min(maxPerSheet,120));
  const totalSheets=Math.ceil(items.length/perSheet);
  const sheets=[];
  const legendLines=[];

  for(let s=0;s<totalSheets;s++) {
    const slice=items.slice(s*perSheet,(s+1)*perSheet);
    const cols=Math.min(COLS,slice.length);
    const rows=Math.ceil(slice.length/cols);
    const W=cols*CELL_W+PAD*2,H=rows*CELL_H+PAD*2;
    const rgb=Buffer.alloc(W*H*3);
    fillRect(rgb,W,H,0,0,W,H,BG[0],BG[1],BG[2]);

    const sheetName=totalSheets===1?`${prefix}.png`:`${prefix}-${s+1}.png`;
    if(totalSheets>1)legendLines.push(`=== ${sheetName} ===`);

    for(let i=0;i<slice.length;i++) {
      const it=slice[i];
      const col=i%cols,row=Math.floor(i/cols);
      const cx=PAD+col*CELL_W,cy=PAD+row*CELL_H;
      // 1px subtle cell border
      fillRect(rgb,W,H,cx+3,cy+3,CELL_W-6,1,BORDER[0],BORDER[1],BORDER[2]);
      fillRect(rgb,W,H,cx+3,cy+CELL_H-4,CELL_W-6,1,BORDER[0],BORDER[1],BORDER[2]);
      fillRect(rgb,W,H,cx+3,cy+3,1,CELL_H-6,BORDER[0],BORDER[1],BORDER[2]);
      fillRect(rgb,W,H,cx+CELL_W-4,cy+3,1,CELL_H-6,BORDER[0],BORDER[1],BORDER[2]);

      const ox=cx+Math.floor((CELL_W-it.w)/2);
      const oy=cy+Math.floor((74-it.h)/2)+4;
      compositeRgba(rgb,W,H,ox,oy,it.rgba,it.w,it.h);

      const tw=measureText(it.shortTag);
      drawText(rgb,W,H,cx+Math.max(6,Math.floor((CELL_W-tw)/2)),cy+80,it.shortTag,cx+CELL_W-4,INK[0],INK[1],INK[2]);

      const dimStr=it.origDim?`${it.origDim.w}×${it.origDim.h}`:'';
      legendLines.push(`${it.shortTag.padEnd(10)} ${it.name}${dimStr?'  ('+dimStr+')':''}`);
    }

    const outPath=join(outDir,sheetName);
    await atomicWrite(outPath,encodePng(W,H,rgb,3),{overwrite:true});
    sheets.push(outPath);
  }

  const indexFile=join(outDir,`${prefix}.txt`);
  await atomicWrite(indexFile,legendLines.join('\n')+'\n',{overwrite:true});
  return {sheets,indexFile,count:items.length};
}
