import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {optimizeSvg,normalizeSvgIds} from '../src/svg-optimize.mjs';
import {localizeImages,GENERIC,slugName} from '../src/assets.mjs';
import {packAssetSheets,findProportionalSvgDuplicates} from '../src/asset-sheet.mjs';
import {decodePng,encodePng} from '../src/png-crop.mjs';

test('normalizeSvgIds normalizes Figma node-ID defs with content-hashed prefix so identical SVGs dedup without cross-SVG DOM collisions',()=>{
  const a='<svg width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><g clip-path="url(#clip0_1_111)"><rect width="16" height="16" fill="url(#paint0_linear_1_111)"/></g><defs><linearGradient id="paint0_linear_1_111"><stop stop-color="#fff"/></linearGradient><clipPath id="clip0_1_111"><rect width="16" height="16"/></clipPath></defs></svg>';
  const b='<svg width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><g clip-path="url(#clip0_979_999)"><rect width="16" height="16" fill="url(#paint0_linear_979_999)"/></g><defs><linearGradient id="paint0_linear_979_999"><stop stop-color="#fff"/></linearGradient><clipPath id="clip0_979_999"><rect width="16" height="16"/></clipPath></defs></svg>';
  const c='<svg width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><g clip-path="url(#clip0_2_222)"><circle cx="8" cy="8" r="6" fill="url(#paint0_linear_2_222)"/></g><defs><linearGradient id="paint0_linear_2_222"><stop stop-color="#000"/></linearGradient><clipPath id="clip0_2_222"><rect width="16" height="16"/></clipPath></defs></svg>';
  const oa=optimizeSvg(a),ob=optimizeSvg(b),oc=optimizeSvg(c);
  assert.equal(oa,ob);
  assert.match(oa,/id="mb_[0-9a-f]{6}_0"/);
  assert.match(oa,/url\(#mb_[0-9a-f]{6}_0\)/);
  const idA=/id="(mb_[0-9a-f]{6})_0"/.exec(oa)[1];
  const idC=/id="(mb_[0-9a-f]{6})_0"/.exec(oc)[1];
  assert.notEqual(idA,idC,'different SVGs must get distinct hashed ID prefixes');
  // Preserves semantic non-Figma IDs
  const semantic='<svg width="16" height="16" viewBox="0 0 16 16"><g id="brand-logo"><rect width="16" height="16"/></g></svg>';
  assert.equal(normalizeSvgIds(semantic),semantic);
});

test('localizeImages deduplicates identical SVG content across Mainland China relay URLs',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'mb-relay-dedup-'));
  try {
    const imgDir=join(dir,'assets');
    const raw1='https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/aaa111';
    const raw2='https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/bbb222';
    const u1='https://www.melonbuild.com/api/preview-image-v4/9999999999/sigA/'+Buffer.from(raw1).toString('base64url');
    const u2='https://www.melonbuild.com/api/preview-image-v4/9999999999/sigB/'+Buffer.from(raw2).toString('base64url');
    const svgA='<svg width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><g clip-path="url(#clip0_1_10)"><path d="M1 1L15 15" stroke="#000"/></g><defs><clipPath id="clip0_1_10"><rect width="16" height="16"/></clipPath></defs></svg>';
    const svgB='<svg width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><g clip-path="url(#clip0_9_99)"><path d="M1 1L15 15" stroke="#000"/></g><defs><clipPath id="clip0_9_99"><rect width="16" height="16"/></clipPath></defs></svg>';
    const bodyByUrl=new Map([[u1,svgA],[u2,svgB],[u1.replace('www.melonbuild.com','api.melonbuild.com'),svgA],[u2.replace('www.melonbuild.com','api.melonbuild.com'),svgB]]);
    const fetchImpl=async(url)=>{
      const body=bodyByUrl.get(String(url));
      assert.ok(body,'unexpected url '+url);
      return new Response(body,{status:200,headers:{'content-type':'image/svg+xml'}});
    };
    const ast={
      fileKey:'FILE123',
      templates:{},
      globalStyles:{},
      nodes:[
        {id:'1:1',tag:'SVG',name:'icon-a',src:u1},
        {id:'1:2',tag:'SVG',name:'icon-b',src:u2},
      ]
    };
    const res=await localizeImages(ast,{imageDir:imgDir,output:join(dir,'design.json'),fetchImpl});
    const files=(await readdir(imgDir)).filter(f=>f.endsWith('.svg'));
    assert.equal(files.length,1,'relay URLs with identical normalized SVG must deduplicate to 1 file');
    assert.equal(res.ast.nodes[0].src,res.ast.nodes[1].src);
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});

