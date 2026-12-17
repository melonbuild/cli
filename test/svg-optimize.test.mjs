import test from 'node:test';
import assert from 'node:assert/strict';
import {cleanPathD,optimizeSvg} from '../src/svg-optimize.mjs';

test('cleanPathD rounds floats safely without corrupting packed SVG path syntax',()=>{
  assert.equal(cleanPathD('M1 2c0-0.001 1 2 3 4'),'M1 2c0 0 1 2 3 4');
  assert.equal(cleanPathD('M0 0A5 5 0 0110 10'),'M0 0A5 5 0 0 1 10 10');
  assert.equal(cleanPathD('M0 0a5 5 0 01-10-10'),'M0 0a5 5 0 0 1 -10 -10');
  assert.equal(cleanPathD('M0 0L.5.001'),'M0 0L0.5 0');
  assert.equal(cleanPathD('M0 0L1.2.3'),'M0 0L1.2 0.3');
  assert.equal(cleanPathD('M1e-5 2.3456L12.000001 -0.0004Z'),'M0 2.35L12 0Z');
  assert.equal(cleanPathD('M 0 0 10.126 20.999'),'M0 0 10.13 21');
});

test('cleanPathD fails safe and preserves malformed paths untouched',()=>{
  assert.equal(cleanPathD('M0 0L10'),'M0 0L10');
  assert.equal(cleanPathD('M0 0 X 10 10'),'M0 0 X 10 10');
  assert.equal(cleanPathD('L10 10'),'L10 10');
  assert.equal(cleanPathD('M0 0A5 5 0 2110 10'),'M0 0A5 5 0 2110 10');
});

test('optimizeSvg rounds geometry attributes on normal viewBox SVGs and skips risky ones',()=>{
  const raw='<svg viewBox="0 0 24.00000 24.00000" width="100%" xmlns="http://www.w3.org/2000/svg">'
    +'<path d="M1.23456 2.9999A5 5 0 0110.555 10.444Z" fill="#000"/>'
    +'<rect x="0.0001" y="1.555" width="12px" height="8.126" rx="2.004"/>'
    +'<polygon points="0.001,1.999 10.1234,20.5678"/>'
    +'</svg>';
  const out=optimizeSvg(raw);
  assert.match(out,/viewBox="0 0 24 24"/);
  assert.match(out,/width="100%"/);
  assert.match(out,/d="M1\.23 3A5 5 0 0 1 10\.56 10\.44Z"/);
  assert.match(out,/x="0" y="1\.56" width="12px" height="8\.13" rx="2"/);
  assert.match(out,/points="0 2 10\.12 20\.57"/);

  const tiny='<svg viewBox="0 0 1 1"><path d="M0.1234 0.5678L0.9876 0.4321"/></svg>';
  assert.equal(optimizeSvg(tiny),tiny);

  const obb='<svg viewBox="0 0 24 24"><clipPath clipPathUnits="objectBoundingBox"><path d="M0.1234 0.5678L1 1"/></clipPath></svg>';
  assert.equal(optimizeSvg(obb),obb);

  const nested='<svg viewBox="0 0 24 24"><svg viewBox="0 0 1 1"><path d="M0.1234 0.5678L1 1"/></svg></svg>';
  assert.equal(optimizeSvg(nested),nested);
});
