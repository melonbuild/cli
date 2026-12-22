import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {writeGuide} from '../src/guide.mjs';

test('guide preserves all frames, instance overrides, dependencies and standalone assets',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mb-guide-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const ref=(id,text)=>[id,{id,t:'C1',args:{label:text}}];
  const nodes=[ref('1:1','First'),ref('1:2','Next'),ref('1:3','Same width')];
  const ast={nodes:nodes.map(([,n])=>n),templates:{C1:{body:{name:'Shared',tag:'FRAME',layout:'L1',fills:'F1',children:[
    {tag:'TEXT',text:'A'},{tag:'TEXT',text:'B'},{tag:'TEXT',text:'C'},{tag:'TEXT',text:'D'},
    {tag:'TEXT',text:'E'},{tag:'TEXT',text:'F'},{tag:'TEXT',text:'G'},{tag:'TEXT',text:{$param:'label'}}
  ]}}},globalStyles:{L1:{extends:'L0',gap:12},L0:{padding:16},F1:['#FFFFFF']}};
  const frames=nodes.map(([id],i)=>({id,width:360,height:i===2?450:600,preview:i?null:join(dir,'one.png')}));
  const summary={frames,notes:[{text:'Review'}],connectors:[{from:'1:1',to:'1:2',label:'Next'}],imageDir:dir};
  const file=await writeGuide(dir,summary,ast,[{name:'Logo',files:[join(dir,'logo.svg')]}],
    {a:{file:'logo.svg'},b:{file:'canvas.svg'},c:{file:'canvas.svg'}});
  const text=await readFile(file,'utf8');
  assert.match(text,/1:2 .*\+ Next − First/);
  assert.match(text,/1:3 .*360×450 unavailable/);
  assert.match(text,/C1 Shared ×3/);
  assert.match(text,/1:1 → 1:2 Next/);
  assert.match(text,/Review/);
  assert.match(text,/logo.svg Logo/);
  assert.equal(text.match(/canvas.svg/g).length,1);
  const detail=await readFile(join(dir,'1-2.txt'),'utf8');
  assert.match(detail,/USE C1 "Shared" args=\{"label":"Next"\}/);
  assert.match(detail,/Templates: templates\.txt/);
  assert.doesNotMatch(detail,/L0 .*padding/);
  assert.doesNotMatch(detail,/First/);
  const stylesFile=await readFile(join(dir,'styles.txt'),'utf8');
  assert.match(stylesFile,/L0 .*padding/);
  assert.match(stylesFile,/L1 .*gap/);
  assert.match(stylesFile,/F1 \["#FFFFFF"\]/);
  const tplsFile=await readFile(join(dir,'templates.txt'),'utf8');
  assert.match(tplsFile,/TEMPLATE C1 "Shared"/);
  assert.match(tplsFile,/TEXT "\$param"|"\$param":"label"/);
});

test('guide keeps ordinary copy URLs and drops signed image query strings on partial download',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mb-links-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const nodes=[{id:'3:4',tag:'FRAME',layout:'L1',children:[
    {tag:'TEXT',text:'https://example.com/help?page=2'},
    {tag:'IMAGE-SVG',src:'https://example.com/icon.svg?X-Amz-Signature=sample'}
  ]}];
  await writeGuide(dir,{frames:[{id:'3:4'}],notes:[],connectors:[],imageDir:dir},{nodes,templates:{},globalStyles:{L1:{padding:8}}},[],{});
  const detail=await readFile(join(dir,'3-4.txt'),'utf8');
  assert.match(detail,/help\?page=2/);
  assert.doesNotMatch(detail,/X-Amz-Signature/);
  // Single-frame guide inlines styles directly without creating styles.txt
  assert.match(detail,/L1 .*padding/);
  await assert.rejects(()=>readFile(join(dir,'styles.txt'),'utf8'));
});

test('guide prunes child templates whose actual emitted USE count drops below 2',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mb-prune-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const childBody={name:'OnlyInsideParent',tag:'FRAME',children:Array.from({length:8},(_,i)=>({tag:'TEXT',text:'c'+i}))};
  const parentBody={name:'OuterCard',tag:'FRAME',children:[
    ...Array.from({length:8},(_,i)=>({tag:'TEXT',text:'p'+i})),
    {t:'B'}
  ]};
  const nodes=[{id:'1:1',t:'A'},{id:'1:2',t:'A'},{id:'1:3',t:'A'}];
  const ast={nodes,templates:{A:{body:parentBody},B:{body:childBody}},globalStyles:{}};
  await writeGuide(dir,{frames:[{id:'1:1'},{id:'1:2'},{id:'1:3'}],notes:[],connectors:[],imageDir:dir},ast,[],{});
  const tpls=await readFile(join(dir,'templates.txt'),'utf8');
  assert.match(tpls,/TEMPLATE A "OuterCard"/);
  assert.doesNotMatch(tpls,/TEMPLATE B/);
  assert.match(tpls,/TEXT "c0"/);
});

