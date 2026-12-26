import {unlink} from 'node:fs/promises';
import {basename,join,relative} from 'node:path';
import {expandTree} from './expand.mjs';
import {atomicWrite} from './storage.mjs';

const LARGE_BASE_BYTES=60*1024;
const LARGE_FRAME_BYTES=12*1024;
const LARGE_FRAME_MIN_COUNT=4;

// Avoid copying signed download query strings into agent-facing files on partial retries.
const save=(path,lines)=>atomicWrite(path,lines.join('\n').replace(/(https?:\/\/[^?\s"'<>]+)\?(?=[^\s"'<>)]*(?:x-amz-|signature=|token=))[^\s"'<>)]*/gi,'$1')+'\n',{overwrite:true,privateFile:true});
const oneLine=value=>String(value??'').replace(/\s+/g,' ').trim();
const short=(value,n=48)=>oneLine(value).length>n?oneLine(value).slice(0,n)+'…':oneLine(value);
const auto=/^(?:Frame|Group|Rectangle|Vector|Ellipse|Line|Union|Mask group)?[\d\s]*$/i;
const visibleName=n=>n.name&&!auto.test(n.name)?oneLine(n.name):'';
const styleKeys=new Set(['fills','layout','strokes','maskFills','effects','fontStyle']);

// Similarity is advisory. Never drop a frame or infer a transition from overlap.
function groupFrames(frames){
  const groups=[];
  for(const frame of frames){
    let best,score=0.52;
    for(const group of groups){
      const base=group[0];
      if(base.size!==frame.size||!base.signals.size)continue;
      let common=0;
      for(const signal of frame.signals)if(base.signals.has(signal))common++;
      const overlap=common/(base.signals.size+frame.signals.size-common);
      if(overlap>score){score=overlap;best=group;}
    }
    if(best)best.push(frame);
    else groups.push([frame]);
  }
  return groups;
}

// Surface inherited axis sizing once per layout style. Preserve shared
// definitions for other fields and never mutate the underlying AST.
function layoutResolver(styles) {
  const cache = new Map(), active = new Set();
  function resolve(key) {
    const value = styles[key];
    if (typeof value?.extends !== 'string' || Object.hasOwn(value, 'sizing')) return value;
    if (cache.has(key)) return cache.get(key);
    if (active.has(key)) throw new Error('Cyclic layout style: ' + key);
    active.add(key);
    let result = value;
    // The last parent defining sizing wins, then local properties override.
    for (const ref of value.extends.split(',').reverse()) {
      const parent = resolve(ref.trim());
      if (parent && Object.hasOwn(parent, 'sizing')) {
        result = {...value, sizing: parent.sizing};
        break;
      }
    }
    active.delete(key);
    cache.set(key, result);
    return result;
  }
  return resolve;
}

// Designer style names, limited to values that occur in the given lines.
export function tokenNameLines(tokens,lines){
  const text=lines.join('\n'),out=[];
  for(const [value,name] of Object.entries(tokens?.colors??{}))if(text.includes(value))out.push(value+' = '+name);
  for(const [value,name] of Object.entries(tokens?.text??{})){
    const m=/^([\d.]+)px/.exec(value);
    if(m&&text.includes('"size":'+m[1]))out.push(value+' = '+name);
  }
  for(const [value,name] of Object.entries(tokens?.shadows??{}))if(text.includes(value))out.push(value+' = '+name);
  return out.length?['','Design token names (value = name given by the designer; text is size/line-height weight):',...out]:[];
}

function makeTemplateTextPreview(templates){
  const memo=new Map();
  return function previewOf(key){
    if(memo.has(key))return memo.get(key);
    const body=templates?.[key]?.body;
    if(!body){memo.set(key,'');return '';}
    const expanded=expandTree(body,templates,templates[key]?.params);
    const seen=new Set(),items=[];
    let len=0;
    (function walk(n){
      if(!n||typeof n!=='object'||items.length>=3||len>=60)return;
      if(n.tag==='TEXT'&&typeof n.text==='string'){
        const t=oneLine(n.text);
        if(t&&!seen.has(t)){
          seen.add(t);
          const s=short(t,20);
          items.push(s);
          len+=s.length+3;
        }
      }
      for(const c of n.children??[])walk(c);
    })(expanded);
    const out=items.length?`⟨${items.join(' | ')}⟩`:'';
    memo.set(key,out);
    return out;
  };
}