test('packAssetSheets renders SVGs and PNGs into <=1568px neutral sheet with index',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'mb-asset-sheet-'));
  try {
    const svg1=join(dir,'icon-check-4a7d.svg');
    const svg2=join(dir,'编组-3-9f2a.svg');
    const png1=join(dir,'avatar-131f.png');
    const webp1=join(dir,'unsupported-aaaa.webp');
    await writeFile(svg1,'<svg width="100%" height="100%" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><circle cx="12" cy="12" r="10" fill="#fff"/></svg>');
    await writeFile(svg2,'<svg width="16px" height="16px" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><rect x="2" y="2" width="12" height="12" fill="#1677ff"/></svg>');
    const rgb=Buffer.alloc(16*16*3,200);
    await writeFile(png1,encodePng(16,16,rgb,3));
    await writeFile(webp1,Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=','base64'));

    const outDir=join(dir,'out');
    const res=await packAssetSheets([svg1,svg2,png1,webp1],outDir);
    assert.equal(res.count,3,'unsupported webp should be skipped rather than rendered blank');
    assert.equal(res.sheets.length,1);
    const decoded=decodePng(await readFile(res.sheets[0]));
    assert.ok(decoded.width>0&&decoded.width<=1568);
    assert.ok(decoded.height>0&&decoded.height<=1568);
    const indexTxt=await readFile(res.indexFile,'utf8');
    assert.match(indexTxt,/#1\s+131f\s+avatar-131f\.png\s+\(16×16\)/);
    assert.match(indexTxt,/#2\s+4a7d\s+icon-check-4a7d\.svg\s+\(24×24\)/);
    assert.match(indexTxt,/#3\s+9f2a\s+编组-3-9f2a\.svg\s+\(16×16\)/);
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});

test('localizeImages deduplicates strictly proportional SVGs, keeps larger file, preserves distinct colors/opacities, and resumes from cache',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'mb-prop-dedup-'));
  try {
    const imgDir=join(dir,'assets');
    const manifest=join(dir,'manifest.json');
    const u14='https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/star14';
    const u20='https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/star20';
    const uRed='https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/star20red';
    const uFade='https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/star20fade';
    const star=(size,fill,op=1)=>{
      const s=size/20;
      const pt=(x,y)=>`${(x*s).toFixed(2)} ${(y*s).toFixed(2)}`;
      return `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" xmlns="http://www.w3.org/2000/svg"><path d="M${pt(10,2)}L${pt(18,10)}L${pt(10,18)}L${pt(2,10)}Z" fill="${fill}" fill-opacity="${op}"/></svg>`;
    };
    const bodies=new Map([
      [u14,star(14,'#040F24',0.65)],
      [u20,star(20,'#040F24',0.65)],
      [uRed,star(20,'#FF5169',0.65)],
      [uFade,star(20,'#040F24',0.45)],
    ]);
    let hits=0;
    const fetchImpl=async(url)=>{
      hits++;
      return new Response(bodies.get(String(url)),{status:200,headers:{'content-type':'image/svg+xml'}});
    };
    const ast={
      fileKey:'FILE123',templates:{},globalStyles:{},
      nodes:[
        {id:'1:1',tag:'SVG',name:'star-small',src:u14},
        {id:'1:2',tag:'SVG',name:'star-big',src:u20},
        {id:'1:3',tag:'SVG',name:'star-red',src:uRed},
        {id:'1:4',tag:'SVG',name:'star-fade',src:uFade},
      ]
    };
    const res1=await localizeImages(ast,{imageDir:imgDir,output:join(dir,'design.json'),manifestPath:manifest,fetchImpl});
    assert.equal(hits,4);
    const files=(await readdir(imgDir)).filter(f=>f.endsWith('.svg'));
    assert.equal(files.length,3,'14px and 20px proportional SVGs should merge while red and 0.45-opacity stay distinct');
    assert.equal(res1.ast.nodes[0].src,res1.ast.nodes[1].src);
    assert.match(res1.ast.nodes[0].src,/star-big/,'should keep the larger 20x20 SVG');
    assert.notEqual(res1.ast.nodes[1].src,res1.ast.nodes[2].src,'different color must not merge');
    assert.notEqual(res1.ast.nodes[1].src,res1.ast.nodes[3].src,'different opacity must not merge');

    // Second run must resume cleanly from manifest with 0 network fetches!
    const res2=await localizeImages(ast,{imageDir:imgDir,output:join(dir,'design.json'),manifestPath:manifest,fetchImpl});
    assert.equal(hits,4,'resume run must hit cache for merged entry with synced sha256');
    assert.equal(res2.ast.nodes[0].src,res2.ast.nodes[1].src);
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});

test('dedup prefers non-fallback filename over icon-image-<hash> when SHA-256 or same-size visual SVGs match',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'mb-name-pref-'));
  try {
    const imgDir=join(dir,'assets');
    const uGeneric='https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/gen1';
    const uNamed='https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/named1';
    const uClip='https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/clip1';
    const uClipNamed='https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/clipnamed1';
    const plain='<svg width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><circle cx="8" cy="8" r="6" fill="#1677ff"/></svg>';
    const wrapped='<svg width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><g clip-path="url(#clip0_1_2)"><circle cx="8" cy="8" r="6" fill="#ff5169"/></g><defs><clipPath id="clip0_1_2"><rect width="16" height="16"/></clipPath></defs></svg>';
    const bare='<svg width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><circle cx="8" cy="8" r="6" fill="#ff5169"/></svg>';
    const bodies=new Map([[uGeneric,plain],[uNamed,plain],[uClip,wrapped],[uClipNamed,bare]]);
    const fetchImpl=async(url)=>new Response(bodies.get(String(url)),{status:200,headers:{'content-type':'image/svg+xml'}});
    const ast={
      fileKey:'FILE123',templates:{},globalStyles:{},
      nodes:[
        {id:'1:1',tag:'SVG',name:'Vector 12',src:uGeneric},
        {id:'1:2',tag:'SVG',name:'search-button',src:uNamed},
        {id:'1:3',tag:'SVG',name:'Group 9',src:uClip},
        {id:'1:4',tag:'SVG',name:'alert-dot',src:uClipNamed},
      ]
    };
    const res=await localizeImages(ast,{imageDir:imgDir,output:join(dir,'design.json'),fetchImpl});
    assert.equal(res.ast.nodes[0].src,res.ast.nodes[1].src);
    assert.match(res.ast.nodes[0].src,/search-button/,'SHA-256 dedup must keep non-fallback filename');
    assert.equal(res.ast.nodes[2].src,res.ast.nodes[3].src);
    assert.match(res.ast.nodes[2].src,/alert-dot/,'same-size visual dedup must keep non-fallback filename');
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});