async function renderSiblings(t,children){
  const dir=await mkdtemp(join(tmpdir(),'mb-siblings-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const id='1:1';
  await writeGuide(dir,{frames:[{id}],imageDir:dir,notes:[],connectors:[]},
    {nodes:[{tag:'FRAME',id,children}],templates:{}},[],{});
  return (await readFile(join(dir,'1-1.txt'),'utf8')).trimEnd().split('\n').slice(3);
}

test('guide folds consecutive subtrees while retaining all ordered text columns and variants',async t=>{
  const row=([name,value],fills='F1',src='a.svg')=>({tag:'FRAME',fills,width:100,children:[
    {tag:'TEXT',name:'Title',text:name},{tag:'FRAME',children:[{tag:'TEXT',text:value}]},{tag:'IMAGE-SVG',src}
  ]});
  const data=[['one','first'],['二',''],['"quote"','line\nbreak'],['last ×3','🦊']];
  const lines=await renderSiblings(t,[...data.map(d=>row(d)),row(data[0],'selected'),row(data[0],'F1','b.svg'),row(data[0])]);
  assert.deepEqual(JSON.parse(lines[5].split('+ repeated TEXT values ')[1]),data.slice(1));
  assert.equal(lines[1],'    TEXT "Title" "one"');
  assert.equal(lines[3],'      TEXT "first"');
  assert.equal(lines.length,21);
  assert.match(lines[6],/selected/);
  assert.match(lines[15],/b.svg/);
  assert.equal(lines[16],lines[0]);
});

test('guide counts mixed exact runs, nested copies and long values without merging across a boundary',async t=>{
  const text=text=>({tag:'TEXT',text});
  const cell=value=>({tag:'FRAME',children:[text(value),text(value)]});
  const long='x'.repeat(1024);
  const lines=await renderSiblings(t,[cell(long),cell(long),cell('y'),cell(long),text('a'),text('a'),text('b')]);
  assert.deepEqual(lines,['  FRAME ×2','    TEXT "'+long+'" ×2','  FRAME','    TEXT "y" ×2',
    '  FRAME','    TEXT "'+long+'" ×2','  TEXT "a" ×2','  TEXT "b"']);
});

test('guide resolves inherited axis constraints without changing template or visual styles',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mb-sizing-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const styles={
    base:{mode:'column',sizing:'hug/hug',noShrink:true},
    grow:{sizing:'fill/hug',flexBasis:0,flexGrow:true},
    pane:{extends:'base, grow',minWidth:'1px'},
    fixed:{extends:'base',sizing:'fixed/hug'},
    paint:{extends:'color',opacity:0.5},color:{color:'#def'}
  };
  const nodes=['1:1','1:2'].map(id=>({id,tag:'FRAME',children:[
    {t:'Panel',args:{layout:'pane'}},{t:'Panel',args:{layout:'fixed'}}
  ]}));
  const templates={Panel:{body:{tag:'FRAME',layout:{$param:'layout'},width:320,fills:'paint'}}};
  const before=structuredClone(styles);
  for(const count of [1,2]){
    const frames=nodes.slice(0,count).map(({id})=>({id}));
    await writeGuide(dir,{frames,imageDir:dir,notes:[],connectors:[]},{nodes,templates,globalStyles:styles},[],{});
    const out=await readFile(join(dir,count===1?'1-1.txt':'styles.txt'),'utf8');
    const get=k=>JSON.parse(out.split('\n').find(l=>l.startsWith(k+' ')).slice(k.length+1));
    assert.deepEqual(get('pane'),{...styles.pane,sizing:'fill/hug'});
    assert.deepEqual(get('grow'),styles.grow);
    assert.deepEqual(get('fixed'),styles.fixed);
    assert.deepEqual(get('paint'),styles.paint);
    assert.deepEqual(styles,before);
  }
});

test('guide attaches text preview only to parameterless USE and includes template styles on single-frame guides',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mb-use-single-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const tplBody={tag:'FRAME',fills:'F1',children:[
    {tag:'TEXT',text:'Lead Name',fontStyle:'Fn1'},{tag:'TEXT',text:'Korea'},{tag:'TEXT',text:'Active'},
    ...Array.from({length:6},(_,i)=>({tag:'TEXT',text:'item'+i}))
  ]};
  const tplParam={tag:'FRAME',children:[
    {tag:'TEXT',text:{$param:'label'}},
    ...Array.from({length:7},(_,i)=>({tag:'TEXT',text:'row'+i}))
  ]};
  // Single frame with repeated templates: templates.txt exists and template styles (F1, Fn1) must be inlined in 1-1.txt
  const singleAst={
    nodes:[{id:'1:1',tag:'FRAME',children:[
      {t:'C9'},{t:'C9'},
      {t:'C10',args:{label:'是'}},{t:'C10',args:{label:''}}
    ]}],
    templates:{C9:{body:tplBody},C10:{params:{label:'Default'},body:tplParam}},
    globalStyles:{F1:['#fff'],Fn1:{fontSize:14}}
  };
  await writeGuide(dir,{frames:[{id:'1:1'}],imageDir:dir,notes:[],connectors:[]},singleAst,[],{});
  const d1=await readFile(join(dir,'1-1.txt'),'utf8');
  assert.match(d1,/USE C9 ⟨Lead Name \| Korea \| Active⟩/);
  // 1-char / empty-string overrides must NOT leak default template text in ⟨...⟩
  assert.doesNotMatch(d1,/USE C10.*⟨/);
  // Template-referenced styles must be defined in 1-1.txt when styles.txt is not written
  assert.match(d1,/F1 \["#fff"\]/);
  assert.match(d1,/Fn1 \{"fontSize":14\}/);
  await assert.rejects(()=>readFile(join(dir,'styles.txt'),'utf8'));
});