function collectSignals(root,styles,layouts){
  const used=new Set(),signals=new Set(),texts=new Set();
  function use(key){
    if(typeof key!=='string'||!Object.hasOwn(styles,key)||used.has(key))return;
    used.add(key);
    styles[key]?.extends?.split(',').forEach(k=>use(k.trim()));
  }
  function walk(node){
    const {tag,id,name,text,children,...props}=node;
    const label=visibleName(node);
    if(typeof node.layout==='string')layouts.add(node.layout);
    if(label&&tag!=='TEXT')signals.add('layer '+label);
    if(typeof text==='string'&&text.trim()){
      texts.add(oneLine(text));
      signals.add('text '+oneLine(text));
    }
    for(const [key,value] of Object.entries(props)){
      if(value!=null&&styleKeys.has(key))[value].flat().forEach(use);
    }
    for(const child of children??[])walk(child);
  }
  walk(root);
  return {signals,texts,used};
}

function shortenSrc(value,assetPrefix){
  if(!assetPrefix)return value;
  if(typeof value==='string')return value.startsWith(assetPrefix)?value.slice(assetPrefix.length):value;
  if(value&&typeof value==='object'&&!Array.isArray(value)){
    const out={};
    for(const [k,v] of Object.entries(value))out[k]=shortenSrc(v,assetPrefix);
    return out;
  }
  return value;
}

function hasSlotRef(node,templates,seen=new Set()){
  if(!node||typeof node!=='object')return false;
  if(typeof node.tag==='string'&&/^slot\d+$/.test(node.tag))return true;
  if(node.t&&!seen.has(node.t)){
    seen.add(node.t);
    if(hasSlotRef(templates[node.t]?.body,templates,seen))return true;
  }
  return (node.children??[]).some(c=>hasSlotRef(c,templates,seen));
}

function expandStep(node,templates){
  const tpl=templates[node.t];
  if(!tpl?.body)return node;
  const args=node.args??{};
  const params={...tpl.params,...tpl.variants?.[args.variant],...args};
  const fills=Object.fromEntries((node.children??[]).map(s=>[s.tag,s.children??[]]));
  const bindVal=v=>(v&&typeof v==='object'&&typeof v.$param==='string')?params[v.$param]:v;
  function sub(n){
    if(n.t){
      const nextArgs=n.args?Object.fromEntries(Object.entries(n.args).map(([k,v])=>[k,bindVal(v)])):undefined;
      const next={...n,...(nextArgs?{args:nextArgs}:{})};
      if(n.children)next.children=n.children.flatMap(sub);
      return [next];
    }
    if(/^slot\d+$/.test(n.tag)){
      if(fills[n.tag])return fills[n.tag];
      if(n.children?.length)return n.children.flatMap(sub);
      return [];
    }
    const {children,...rest}=n;
    const out=Object.fromEntries(Object.entries(rest).map(([k,v])=>[k,bindVal(v)]));
    if(children?.length)out.children=children.flatMap(sub);
    return [out];
  }
  const [body]=sub(tpl.body);
  if(node.id!==undefined)body.id=node.id;
  if(node.canvasXY)body.canvasXY=node.canvasXY;
  for(const [path,hints] of Object.entries(node.nodeHints??{})){
    let target=body;
    if(path!=='.')for(const step of path.split('/'))target=target?.children?.[Number(step)];
    if(target)for(const [k,v] of Object.entries(hints)){
      if(v===null)delete target[k];else target[k]=v;
    }
  }
  return body;
}

function templateSlotFreeDepth(key,templates,memo=new Map(),visiting=new Set()){
  if(memo.has(key))return memo.get(key);
  if(visiting.has(key)||!templates[key]?.body)return 0;
  visiting.add(key);
  let best=0;
  (function walk(n){
    if(!n||typeof n!=='object')return;
    if(n.t&&templates[n.t]?.body&&!hasSlotRef(templates[n.t].body,templates)){
      best=Math.max(best,1+templateSlotFreeDepth(n.t,templates,memo,visiting));
    }
    for(const c of n.children??[])walk(c);
  })(templates[key].body);
  visiting.delete(key);
  memo.set(key,best);
  return best;
}

