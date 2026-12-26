import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {optimizeSvg,normalizeSvgIds} from '../src/svg-optimize.mjs';
import {localizeImages} from '../src/assets.mjs';
import {packAssetSheets} from '../src/asset-sheet.mjs';
import {decodePng,encodePng} from '../src/png-crop.mjs';

test('normalizeSvgIds normalizes Figma node-ID defs so identical SVGs hash identically',()=>{
  const a='<svg width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><g clip-path="url(#clip0_1_111)"><rect width="16" height="16" fill="url(#paint0_linear_1_111)"/></g><defs><linearGradient id="paint0_linear_1_111"><stop stop-color="#fff"/></linearGradient><clipPath id="clip0_1_111"><rect width="16" height="16"/></clipPath></defs></svg>';
  const b='<svg width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><g clip-path="url(#clip0_979_999)"><rect width="16" height="16" fill="url(#paint0_linear_979_999)"/></g><defs><linearGradient id="paint0_linear_979_999"><stop stop-color="#fff"/></linearGradient><clipPath id="clip0_979_999"><rect width="16" height="16"/></clipPath></defs></svg>';
  assert.equal(optimizeSvg(a),optimizeSvg(b));
  assert.match(optimizeSvg(a),/id="d0"/);
  assert.match(optimizeSvg(a),/url\(#d0\)/);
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
    await writeFile(svg1,'<svg width="24" height="24" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><circle cx="12" cy="12" r="10" fill="#fff"/></svg>');
    await writeFile(svg2,'<svg width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><rect x="2" y="2" width="12" height="12" fill="#1677ff"/></svg>');
    const rgb=Buffer.alloc(16*16*3,200);
    await writeFile(png1,encodePng(16,16,rgb,3));

    const outDir=join(dir,'out');
    const res=await packAssetSheets([svg1,svg2,png1],outDir);
    assert.equal(res.count,3);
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
