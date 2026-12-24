// 最小的 PNG 解码 / 编码（8 位 RGB / RGBA，不交错），只用 Node 自带的 zlib：从整张画布图里裁出单帧
import {inflateSync,deflateSync} from 'node:zlib';

const crcTable=new Uint32Array(256).map((_,n)=>{let c=n;for(let k=0;k<8;k++)c=c&1?0xedb88320^(c>>>1):c>>>1;return c>>>0;});
const crc=buf=>{let c=0xffffffff;for(const b of buf)c=crcTable[(c^b)&255]^(c>>>8);return (c^0xffffffff)>>>0;};

/** 返回 {width,height,channels,data}；不支持的格式返回 null（调用方退回按帧渲染） */
export function decodePng(buf) {
  if(buf.length<8||buf.readUInt32BE(0)!==0x89504e47)return null;
  let pos=8,width=0,height=0,type=0,depth=0,interlace=0;const idat=[];
  while(pos<buf.length) {
    const len=buf.readUInt32BE(pos),name=buf.toString('ascii',pos+4,pos+8),body=buf.subarray(pos+8,pos+8+len);
    if(name==='IHDR'){width=body.readUInt32BE(0);height=body.readUInt32BE(4);depth=body[8];type=body[9];interlace=body[12];}
    else if(name==='IDAT')idat.push(body);
    else if(name==='IEND')break;
    pos+=12+len;
  }
  const channels=type===6?4:type===2?3:0;
  if(!channels||depth!==8||interlace)return null;
  const raw=inflateSync(Buffer.concat(idat)),stride=width*channels,data=Buffer.alloc(stride*height);
  for(let y=0;y<height;y++) {
    const filter=raw[y*(stride+1)],line=raw.subarray(y*(stride+1)+1,(y+1)*(stride+1)),out=data.subarray(y*stride,(y+1)*stride),up=y?data.subarray((y-1)*stride,y*stride):null;
    for(let x=0;x<stride;x++) {
      const a=x>=channels?out[x-channels]:0,b=up?up[x]:0,c=up&&x>=channels?up[x-channels]:0;let v=line[x];
      if(filter===1)v+=a;else if(filter===2)v+=b;else if(filter===3)v+=(a+b)>>1;
      else if(filter===4){const p=a+b-c,pa=Math.abs(p-a),pb=Math.abs(p-b),pc=Math.abs(p-c);v+=pa<=pb&&pa<=pc?a:pb<=pc?b:c;}
      out[x]=v&255;
    }
  }
  return {width,height,channels,data};
}

function chunk(name,body){const head=Buffer.alloc(8);head.writeUInt32BE(body.length,0);head.write(name,4,'ascii');const tail=Buffer.alloc(4);tail.writeUInt32BE(crc(Buffer.concat([head.subarray(4),body])),0);return Buffer.concat([head,body,tail]);}

/** 将 8 位 RGB / RGBA 像素缓冲编码为 PNG。 */
export function encodePng(width,height,data,channels=4) {
  const stride=width*channels,raw=Buffer.alloc((stride+1)*height);
  for(let r=0;r<height;r++){raw[r*(stride+1)]=0;data.copy(raw,r*(stride+1)+1,r*stride,(r+1)*stride);}
  const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(width,0);ihdr.writeUInt32BE(height,4);ihdr[8]=8;ihdr[9]=channels===4?6:2;
  return Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]),chunk('IHDR',ihdr),chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);
}

/** 裁出 [x,y,w,h]（会截到图片范围内），编码成 PNG；范围为空返回 null */
export function cropPng(img,x,y,w,h) {
  const x0=Math.max(0,Math.round(x)),y0=Math.max(0,Math.round(y)),x1=Math.min(img.width,Math.round(x+w)),y1=Math.min(img.height,Math.round(y+h));
  if(x1<=x0||y1<=y0)return null;
  const cw=x1-x0,ch=y1-y0,c=img.channels,stride=img.width*c,out=Buffer.alloc(cw*ch*c);
  for(let r=0;r<ch;r++)img.data.copy(out,r*cw*c,(y0+r)*stride+x0*c,(y0+r)*stride+x1*c);
  return encodePng(cw,ch,out,c);
}
