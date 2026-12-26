// Safe SVG coordinate rounding for downloaded Figma SVG assets using svgpath.
// Preserves exact path topology (including packed arc flags and sign/dot separators)
// and skips tiny/normalized coordinate systems (e.g. viewBox 0 0 1 1 or objectBoundingBox).

import {createHash} from 'node:crypto';
import svgpath from 'svgpath';

const NUM_FULL=/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
const GEOM_ATTRS={
  svg:new Set(['viewBox']),
  path:new Set(['d']),
  polygon:new Set(['points']),
  polyline:new Set(['points']),
  rect:new Set(['x','y','width','height','rx','ry']),
  circle:new Set(['cx','cy','r']),
  ellipse:new Set(['cx','cy','rx','ry']),
  line:new Set(['x1','y1','x2','y2'])
};
const TAG_RE=/<(svg|path|polygon|polyline|rect|circle|ellipse|line)(\s[^<>]*?)(\/?)>/g;
const ATTR_RE=/([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

export function roundNum(s) {
  const n=Number(s);
  if(!Number.isFinite(n)||Math.abs(n)>=1e12)return s;
  const r=Math.round(n*100)/100;
  return r===0?'0':String(r);
}

export function cleanPathD(d) {
  if(typeof d!=='string'||!d.trim())return d;
  const parsed=svgpath(d);
  if(parsed.err)return d;
  const out=parsed.round(2).toString();
  return out||d;
}

function roundList(value) {
  const parts=value.trim().split(/[\s,]+/);
  if(!parts.length||!parts.every(p=>NUM_FULL.test(p)&&Number.isFinite(Number(p))))return value;
  return parts.map(roundNum).join(' ');
}

function rootViewBoxScale(svg) {
  const open=/<svg\b([^<>]*)>/i.exec(svg);
  if(!open)return 0;
  const vb=/\bviewBox\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(open[1]);
  if(!vb)return 0;
  const parts=(vb[1]??vb[2]).trim().split(/[\s,]+/).map(Number);
  if(parts.length!==4||parts.some(n=>!Number.isFinite(n)))return 0;
  return Math.max(Math.abs(parts[2]),Math.abs(parts[3]));
}

const FIGMA_DEF_ID_RE=/^(?:clip|paint|filter|mask|pattern|image|bgblur_?)\d+_[a-zA-Z0-9_]+$/;
const FIGMA_EFFECT_RE=/^effect\d+_[a-zA-Z0-9_]+$/;
const ID_ATTR_RE=/\bid=(?:"([^"]+)"|'([^']+)')/g;
const EFFECT_ATTR_RE=/\b(result|in|in2)=(?:"([^"]+)"|'([^']+)')/g;

/**
 * Deterministically normalize Figma-generated internal `<defs>` IDs (e.g.
 * `clip0_979_161251`, `bgblur_0_2143_17512_clip_path`) and filter primitive
 * `result`/`in`/`in2` names (`effect1_dropShadow_2143_17512`) so visually
 * identical same-dimension SVGs hash to the same SHA-256 and deduplicate.
 */
export function normalizeSvgIds(text) {
  if(typeof text!=='string')return text;
  // Normalize node-ID-suffixed SVG filter primitive graph names first (scoped per <filter>)
  if(text.includes('effect')) {
    const effectMap=new Map();
    text=text.replace(EFFECT_ATTR_RE,(whole,attr,dq,sq)=>{
      const val=dq??sq;
      if(!FIGMA_EFFECT_RE.test(val))return whole;
      let next=effectMap.get(val);
      if(!next){next=`effect_${effectMap.size}`;effectMap.set(val,next);}
      const quote=dq!==undefined?'"':"'";
      return `${attr}=${quote}${next}${quote}`;
    });
  }
  if(!text.includes('id='))return text;
  const oldIds=[];
  const seen=new Set();
  const used=new Set();
  let match;
  ID_ATTR_RE.lastIndex=0;
  while((match=ID_ATTR_RE.exec(text))!==null) {
    const id=match[1]??match[2];
    used.add(id);
    if(FIGMA_DEF_ID_RE.test(id)&&!seen.has(id)){seen.add(id);oldIds.push(id);}
  }
  if(!oldIds.length)return text;
  const escaped=[...oldIds].sort((a,b)=>b.length-a.length).map(s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('|');
  const refRe=new RegExp(`(\\bid=(?:"|')|url\\(\\s*(?:"|')?#|\\b(?:xlink:)?href=(?:"|')#)(${escaped})(?=["')\\s])`,'g');
  // Compute deterministic content hash independent of Figma node-ID suffixes so
  // identical SVGs produce the exact same prefix while distinct SVGs never collide
  // when inlined into the same HTML document.
  const canonicalMap=new Map(oldIds.map((id,i)=>[id,`__mb_${i}__`]));
  const canonical=text.replace(refRe,(_,prefix,id)=>prefix+canonicalMap.get(id));
  const tag=createHash('sha256').update(canonical).digest('hex').slice(0,6);
  const finalMap=new Map();
  let seq=0;
  for(const oldId of oldIds) {
    let next;
    do{next=`mb_${tag}_${seq++}`;}while(used.has(next));
    finalMap.set(oldId,next);
    used.add(next);
  }
  return text.replace(refRe,(_,prefix,id)=>prefix+finalMap.get(id));
}

export function optimizeSvg(text) {
  if(typeof text!=='string'||!text.includes('<svg'))return text;
  text=normalizeSvgIds(text);
  if(/objectBoundingBox/i.test(text)||/<svg\b[\s\S]*<svg\b/i.test(text))return text;
  if(rootViewBoxScale(text)<4)return text;
  return text.replace(TAG_RE,(whole,tag,attrs,slash)=>{
    const allowed=GEOM_ATTRS[tag];
    let changed=false;
    const nextAttrs=attrs.replace(ATTR_RE,(m,name,dq,sq)=>{
      if(!allowed.has(name))return m;
      const quote=dq!==undefined?'"':"'";
      const val=dq??sq;
      let next=val;
      if(name==='d')next=cleanPathD(val);
      else if(name==='viewBox'||name==='points')next=roundList(val);
      else if(NUM_FULL.test(val.trim()))next=roundNum(val.trim());
      if(next===val)return m;
      changed=true;
      return `${name}=${quote}${next}${quote}`;
    });
    return changed?`<${tag}${nextAttrs}${slash}>`:whole;
  });
}
