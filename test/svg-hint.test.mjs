import test from 'node:test';
import assert from 'node:assert/strict';
import {svgHint} from '../src/svg-hint.mjs';

const wrap=body=>Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 44 86" fill="none">${body}</svg>`);
const parse=body=>JSON.parse(svgHint(wrap(body)).slice(4));

test('guide keeps SVG coordinates, independent dimensions, fill and basic strokes',()=>{
  const d='M43.0039 86H0L43 43L0 0H43.0039V86Z';
  assert.deepEqual(parse(`<path fill='#0066FF' d="${d}"></path>`),{
    shape:'path',viewBox:'0 0 44 86',fill:'#0066FF',d
  });
  assert.deepEqual(parse('<rect width="43" height="86" stroke="black" stroke-width="1.5"/>'),{
    shape:'rect',viewBox:'0 0 44 86',width:'43',height:'86',fill:'none',stroke:'black','stroke-width':'1.5'
  });
  for(const shape of ['ellipse rx="2" ry="3"','circle r="4"','polygon points="0,0 12,1 3,3"',
    'line x2="44" y2="2"','polyline points="0,0 44,86"']){
    assert.equal(parse('<'+shape+' stroke="#abc"/>').shape,shape.split(' ')[0]);
  }
});

test('guide skips multi-element, transformed, linked, malformed and unsupported SVGs',()=>{
  for(const body of ['<circle r="2"/><circle r="3"/>','<g><path d="M0 0Z"/></g>',
    '<rect height="2"/>','<circle r="2" transform="scale(2)"/>','<circle r="2" style="fill:red"/>',
    '<path fill="url(#g)" d="M1 1"/>','<circle r="2" mask="url(#a)"/>','<path d="M1 1" d="M2 2"/>',
    '<path d="&entity;"/>','<path d="M1 1" onclick="a()"/>','<image href="data:image/png;base64,abc"/>',
    '<path d="M1 1"></rect>'])assert.equal(svgHint(wrap(body)),undefined,body);
  assert.equal(svgHint('<svg><circle r="3"/></svg>'),undefined);
});

test('the byte limit covers the entire suffix and never truncates a path',()=>{
  const shape=n=>wrap(`<path d="M0 0${'L1 1'.repeat(n)}Z"/>`);
  let n=1;
  while(svgHint(shape(n)))n++;
  assert.ok(n>1);
  const suffix=svgHint(shape(n-1));
  assert.ok(Buffer.byteLength(' '+suffix)<=160);
  assert.ok(suffix.includes('L1 1'.repeat(n-1)+'Z'));
  assert.equal(svgHint(shape(n)),undefined);
  assert.equal(svgHint(wrap(`<path d="M0 0${'L1 1'.repeat(n-1)}Z" stroke="black"/>`)),undefined);
});