// Compare rendered properties exactly. Only literal TEXT values in a subtree
// may vary. Preserve every value, including empty strings, in traversal order.
function foldSiblingBlocks(blocks){
  const out=[];
  for(let i=0;i<blocks.length;){
    const first=blocks[i];
    let end=i+1;
    while(end<blocks.length&&blocks[end].shape===first.shape)end++;
    // Mixed runs can contain long stretches of the same value. Compare
    // both encodings so a large repeated string is never copied N times.
    const exact=[];
    for(let j=i;j<end;){
      const current=blocks[j];
      let next=j+1;
      while(next<end&&blocks[next].content===current.content)next++;
      if(next===j+1)exact.push(...current.lines);
      else exact.push(current.lines[0]+' ×'+(next-j),...current.lines.slice(1));
      j=next;
    }
    let chosen=exact;
    if(end-i>=3&&first.lines.length>1&&first.texts.length&&exact.length>first.lines.length){
      const more=blocks.slice(i+1,end).map(b=>b.texts);
      const indent=first.lines[0].match(/^ */)[0];
      const packed=[...first.lines,indent+'+ repeated TEXT values '+JSON.stringify(more)];
      if(Buffer.byteLength(packed.join('\n'))<Buffer.byteLength(exact.join('\n')))chosen=packed;
    }
    out.push(...chosen);
    i=end;
  }
  return out;
}

function block(lines,shape,texts=[]){
  const content=lines.join('\n');
  return {lines,content,shape:shape??content,texts};
}

function renderWithSelected(root,templates,selected,{assetPrefix='',svgHints,semantics,styles,templatePreview}={}){
  const usedTemplates=new Set(),usedStyles=new Set();
  const markStyle=key=>{
    if(typeof key!=='string'||!styles||!Object.hasOwn(styles,key)||usedStyles.has(key))return;
    usedStyles.add(key);
    styles[key]?.extends?.split(',').forEach(k=>markStyle(k.trim()));
  };
  const markArgStyles=obj=>{
    if(!obj||typeof obj!=='object'||!styles)return;
    for(const v of Object.values(obj)){
      if(typeof v==='string'&&Object.hasOwn(styles,v))markStyle(v);
      else if(Array.isArray(v))for(const x of v)if(typeof x==='string'&&Object.hasOwn(styles,x))markStyle(x);
    }
  };
  const S_COMP=semantics?.annotations||{},S_ICON=semantics?.icons||{};
  const semTag=n=>{
    const id=n?.id!==undefined?String(n.id):null;
    const t=typeof n?.t==='string'?n.t:null;
    const role=(id&&S_COMP[id])||(t&&S_COMP[t])||'';
    const icon=(id&&S_ICON[id])||(t&&S_ICON[t])||'';
    return [role?`[role:${role}]`:'',icon?`[icon:${icon}]`:''].filter(Boolean).join(' ');
  };
  function walk(node,depth){
    if(node.t){
      const hasHints=node.nodeHints&&Object.keys(node.nodeHints).length>0;
      if(selected.has(node.t)&&!hasHints){
        usedTemplates.add(node.t);
        const tname=visibleName(templates[node.t]?.body??{});
        const sem=semTag(node);
        const parts=['USE',node.t,tname?JSON.stringify(tname):'',sem];
        if(node.canvasXY)parts.push('canvasXY='+JSON.stringify(node.canvasXY));
        const hasArgs=node.args&&Object.keys(node.args).length>0;
        if(hasArgs){
          markArgStyles(node.args);
          parts.push('args='+JSON.stringify(shortenSrc(node.args,assetPrefix)));
        }else if(templatePreview){
          const prev=templatePreview(node.t);
          if(prev)parts.push(prev);
        }
        return block(['  '.repeat(depth)+parts.filter(Boolean).join(' ')]);
      }
      return walk(expandStep(node,templates),depth);
    }
    const {tag,id,name,text,children,...props}=node;
    const label=visibleName(node);
    const sem=semTag(node);
    const attrs=[];
    for(const [key,value] of Object.entries(props)){
      if(value==null)continue;
      if(styleKeys.has(key))[value].flat().forEach(markStyle);
      const out=key==='src'?shortenSrc(value,assetPrefix):value;
      attrs.push(key+'='+JSON.stringify(out));
    }
    const hint=tag==='IMAGE-SVG'&&svgHints?.get(node.src);
    if(hint)attrs.push(hint);
    const header=value=>'  '.repeat(depth)+[tag,label&&label!==text?JSON.stringify(label):'',sem,value,...attrs].filter(Boolean).join(' ');
    const head=header(text!=null?JSON.stringify(text):'');
    if(!children?.length){
      // JSON strings never contain an unescaped NUL, so this marker cannot collide with a label.
      return tag==='TEXT'&&typeof text==='string'?block([head],header('\0'),[text]):block([head]);
    }
    const kids=children.map(c=>walk(c,depth+1));
    const lines=[head,...foldSiblingBlocks(kids)];
    // A nested repetition is already encoded. Treat it as opaque to avoid
    // ambiguous column positions when comparing its parent with siblings.
    if(lines.length!==1+kids.reduce((n,k)=>n+k.lines.length,0))return block(lines);
    return block(lines,[head,...kids.map(k=>k.shape)].join('\n'),kids.flatMap(k=>k.texts));
  }
  return {lines:walk(root,0).lines,usedTemplates,usedStyles};
}