test('GENERIC and slugName filter official Figma/Sketch defaults without harming real icon names like Copy or Star',()=>{
  for(const def of ['Rectangle 1','Union (Stroke)','路径 (Stroke)','Rectangle Copy 2','椭圆形','编组备份 2','Combined Shape','Oval 3','Star 1','Line 2','Polygon 4','Mask group']) {
    assert.equal(GENERIC.test(def),true,`${def} should be treated as generic`);
  }
  for(const real of ['Copy','Copy 2','Copy Link','Star','Arrow','Line','Search Copy','Upload']) {
    assert.equal(GENERIC.test(real),false,`${real} must NOT be treated as generic`);
  }
  assert.equal(slugName('Icons/Copy'),'copy');
  assert.equal(slugName('Search/Union (Stroke)'),'search');
  assert.equal(slugName('Union (Stroke)'),'image');
  assert.equal(slugName('Star'),'star');
  assert.equal(slugName('Star 1'),'image');
});

test('normalizeSvgIds normalizes bgblur clip paths and filter effect result/in2 names',()=>{
  const mk=(nid)=>`<svg width="200" height="200" viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg"><foreignObject width="200" height="200"><div style="clip-path:url(#bgblur_0_${nid}_clip_path)"></div></foreignObject><g filter="url(#filter0_d_${nid})"><rect width="200" height="200" fill="#999"/></g><defs><filter id="filter0_d_${nid}"><feBlend mode="normal" in2="BackgroundImageFix" result="effect1_dropShadow_${nid}"/><feBlend mode="normal" in="SourceGraphic" in2="effect1_dropShadow_${nid}" result="shape"/></filter><clipPath id="bgblur_0_${nid}_clip_path"><rect width="200" height="200"/></clipPath></defs></svg>`;
  assert.equal(normalizeSvgIds(mk('2143_17512')),normalizeSvgIds(mk('2143_17871')));
});

