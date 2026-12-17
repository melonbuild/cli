// Safe SVG coordinate rounding for downloaded Figma SVG assets using svgpath.
// Preserves exact path topology (including packed arc flags and sign/dot separators)
// and skips tiny/normalized coordinate systems (e.g. viewBox 0 0 1 1 or objectBoundingBox).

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

export function optimizeSvg(text) {
  if(typeof text!=='string'||!text.includes('<svg'))return text;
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
