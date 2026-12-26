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

/**
 * 将本地导出的 SVG/位图素材拼版为 <=1568px 的资产总览图（中性蓝灰底，黑白与彩色图标均清晰可读），
 * 并写出 UTF-8 编号索引表（assets-sheet.txt）。
 *
 * @param {string[]} files 绝对或相对路径列表
 * @param {string} outDir 输出目录
 * @param {{prefix?:string,maxPerSheet?:number}} [options]
 * @returns {Promise<{sheets:string[],indexFile:string|null,count:number}>}
 */
export async function packAssetSheets(files,outDir,{prefix='assets-sheet',maxPerSheet=120}={}) {
  const unique=[...new Set(files)].sort((a,b)=>basename(a).localeCompare(basename(b)));
  const supported=unique.filter(f=>{
    const ext=extname(f).toLowerCase();
    return ext==='.svg'||Object.hasOwn(RASTER_MIME,ext);
  });
  if(!supported.length)return {sheets:[],indexFile:null,count:0};

  await ensureWasm();
  const ICON_MAX=64;
  const items=[];

  for(const fp of supported) {
    const name=basename(fp);
    const ext=extname(fp).toLowerCase();
    try {
      let svgStr,origDim=null;
      if(ext==='.svg') {
        svgStr=await readFile(fp,'utf8');
        origDim=svgDimensions(svgStr);
      }else {
        const buf=await readFile(fp);
        origDim=ext==='.png'?pngDimensions(buf):(ext==='.jpg'||ext==='.jpeg')?jpegDimensions(buf):null;
        svgStr=`<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_MAX}" height="${ICON_MAX}" viewBox="0 0 ${ICON_MAX} ${ICON_MAX}"><image href="data:${RASTER_MIME[ext]};base64,${buf.toString('base64')}" width="${ICON_MAX}" height="${ICON_MAX}" preserveAspectRatio="xMidYMid meet"/></svg>`;
      }
      const {w,h,rgba}=renderSvgFit(svgStr,ICON_MAX);
      const idx=items.length+1;
      const hashM=name.match(/-([0-9a-f]{4,8})\.[^.]+$/i);
      const shortTag=`#${idx}`+(hashM?` ${hashM[1].toLowerCase()}`:'');
      items.push({idx,name,shortTag,origDim,w,h,rgba});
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
