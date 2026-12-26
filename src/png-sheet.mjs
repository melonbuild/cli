// 将多张小尺寸设计稿预览图（宽高均 <800px）按 1:1 原像素自动拼成 <=1568px 的网格拼版图，
// 零原生依赖（纯 Node zlib + 5x7 位图字），减少模型看图次数且不降采样。
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {basename,join} from 'node:path';
import {decodePng,encodePng} from './png-crop.mjs';
import {atomicWrite} from './storage.mjs';

// 14px 抗锯齿无衬线字模（4-bit 灰度，覆盖帧 ID 与尺寸标签所需的全部字符；零外部依赖）
const GLYPH_H = 16;
const FONT = {
  "0":[8,9,"000000000000000000000000007bca1008fdcfe12ff10cf64fe008f97fb008fb4fd008fa3ff00af80bfa8ff201bffe4000002000000000000000000000000000"],
  "1":[7,8,"00000000000000000000058bb600bfdf800208f800008f800008f800008f800008f80047bfb748fffff80000000000000000000000000000"],
  "2":[7,8,"0000000000000000000008bec920fcbefd04002ff40002ff2001cf8002cf8003ef6000efebbb3ffffff40000000000000000000000000000"],
  "3":[8,9,"00000000000000000000000008bfca300abbdfe000002ff300348fc000bffe5000348ff200000ff44a77aff33efffd5000140000000000000000000000000000"],
  "4":[8,9,"0000000000000000000000000003bb60000cff80008faf8003f88f800cc08f807f749f938ffffffb4888bfb600008f8000000000000000000000000000000000"],
  "5":[7,8,"0000000000000000000008bbbbb0bfffff0bf00000bfcca20bbbdfe11001df70000cf7d87aff2cfffd500041000000000000000000000000"],
  "6":[8,9,"000000000000000000000000003acca204efa8d40cf500001ff7ba404ffebff33ff508f80ff408f909f94df5019ffe8000002000000000000000000000000000"],
  "7":[8,9,"0000000000000000000000003bbbbbb64ffffff600004fe00000bf800002fe100009f900002ff200008f900001ef400000000000000000000000000000000000"],
  "8":[8,9,"000000000000000000000000039cdb500dfb8ff30ff10bf60af86ee203dfff601ef52cf64fe008f81ff75df706dfff8000012000000000000000000000000000"],
  "9":[8,9,"000000000000000000000000019cb8100cfaafb04fc00ef44fc00df82ef88ff805dfedf800000df30865afb00afff81000130000000000000000000000000000"],
  ":":[3,4,"000000000000000674bf88b6000342bf8bf8000000000000"],
  ";":[4,5,"0000000000000000000006740bf808b6000003420bf80bf70ec02b3000000000"],
  "-":[5,6,"00000000000000000000000000000000000144414fff428882000000000000000000000000000000"],
  "x":[8,9,"0000000000000000000000000000000000000000476007711df48f9003fefd10008ff40001effa000af7bf707fb01ef300000000000000000000000000000000"],
  "I":[3,4,"000000000bb3ff4ff4ff4ff4ff4ff4ff4ff4000000000000"],
  "×":[8,9,"00000000000000000000000000000000020000104f6003e509f63ec1009fec10003ff70003ea9f603e9009f51800008100000000000000000000000000000000"],
  "#":[10,11,"00000000000000000000000000000000007227000004f16d000249d4ab4108fffffff4000f53f200279f8af7403bdebedb6000b80d700000f52f30000000000000000000000000000000000000000000"],
  "a":[8,9,"000000000000000000000000000000000000000007aba7100fbbdfa001045ff01bfffff46fc10ff47fd49ff41bff8ff400210000000000000000000000000000"],
  "b":[7,8,"000000000000000000000ff00000ff00000ff29a50ffedff6ff707fdff204ffff404ffffc7cf9ff6ffc10000200000000000000000000000"],
  "c":[7,8,"000000000000000000000000000000000000069b820affbe44fe30018fb00005fc00001efa58303cfff30000400000000000000000000000"],
  "d":[8,9,"000000000000000000000000000008f8000008f8018b68f80cfedef84fe10cf88fb008f85fc009f81ef87ef806efdaf800030000000000000000000000000000"],
  "e":[8,9,"00000000000000000000000000000000000000000069a7000bfdcfc04fd00bf68ffffff86fc444421ef7469403cfffd300004000000000000000000000000000"],
  "f":[6,7,"00000000000000000003dff40afa416df972bffff40bf4000bf4000bf4000bf4000bf400000000000000000000000000"],
};