function renderTemplateBody(tpl,templates,selected,options){
  // Preserve template's own $param placeholders while expanding unselected children and keeping selected child USEs.
  const selectedChildren=new Set(selected);
  const {lines,usedTemplates,usedStyles}=renderWithSelected(tpl.body,templates,selectedChildren,options);
  return {lines,usedTemplates,usedStyles};
}

function selectTemplatesByNetGain(frameRoots,templates,options){
  // 1. Candidate templates: slot-free only (slot shells / nodeHints patches have high cognitive cost -> expand).
  const candidates=[];
  const depthMemo=new Map();
  for(const [k,tpl] of Object.entries(templates)){
    if(!tpl?.body||hasSlotRef(tpl.body,templates))continue;
    candidates.push([k,templateSlotFreeDepth(k,templates,depthMemo)]);
  }
  // 2. Count total appearances (uses & avg arg count) across all frames after expanding slot shells.
  const stats=new Map(); // k -> {uses, argSum}
  function scan(node){
    if(node.t){
      const hasHints=node.nodeHints&&Object.keys(node.nodeHints).length>0;
      if(!hasHints&&templates[node.t]?.body&&!hasSlotRef(templates[node.t].body,templates)){
        const cur=stats.get(node.t)??{uses:0,argSum:0};
        cur.uses++;
        cur.argSum+=Object.keys(node.args??{}).length;
        stats.set(node.t,cur);
      }
      // Also descend into expanded step so inner reusable components get accurate usage counts
      scan(expandStep(node,templates));
      return;
    }
    for(const c of node.children??[])scan(c);
  }
  for(const root of frameRoots)scan(root);
  // 3. Evaluate bottom-up (atomic -> composite) using net cognitive gain:
  //    netGain = (uses - 1) * selfLines - uses * (callLine + argPenalty + jumpCost * depthFactor)
  candidates.sort((a,b)=>a[1]-b[1]);
  const selected=new Set();
  const renderedBodies=new Map();
  const renderedStyles=new Map();
  const actualDepth=new Map();
  for(const [k] of candidates){
    const st=stats.get(k);
    if(!st||st.uses<2)continue;
    const {lines,usedTemplates,usedStyles}=renderTemplateBody(templates[k],templates,selected,options);
    let nested=0;
    for(const child of usedTemplates)nested=Math.max(nested,1+(actualDepth.get(child)??0));
    const selfLines=lines.length;
    const avgArgs=st.argSum/st.uses;
    const callCost=1+avgArgs*0.6+3*(1+0.8*nested);
    const netGain=(st.uses-1)*selfLines-st.uses*callCost;
    if(netGain>0){
      selected.add(k);
      renderedBodies.set(k,lines);
      renderedStyles.set(k,usedStyles);
      actualDepth.set(k,nested);
    }
  }
  // 4. Prune any template whose actual USE count (across frames + kept templates) drops below 2
  while(true){
    const actual=new Map();
    const bump=(lines)=>{
      for(const ln of lines){
        const m=/^\s*USE (\S+).*?(?: ×(\d+))?$/.exec(ln);
        if(m)actual.set(m[1],(actual.get(m[1])??0)+Number(m[2]??1));
      }
    };
    for(const root of frameRoots)bump(renderWithSelected(root,templates,selected,options).lines);
    for(const k of selected)bump(renderedBodies.get(k)??[]);
    const drop=[...selected].filter(k=>(actual.get(k)??0)<2);
    if(!drop.length)break;
    for(const k of drop){selected.delete(k);renderedBodies.delete(k);renderedStyles.delete(k);}
    for(const [k] of candidates){
      if(selected.has(k)){
        const r=renderTemplateBody(templates[k],templates,selected,options);
        renderedBodies.set(k,r.lines);
        renderedStyles.set(k,r.usedStyles);
      }
    }
  }
  return {selected,renderedBodies,renderedStyles,actualDepth};
}