test('findProportionalSvgDuplicates skips large illustrations (>128px) and prevents low-opacity false merges',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'mb-prop-guard-'));
  try {
    // 1) Large 576x604 SVGs differing only in a tiny badge must NOT be merged visually
    const bigA=join(dir,'card-aaaa.svg'),bigB=join(dir,'card-bbbb.svg');
    await writeFile(bigA,'<svg width="576" height="604" viewBox="0 0 576 604" xmlns="http://www.w3.org/2000/svg"><rect width="576" height="604" fill="#eee"/><rect x="500" y="20" width="8" height="8" fill="#f00"/></svg>');
    await writeFile(bigB,'<svg width="576" height="604" viewBox="0 0 576 604" xmlns="http://www.w3.org/2000/svg"><rect width="576" height="604" fill="#eee"/></svg>');
    // 2) Low-opacity (0.1) circle-plus vs circle-minus must NOT merge after max-alpha normalization
    const lowPlus=join(dir,'plus-1111.svg'),lowMinus=join(dir,'minus-2222.svg');
    await writeFile(lowPlus,'<svg width="20" height="20" viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg"><circle cx="10" cy="10" r="8" stroke="#000" stroke-opacity="0.1" stroke-width="2"/><path d="M6 10H14M10 6V14" stroke="#000" stroke-opacity="0.1" stroke-width="2"/></svg>');
    await writeFile(lowMinus,'<svg width="20" height="20" viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg"><circle cx="10" cy="10" r="8" stroke="#000" stroke-opacity="0.1" stroke-width="2"/><path d="M6 10H14" stroke="#000" stroke-opacity="0.1" stroke-width="2"/></svg>');
    const res=await findProportionalSvgDuplicates([bigA,bigB,lowPlus,lowMinus]);
    assert.equal(res.duplicates.size,0);
    assert.equal(res.renderedCache.size,4,'all SVGs including >128px remain cached for sheet rendering');
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});

test('localizeImages inherits semantic filename when larger proportional duplicate had a fallback name',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'mb-prop-rename-'));
  try {
    const svg16='<svg width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><path d="M4 6L8 10L12 6" stroke="#333" stroke-width="2" fill="none"/></svg>';
    const svg12='<svg width="12" height="12" viewBox="0 0 12 12" xmlns="http://www.w3.org/2000/svg"><path d="M3 4.5L6 7.5L9 4.5" stroke="#333" stroke-width="1.5" fill="none"/></svg>';
    const urlBig='https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/big-fallback-16';
    const urlSmall='https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/small-semantic-12';
    const fetchImpl=async(url)=>{
      const body=String(url)===urlBig?svg16:svg12;
      return new Response(body,{status:200,headers:{'content-type':'image/svg+xml'}});
    };
    const ast={
      nodes:[
        {id:'1:1',name:'Frame 1',tag:'IMAGE-SVG',src:urlBig},
        {id:'1:2',name:'chevron-downward',tag:'IMAGE-SVG',src:urlSmall},
      ],
      templates:{},globalStyles:{},
    };
    const imageDir=join(dir,'assets'),output=join(dir,'design.json'),manifestPath=join(dir,'manifest.json');
    const res=await localizeImages(ast,{imageDir,output,manifestPath,fetchImpl});
    const files=(await readdir(imageDir)).filter(f=>f.endsWith('.svg'));
    assert.equal(files.length,1);
    assert.match(files[0],/^icon-chevron-downward-[0-9a-f]{4}\.svg$/);
    const saved=await readFile(join(imageDir,files[0]),'utf8');
    assert.match(saved,/width="16"/,'keeps largest SVG content while inheriting semantic filename');
    assert.equal(res.ast.nodes[0].src,res.ast.nodes[1].src);
    const manifest=JSON.parse(await readFile(manifestPath,'utf8'));
    const mFiles=new Set(Object.values(manifest.assets).map(a=>a.file));
    assert.deepEqual([...mFiles],[files[0]]);
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});

test('findProportionalSvgDuplicates merges byte-identical inner SVGs differing only by <=1px viewBox rounding margin while rejecting small-icon shifts',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'mb-vb-round-'));
  try {
    const tri87=join(dir,'infocard-078a.svg'),tri86=join(dir,'infocard-180a.svg');
    const path='<path d="M0 43V0L43 43 0 86V43Z" fill="#F5F6F9"/>';
    await writeFile(tri87,`<svg width="43" height="87" viewBox="0 0 43 87" fill="none" xmlns="http://www.w3.org/2000/svg">\n${path}\n</svg>`);
    await writeFile(tri86,`<svg width="43" height="86" viewBox="0 0 43 86" fill="none" xmlns="http://www.w3.org/2000/svg">\n${path}\n</svg>`);
    // Small 16x16 vs 16x17 has aspect ratio diff 0.058 > 0.02 and must NOT merge
    const small16=join(dir,'dot-aaaa.svg'),small17=join(dir,'dot-bbbb.svg');
    await writeFile(small16,'<svg width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><circle cx="8" cy="8" r="6" fill="#333"/></svg>');
    await writeFile(small17,'<svg width="16" height="17" viewBox="0 0 16 17" xmlns="http://www.w3.org/2000/svg"><circle cx="8" cy="8" r="6" fill="#333"/></svg>');
    const res=await findProportionalSvgDuplicates([tri87,tri86,small16,small17]);
    assert.equal(res.duplicates.size,1);
    assert.equal(res.duplicates.get(tri87),tri86,'keeps tighter 43x86 box without spurious 1px margin');
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});