export function fillRect(buf,bw,bh,x,y,w,h,r,g,b) {
  const x0=Math.max(0,x),y0=Math.max(0,y),x1=Math.min(bw,x+w),y1=Math.min(bh,y+h);
  for(let py=y0;py<y1;py++) {
    let off=(py*bw+x0)*3;
    for(let px=x0;px<x1;px++){buf[off++]=r;buf[off++]=g;buf[off++]=b;}
  }
}

export function measureText(text) {
  let w=0;
  for(const ch of text)w+=ch===' '?5:(FONT[ch]?.[1]??6);
  return w;
}

export function drawText(buf,bw,bh,x,y,text,maxX,r,g,b) {
  let cx=x;
  for(const ch of text) {
    if(ch===' '){cx+=5;continue;}
    const glyph=FONT[ch];
    if(!glyph){cx+=6;continue;}
    const [gw,adv,hex]=glyph;
    if(cx+gw>maxX)break;
    for(let row=0;row<GLYPH_H;row++) {
      const py=y+row;
      if(py<0||py>=bh)continue;
      for(let col=0;col<gw;col++) {
        const px=cx+col;
        if(px<0||px>=bw)continue;
        const a=parseInt(hex[row*gw+col],16);
        if(!a)continue;
        const off=(py*bw+px)*3;
        if(a===15){buf[off]=r;buf[off+1]=g;buf[off+2]=b;}
        else{const inv=15-a;buf[off]=(r*a+buf[off]*inv+7)/15|0;buf[off+1]=(g*a+buf[off+1]*inv+7)/15|0;buf[off+2]=(b*a+buf[off+2]*inv+7)/15|0;}
      }
    }
    cx+=adv;
  }
}

function blitImage(dst,dw,dh,dx,dy,img) {
  const {width:sw,height:sh,channels:sc,data:src}=img;
  for(let y=0;y<sh;y++) {
    const ty=dy+y;
    if(ty<0||ty>=dh)continue;
    for(let x=0;x<sw;x++) {
      const tx=dx+x;
      if(tx<0||tx>=dw)continue;
      const si=(y*sw+x)*sc,di=(ty*dw+tx)*3;
      if(sc===4) {
        const a=src[si+3];
        if(a===255){dst[di]=src[si];dst[di+1]=src[si+1];dst[di+2]=src[si+2];}
        else if(a>0){const inv=255-a;dst[di]=(src[si]*a+255*inv+127)/255|0;dst[di+1]=(src[si+1]*a+255*inv+127)/255|0;dst[di+2]=(src[si+2]*a+255*inv+127)/255|0;}
      } else {
        dst[di]=src[si];dst[di+1]=src[si+1];dst[di+2]=src[si+2];
      }
    }
  }
}

const idFromFile=file=>basename(file).replace(/\.png$/i,'').replaceAll('-',':').replaceAll('_',';');
// 能与至少另一张图在 1568×1568 内 1:1 拼版的尺寸：支持竖屏/小图左右拼（<=750×1500）与中弹窗上下拼（<=1500×730）
const isPackableSize=(w,h)=>w>0&&h>0&&((w<=750&&h<=1500)||(w<=1500&&h<=730));

/**
 * 将 >=3 张可拼版中小预览图按 1:1 原像素自动打包为 <=1568px 的拼版图 sheet-<hash>.png。
 * 按高度降序行排以减少留白；文件名带内容哈希，多次调用 preview 不会互相覆盖；原单图文件保留不动。
 */
