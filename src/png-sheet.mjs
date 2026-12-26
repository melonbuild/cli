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
  '0':[9,8,'00000000002aeea0000cfcdf8003fc02fe006f900cf207f800cf307f800cf306f900cf102fc01fd000bfbdf70001bee9000000000000000000000000000000000000000000000000'],
  '1':[9,8,'000000000006ef40000bfef40001d4cf4000010cf4000000cf4000000cf4000000cf4000000cf4000188dfa8403ffffff70000000000000000000000000000000000000000000000'],
  '2':[9,8,'00000000003beea2001efdefc005fb01ff1000001fe000002cf800003dfb00003ef900001df7000008ffcccc309ffffff40000000000000000000000000000000000000000000000'],
  '3':[9,8,'00000000004beda2003ffdefc006c701ef0000004fc00004ffb200003cef90000000df308e900df405ffddfd0005beeb30000000000000000000000000000000000000000000000'],
  '4':[9,8,'0000000000002ef700000aff700005fbf70001db7f70009e27f7003f707f700bf88bfb60cffffffb000007f70000007f700000000000000000000000000000000000000000000000'],
  '5':[9,8,'0000000000fffffd001fe8887002fb0000003fccec2004ffdefd1025401df5000000af606e900df403ffbafc0004beea100000000000000000000000000000000000000000000000'],
  '6':[9,8,'00000000001aeeb2000afeefb002fd1186006f95850007fdfffa008fe45ef206f900bf402fc00cf300bf9cfd1001aeea100000000000000000000000000000000000000000000000'],
  '7':[9,8,'0000000007ffffff305ccccef3000003fb000000cf2000006f9000000df2000006fa000000bf6000000df2000000ff00000000000000000000000000000000000000000000000000'],
  '8':[9,8,'00000000004beea2002ffabfd005fb00ef102ed26fc0005effd3002ee79fc008f800cf508f800cf503fe99fe1005ceeb300000000000000000000000000000000000000000000000'],
  '9':[9,8,'00000000003bee90001efbdf8007f902ee008f800df305fd36ff400dfffdf4002884cf2026501fd002ffadf70005efd8000000000000000000000000000000000000000000000000'],
  ':':[6,5,'0000000000000000000bf6000bf6000000000000000000000000000bf6000bf600000000000000000000000000000000'],
  ';':[6,5,'0000000000000000000af6000af6000000000000000000000000000af6000af60000d50002f200057000000000000000'],
  '-':[6,5,'0000000000000000000000000000000000006ccc208fff20000000000000000000000000000000000000000000000000'],
  'x':[9,8,'0000000000000000000000000008fa00df400cf37f80002ecec000007ff300000bff700006fadf2001ee25fc00af700bf60000000000000000000000000000000000000000000000'],
  'I':[5,4,'000001fe001fe001fe001fe001fe001fe001fe001fe001fe001fe000000000000000000000000000'],
  '×':[10,9,'0000000000000000000007200080003fc10af60007fb8fa000008ffb0000007ffb000006fcafa0003fd20bf6000820008000000000000000000000000000000000000000000000000000000000000000'],
  '#':[9,10,'000000000000000000000230220000880a60000c40e203bbfbbfbb148c49a4400880a60077d97d97245f47d44105b0790000880a6000000000000000000000000000000000000000'],
  'a':[7,8,'000000000000000000000000000000243000acbdc102000a800477bb0ac88bb2f1008b2f302eb08fcdab0013000000000000000000000000'],
  'b':[7,8,'00000000000000b400000b400000b414100b8cbe60bd103f2b8000c7b6000b8b8000c7bd106e1b7ece600004000000000000000000000000'],
  'c':[7,8,'0000000000000000000000000000000342003cdbd40c900012f100004f000002f100000ba101101bfbf30000400000000000000000000000'],
  'd':[7,8,'0000000000000000000f000000f000420f03ebc8f0d700af3f1004f4f0002f3f1004f0c900af03dde6f0003100000000000000000000000'],
  'e':[8,9,'000000000000000000000000000000000003400003ccbe400b8004e02f5444f44fbbbbb32f1000000ba1004001afbed000004100000000000000000000000000'],
  'f':[5,6,'0000000000019cb07c20088008ddb608800088000880008800088000880000000000000000000000'],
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