test('guide keeps 1-frame >12 KB compact, omits detail txt on large multi-frame guides without dangling style IDs',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mb-large-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const bigChildren=Array.from({length:320},(_,i)=>({tag:'TEXT',text:`Row ${i} with enough copy to exceed twelve kilobytes`}));
  // 1-frame 15 KB guide stays Compact so the model can read it in one turn
  const oneBig={nodes:[{id:'1:1',tag:'FRAME',children:bigChildren}],templates:{},globalStyles:{}};
  const g1=await writeGuide(dir,{frames:[{id:'1:1'}],imageDir:dir,notes:[],connectors:[],ast:join(dir,'design.json')},oneBig,[],{});
  assert.doesNotMatch(await readFile(g1,'utf8'),/Size: large/);
  assert.match(await readFile(join(dir,'1-1.txt'),'utf8'),/Row 0/);

  // 4-frame guide with >12 KB frame triggers Large mode, cleans stale 1-1.txt, prints AST path, and hides new styles
  const fourFrames=[
    {id:'1:1',tag:'FRAME',children:bigChildren},
    {id:'1:2',tag:'FRAME',children:[...bigChildren.slice(0,300),{tag:'TEXT',text:'Extra',fills:'F2'}]},
    {id:'1:3',tag:'FRAME',children:[{tag:'TEXT',text:'Small A'}]},
    {id:'1:4',tag:'FRAME',children:[{tag:'TEXT',text:'Small B'}]},
  ];
  const g4=await writeGuide(dir,{
    frames:fourFrames.map(f=>({id:f.id,width:1440,height:900})),
    imageDir:dir,notes:[],connectors:[],ast:join(dir,'design.json')
  },{nodes:fourFrames,templates:{},globalStyles:{F2:['#000']}},[],{});
  const gText=await readFile(g4,'utf8');
  assert.match(gText,/Size: large .*detail \.txt files omitted/);
  assert.match(gText,new RegExp('AST: '+join(dir,'design.json').replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
  assert.doesNotMatch(gText,/new styles /);
  assert.doesNotMatch(gText,/node MB /);
  await assert.rejects(()=>readFile(join(dir,'1-1.txt'),'utf8'));
  await assert.rejects(()=>readFile(join(dir,'styles.txt'),'utf8'));
});

test('token names list only values present in the output', async () => {
  const {tokenNameLines} = await import('../src/guide.mjs');
  const tokens = {colors:{'#111111':'Text/primary','#222222':'unused'},text:{'14px/22px 400':'body','16px/24px 600':'title'}};
  assert.deepEqual(tokenNameLines(tokens,['F1 {"size":14,"color":"#111111"}']).slice(2),['#111111 = Text/primary','14px/22px 400 = body']);
  assert.deepEqual(tokenNameLines(undefined,['x']),[]);
});