export async function writeGuide(output,summary,ast,mappings,downloaded,svgHints){
  const nodes=new Map();
  function index(list){
    for(const node of list){
      if(node.id!==undefined)nodes.set(String(node.id),node);
      if(node.children)index(node.children);
    }
  }
  index(ast.nodes);
  // 扫描画布/分区上不属于任何帧、但物理坐标落在某帧边界内的漂浮小元素（如忘拖进帧里的角标/叉号/浮层）
  const frameIds=new Set(summary.frames.map(f=>String(f.id)));
  const frameBoxes=summary.frames.filter(f=>typeof f.x==='number'&&typeof f.y==='number'&&f.width>0&&f.height>0);
  const overlaysByFrame=new Map();
  const collectOverlays=list=>{
    for(const n of list??[]){
      if(!n||typeof n!=='object')continue;
      const nid=n.id!==undefined?String(n.id):null;
      if(nid&&frameIds.has(nid))continue;
      if(n.tag==='CANVAS'||n.tag==='SECTION'){collectOverlays(n.children);continue;}
      if(n.tag==='TEXT')continue;
      const xy=n.canvasXY;
      if(!xy||typeof xy.x!=='number'||typeof xy.y!=='number')continue;
      const body=typeof n.t==='string'?ast.templates?.[n.t]?.body:null;
      const w=xy.width??n.width??body?.width??0,h=xy.height??n.height??body?.height??0;
      const cx=xy.x+w/2,cy=xy.y+h/2;
      let best=null;
      for(const f of frameBoxes){
        if(cx>=f.x&&cx<=f.x+f.width&&cy>=f.y&&cy<=f.y+f.height&&w<f.width&&h<f.height){
          if(!best||f.width*f.height<best.width*best.height)best=f;
        }
      }
      if(best){
        const id=String(best.id);
        if(!overlaysByFrame.has(id))overlaysByFrame.set(id,[]);
        overlaysByFrame.get(id).push({node:n,rx:Math.round(xy.x-best.x),ry:Math.round(xy.y-best.y)});
      }
    }
  };
  collectOverlays(ast.nodes);
  const assets=new Map(),components=new Map(),frames=[];
  for(const item of mappings)for(const file of item.files){
    if(!assets.has(file))assets.set(file,oneLine(item.name));
  }
  // Standalone canvas assets are not attributed to any frame. Use only the
  // current selection, since the persistent manifest can include older runs.
  for(const {file} of Object.values(downloaded)){
    const path=join(summary.imageDir,file);
    if(!assets.has(path))assets.set(path,'');
  }
  function refs(node,found){
    if(node.t&&!found.has(node.t)){
      found.add(node.t);
      if(ast.templates[node.t]?.body)refs(ast.templates[node.t].body,found);
    }
    for(const child of node.children??[])refs(child,found);
  }
  const relImgDir=summary.imageDir?relative(output,summary.imageDir).replace(/\\/g,'/'):'';
  const assetPrefix=relImgDir?(relImgDir.endsWith('/')?relImgDir:relImgDir+'/'):'';
  const stylesMap=ast.globalStyles??{};
  const tpls=ast.templates??{};
  const templatePreview=makeTemplateTextPreview(tpls);
  const options={assetPrefix,svgHints,semantics:ast.semantics,styles:stylesMap,templatePreview};
  const allUsed=new Set(),allTemplates=new Set();
  const markGlobalStyle=key=>{
    if(typeof key!=='string'||!Object.hasOwn(stylesMap,key)||allUsed.has(key))return;
    allUsed.add(key);
    stylesMap[key]?.extends?.split(',').forEach(k=>markGlobalStyle(k.trim()));
  };
  const markObjStyles=obj=>{
    if(!obj||typeof obj!=='object')return;
    for(const v of Object.values(obj)){
      if(typeof v==='string'&&Object.hasOwn(stylesMap,v))markGlobalStyle(v);
      else if(Array.isArray(v))for(const x of v)if(typeof x==='string'&&Object.hasOwn(stylesMap,x))markGlobalStyle(x);
    }
  };
  const frameRoots=summary.frames.map(f=>nodes.get(String(f.id))).filter(Boolean);
  const {selected:keepTemplates,renderedBodies,renderedStyles}=selectTemplatesByNetGain(frameRoots,tpls,options);
  const sharedStyles=summary.frames.length>1;
  const layouts=new Set(),resolveLayout=layoutResolver(stylesMap);
  const styleLine=k=>k+' '+JSON.stringify(layouts.has(k)?resolveLayout(k):stylesMap[k]);
  const pendingDetails=[];
  for(const frame of summary.frames){
    const id=String(frame.id),raw=nodes.get(id);
    if(!raw||!/^\d+[:-]\d+$/.test(id))throw new Error('Invalid guide frame ID: '+id);
    const root=expandTree(raw,tpls);
    const {signals,texts,used}=collectSignals(root,stylesMap,layouts);
    const {lines,usedTemplates,usedStyles}=renderWithSelected(raw,tpls,keepTemplates,options);
    for(const k of usedStyles)markGlobalStyle(k);
    const frameTemplates=new Set(usedTemplates);
    for(const k of usedTemplates)allTemplates.add(k);
    const size=(frame.width??'?')+'×'+(frame.height??'?');
    const name=oneLine(frame.name||root.name);
    const detail=id.replace(':','-')+'.txt';
    const preview=frame.preview?relative(output,frame.preview).replace(/\\/g,'/'):(summary.deferredPreviews?'on-demand':'unavailable');
    const overlays=overlaysByFrame.get(id)??[];
    const overlayLines=[];
    const frameStyles=new Set(usedStyles);
    if(overlays.length){
      overlayLines.push('','Canvas overlays (floating on parent section, overlapping this frame):');
      for(const {node:ov,rx,ry} of overlays){
        const r=renderWithSelected(ov,tpls,keepTemplates,options);
        for(const k of r.usedStyles??[]){frameStyles.add(k);markGlobalStyle(k);}
        for(const k of r.usedTemplates??[]){frameTemplates.add(k);allTemplates.add(k);}
        if(r.lines.length){
          overlayLines.push(`  ${r.lines[0].trimStart()} @(${rx},${ry})`);
          for(const extra of r.lines.slice(1))overlayLines.push('  '+extra);
        }
      }
    }
    pendingDetails.push({id,name,size,preview,file:join(output,detail),lines,overlayLines,frameStyles,frameTemplates});
    const overlayNames=overlays.map(({node:ov,rx,ry})=>`${visibleName(ov.t?tpls[ov.t]?.body??ov:ov)||ov.tag||'overlay'}@(${rx},${ry})`);
    frames.push({id,size,name,signals,texts,preview,used,bytes:0,overlayNames});
    const found=new Set();
    refs(raw,found);
    for(const key of found){
      const label=visibleName(tpls[key]?.body??{});
      if(!label||/^T\d/.test(key))continue;
      if(!components.has(key))components.set(key,{label,frames:[]});
      components.get(key).frames.push(id);
    }
  }
  // Ensure any child templates referenced inside kept templates are also emitted in templates.txt
  const emitQueue=[...allTemplates];
  const emitted=new Set(allTemplates);
  while(emitQueue.length){
    const k=emitQueue.shift();
    const blines=renderedBodies.get(k)??[];
    for(const bl of blines){
      const m=/^\s*USE (\S+)/.exec(bl);
      if(m&&keepTemplates.has(m[1])&&!emitted.has(m[1])){emitted.add(m[1]);emitQueue.push(m[1]);}
    }
  }
  for(const key of emitted){
    for(const s of renderedStyles.get(key)??[])markGlobalStyle(s);
    const tpl=tpls[key];
    if(tpl?.params)markObjStyles(tpl.params);
    if(tpl?.variants)for(const v of Object.values(tpl.variants))markObjStyles(v);
  }
  // Finalize detail files after template styles are collected so single-frame guides
  // with templates.txt never leave template-referenced styles undefined.
  for(let i=0;i<pendingDetails.length;i++){
    const d=pendingDetails[i];
    if(!sharedStyles)for(const k of allUsed)d.frameStyles.add(k);
    const refsHeader=[sharedStyles&&d.frameStyles.size?'Styles: styles.txt':'',d.frameTemplates.size?'Templates: templates.txt':''].filter(Boolean).join(' | ');
    const inlineStyles=!sharedStyles&&d.frameStyles.size?['','Styles (extends lists parents, local values override):',...[...d.frameStyles].map(styleLine)]:[];
    if(inlineStyles.length)inlineStyles.push(...tokenNameLines(ast.designTokens,[...inlineStyles,...d.lines,...d.overlayLines]));
    d.detailLines=[d.id+' '+d.name+' '+d.size,'Preview: '+d.preview,...(refsHeader?[refsHeader]:[]),...d.lines,...d.overlayLines,...inlineStyles];
    frames[i].bytes=Buffer.byteLength(d.detailLines.join('\n')+'\n');
  }
  let stylesBytes=0,templatesBytes=0;
  let styleLines=null,tplLines=null;
  if(sharedStyles&&allUsed.size){
    styleLines=['Styles (extends lists parents, local values override):'];
    for(const key of allUsed)styleLines.push(styleLine(key));
    styleLines.push(...tokenNameLines(ast.designTokens,[...styleLines,...pendingDetails.flatMap(d=>d.lines)]));
    stylesBytes=Buffer.byteLength(styleLines.join('\n')+'\n');
  }
  if(emitted.size){
    tplLines=['Templates (reusable components selected by net cognitive gain; slot-free):'];
    for(const key of emitted){
      const tpl=tpls[key];
      const bodyLines=renderedBodies.get(key);
      if(!tpl?.body||!bodyLines)continue;
      const tname=visibleName(tpl.body);
      const hdr=['TEMPLATE',key,tname?JSON.stringify(tname):''];
      if(tpl.params&&Object.keys(tpl.params).length)hdr.push('params='+JSON.stringify(shortenSrc(tpl.params,assetPrefix)));
      if(tpl.variants&&Object.keys(tpl.variants).length)hdr.push('variants='+JSON.stringify(shortenSrc(tpl.variants,assetPrefix)));
      tplLines.push('',hdr.filter(Boolean).join(' '));
      for(const bl of bodyLines)tplLines.push('  '+bl);
    }
    templatesBytes=Buffer.byteLength(tplLines.join('\n')+'\n');
  }
  const guide=join(output,'guide.txt');
  const maxFrameBytes=frames.reduce((m,f)=>Math.max(m,f.bytes??0),0);
  const fmtKB=b=>b>=10240?`${Math.round(b/1024)} KB`:`${(b/1024).toFixed(1)} KB`;
  const buildBody=large=>{
    const out=[];
    for(const [base,...rest] of groupFrames(frames)){
      out.push('',base.id+' '+base.name+' '+base.size+' '+base.preview);
      for(const item of [base,...rest]){
        const sample=[...item.texts].filter(t=>item===base||!base.texts.has(t)).slice(0,3).map(t=>short(t,24));
        const changes=[];
        if(sample.length)changes.push('+ '+sample.join(' | '));
        if(item!==base){
          const removed=[...base.texts].filter(t=>!item.texts.has(t)).slice(0,3);
          if(removed.length)changes.push('− '+removed.map(t=>short(t,16)).join(' | '));
          if(!large){
            const changed=[...item.used].filter(k=>!base.used.has(k)&&!/^(L|Fn)\d/.test(k));
            if(changed.length)changes.push('new styles '+changed.slice(0,5).join(','));
          }
        }
        if(item.overlayNames?.length)changes.push('overlays '+item.overlayNames.slice(0,4).join(', '));
        if(item!==base||changes.length)out.push('  '+[item===base?'':item.id+' '+item.name+(item.preview&&item.preview!=='unavailable'?' '+item.preview:''),...changes].filter(Boolean).join(' '));
      }
    }
    out.push('','Canvas notes (design data only):');
    for(const note of summary.notes){
      const pos=note.position;
      out.push((pos?'('+pos.x+','+pos.y+') ':'')+oneLine(note.text));
    }
    for(const link of summary.connectors)out.push(link.from+' → '+link.to+' '+oneLine(link.label));
    if(ast.interactions?.length){
      out.push('','Prototype interactions:');
      for(const inter of ast.interactions){
        const dest=inter.to?`${inter.to}${inter.toName?' '+JSON.stringify(inter.toName):''}`:(inter.url||'(self)');
        out.push(`${inter.from}${inter.fromName?' '+JSON.stringify(inter.fromName):''} --${inter.trigger}:${inter.action}--> ${dest}`);
      }
    }
    if(ast.annotations?.length){
      out.push('','Dev Mode annotations:');
      for(const ann of ast.annotations){
        out.push(`${ann.node}${ann.nodeName?' '+JSON.stringify(ann.nodeName):''}: ${oneLine(ann.label)}${ann.properties?.length?' ['+ann.properties.join(',')+']':''}`);
      }
    }
    const sheetNote=summary.assetSheets?.length
      ?`Asset overview: ${summary.assetSheets.map(p=>basename(p)).join(', ')} (index: ${basename(summary.assetSheetIndex)} — open when icon filenames are ambiguous or colors/states need checking)`
      :null;
    if(!large){
      out.push('','Shared templates (frame count, example):');
      for(const [key,comp] of components)if(comp.frames.length>1){
        const variants=ast.templates[key].variants;
        out.push(key+' '+short(comp.label,32)+' ×'+comp.frames.length+' '+comp.frames[0]+(variants?' '+JSON.stringify(variants):''));
      }
      out.push('','Assets in '+summary.imageDir+':');
      if(sheetNote)out.push(sheetNote);
      for(const [file,name] of assets)out.push([basename(file),short(name,32)].filter(Boolean).join(' '));
    }else if(assets.size){
      out.push('',`Assets: ${assets.size} files in ${summary.imageDir} (referenced inline as src= in MB get; run MB images <ast> to list all).`);
      if(sheetNote)out.push(sheetNote);
    }
    return out;
  };
  const compactBody=buildBody(false);
  const astPath=summary.ast||join(output,'design.json');
  const deferredLine=summary.deferredPreviews?[`Frame previews deferred (large canvas). Fetch only the frames you need: melonbuild preview "${astPath}" <id1> <id2> ...`]:[];
  const compactHeader=[
    oneLine(ast.name),
    'SIZE_PLACEHOLDER',
    ...deferredLine,
    'Details beside guide: 12:34 → 12-34.txt.'+(styleLines?' Shared styles: styles.txt.':'')+(tplLines?' Shared templates: templates.txt.':'')+' Preview paths relative to guide; asset src filenames live in '+summary.imageDir+'.',
    '×N counts identical siblings including the first. + repeated TEXT values lists each additional sibling in order, replacing literal TEXT strings top to bottom. ⟨…⟩ previews sample text inside a parameterless template.',
    'Similar frames (heuristic). +/− sample text differences vs first frame. Style IDs refer to '+(styleLines?'styles.txt.':'detail files.')
  ];
  const compactLines=[...compactHeader,...compactBody];
  const compactGuideBytes=Buffer.byteLength(compactLines.join('\n')+'\n')+64;
  const baseBytes=compactGuideBytes+stylesBytes+templatesBytes;
  const isLarge=baseBytes>LARGE_BASE_BYTES||(frames.length>=LARGE_FRAME_MIN_COUNT&&maxFrameBytes>LARGE_FRAME_BYTES);
  const rmQuiet=p=>unlink(p).catch(e=>{if(e?.code!=='ENOENT')throw e;});
  if(isLarge){
    await Promise.all([rmQuiet(join(output,'styles.txt')),rmQuiet(join(output,'templates.txt')),...pendingDetails.map(d=>rmQuiet(d.file))]);
    const largeHeader=[
      oneLine(ast.name),
      `Size: large (base ${fmtKB(baseBytes)}, ${frames.length} frames, max ${fmtKB(maxFrameBytes)}/frame) — detail .txt files omitted; query the AST on demand.`,
      'AST: '+astPath,
      ...deferredLine,
      'Preview paths relative to guide; asset src filenames live in '+summary.imageDir+'.',
      'Similar frames (heuristic). +/− sample text differences vs first frame.'
    ];
    await save(guide,[...largeHeader,...buildBody(true)]);
  }else{
    await Promise.all([
      ...pendingDetails.map(d=>save(d.file,d.detailLines)),
      styleLines?save(join(output,'styles.txt'),styleLines):rmQuiet(join(output,'styles.txt')),
      tplLines?save(join(output,'templates.txt'),tplLines):rmQuiet(join(output,'templates.txt')),
    ]);
    const guideBytes=Buffer.byteLength(compactLines.join('\n')+'\n');
    const exactBase=guideBytes+stylesBytes+templatesBytes;
    compactLines[1]=`Size: base ${fmtKB(exactBase)} (guide ${fmtKB(guideBytes)}${stylesBytes?`, styles ${fmtKB(stylesBytes)}`:''}${templatesBytes?`, templates ${fmtKB(templatesBytes)}`:''}), ${frames.length} frames (max ${fmtKB(maxFrameBytes)}/frame)`;
    await save(guide,compactLines);
  }
  return guide;
}