export async function packPreviewSheets(files,outDir) {
  const smalls=[];
  for(const file of files) {
    if(!/\.png$/i.test(file)||basename(file)==='overview.png')continue;
    let img=null;
    try{img=decodePng(await readFile(file));}catch{}
    if(img&&isPackableSize(img.width,img.height)) {
      smalls.push({file,id:idFromFile(file),img});
    }
  }
  if(smalls.length<3)return {sheets:[],packedFiles:new Set()};
  // 按高度降序排列，使同行单元格高度相近，减少行内留白
  smalls.sort((a,b)=>b.img.height-a.img.height||b.img.width-a.img.width);

  const MAX_SIDE=1568,PAD=16,GAP=16,HDR=28,BORDER=2;
  const maxInner=MAX_SIDE-PAD*2;
  const sheetsLayout=[];
  let rows=[],curRow=[],rowW=0,rowH=0,sheetH=0;

  const flushRow=()=>{
    if(!curRow.length)return;
    rows.push({items:curRow,w:rowW,h:rowH});
    sheetH+=(rows.length>1?GAP:0)+rowH;
    curRow=[];rowW=0;rowH=0;
  };
  const flushSheet=()=>{
    flushRow();
    if(!rows.length)return;
    sheetsLayout.push({rows,w:Math.max(...rows.map(r=>r.w))+PAD*2,h:sheetH+PAD*2});
    rows=[];sheetH=0;
  };

  for(const s of smalls) {
    const cellW=Math.max(s.img.width,140)+BORDER*2,cellH=HDR+s.img.height+BORDER*2;
    const nextRowW=curRow.length?rowW+GAP+cellW:cellW;
    if(curRow.length&&nextRowW<=maxInner) {
      const nextSheetH=sheetH+(rows.length?GAP:0)+Math.max(rowH,cellH);
      if(nextSheetH<=maxInner) {
        curRow.push({...s,cellW,cellH});rowW=nextRowW;rowH=Math.max(rowH,cellH);
        continue;
      }
    }
    flushRow();
    if(rows.length&&sheetH+GAP+cellH>maxInner)flushSheet();
    curRow.push({...s,cellW,cellH});rowW=cellW;rowH=cellH;
  }
  flushSheet();

  const sheets=[],packedFiles=new Set();
  let idx=0;
  for(const layout of sheetsLayout) {
    const flat=layout.rows.flatMap(r=>r.items);
    if(flat.length<2)continue;
    idx++;
    const W=layout.w,H=layout.h;
    const rgb=Buffer.alloc(W*H*3);
    // 浅灰画布背景 #e2e8f0
    fillRect(rgb,W,H,0,0,W,H,0xe2,0xe8,0xf0);
    let cy=PAD;
    for(const row of layout.rows) {
      let cx=PAD;
      for(const item of row.items) {
        const {cellW,cellH,img,id}=item;
        // 2px 边框 #94a3b8
        fillRect(rgb,W,H,cx,cy,cellW,cellH,0x94,0xa3,0xb8);
        // 顶部深色标题条 #1e293b
        const innerW=cellW-BORDER*2;
        fillRect(rgb,W,H,cx+BORDER,cy+BORDER,innerW,HDR,0x1e,0x29,0x3b);
        // 白色标题文字（优先显示 "ID  W×H"，放不下时只显示 ID）
        const fullLabel=`${id}  ${img.width}×${img.height}`;
        const label=(measureText(fullLabel)+18<=innerW)?fullLabel:id;
        drawText(rgb,W,H,cx+BORDER+10,cy+BORDER+8,label,cx+cellW-BORDER-6,0xff,0xff,0xff);
        // 白底 + 1:1 原图（居中于较窄单元格，常规即左对齐）
        fillRect(rgb,W,H,cx+BORDER,cy+BORDER+HDR,innerW,img.height,0xff,0xff,0xff);
        const imgX=cx+BORDER+Math.floor((innerW-img.width)/2);
        blitImage(rgb,W,H,imgX,cy+BORDER+HDR,img);
        cx+=cellW+GAP;
      }
      cy+=row.h+GAP;
    }
    const ids=flat.map(x=>x.id);
    const hash=createHash('sha1').update(ids.join(',')).digest('hex').slice(0,6);
    const outPath=join(outDir,`sheet-${idx}-${hash}.png`);
    await atomicWrite(outPath,encodePng(W,H,rgb,3),{overwrite:true});
    sheets.push({path:outPath,ids,width:W,height:H});
    for(const x of flat)packedFiles.add(x.file);
  }
  return {sheets,packedFiles};
}
