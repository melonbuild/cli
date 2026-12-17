import {appendFileSync} from 'node:fs';
import {cropPng} from '../src/png-crop.mjs';
const remaining=process.env.CLI_TEST_AFTER_TRIAL?0:9;
const token='mb_cli_'+'a'.repeat(43),ast={name:'Fixture',fileKey:'Abc123',nodes:[{tag:'img',src:'https://s3-alpha.figma.com/icon.svg?a=1&b=2'}],templates:{}};
const frame=(id,x)=>({id,tag:'FRAME',name:'Frame '+id,width:400,height:800,canvasXY:{x,y:0},children:[
 {t:'C1',args:{src1:'https://s3-alpha.figma.com/icon.svg?a=1&b=2'}},
]});
const designFixture={name:'Board',fileKey:'Abc123',nodes:[{id:'0:1',tag:'CANVAS',children:[
 frame('1:1',0),frame('1:2',400),{tag:'TEXT',text:'原稿注释'}
]}],templates:{C1:{body:{tag:'IMAGE-SVG',src:{$param:'src1'},fills:'F1'}}},globalStyles:{
 F1:{extends:'F0'},F0:{backgroundImage:'url(https://s3-alpha.figma.com/background.svg)'}
},connectors:[{from:'1:1/0',to:'1:2',label:'打开'}]};
const previewPng=()=>cropPng({width:8,height:8,channels:4,data:Buffer.alloc(8*8*4,255)},0,0,8,8);
globalThis.fetch=async(input,options)=>{
 const url=new URL(input);if(process.env.CLI_TEST_LOG)appendFileSync(process.env.CLI_TEST_LOG,url.origin+url.pathname+'\n');
 if(url.origin==='https://s3-alpha.figma.com'){
  if(options.headers?.authorization)throw new Error('Credential leaked to CDN');
  if(url.pathname.startsWith('/preview-'))return new Response(previewPng(),{headers:{'content-type':'image/png'}});
  return new Response(process.env.CLI_TEST_PREPARE?'<svg viewBox="0 0 44 86"><path fill="#0066FF" d="M43 86H0L43 43L0 0H43Z"/></svg>':'<svg/>',{headers:{'content-type':'image/svg+xml'}});
 }
 if(url.origin!=='https://api.melonbuild.com')throw new Error('Unexpected host');
 if(url.pathname==='/api/cli/auth/start')return Response.json({deviceCode:'d'.repeat(43),userCode:'ABCD123456',verificationUri:'https://www.melonbuild.com/api/cli/authorize',expiresIn:600,interval:5,...(process.env.CLI_TEST_DEVICE_NAME?{deviceNamesSupported:true}:{})});
 if(url.pathname==='/api/cli/auth/token'){
  const body=JSON.parse(options.body),expected=process.env.CLI_TEST_DEVICE_NAME;
  if(expected?(body.deviceName!==expected||options.headers.authorization!=='Bearer '+token):body.deviceName!==undefined)
   return Response.json({error:{message:'Unexpected device name or previous credential.'}},{status:400});
  return Response.json({status:'approved',token,expiresAt:new Date(Date.now()+86400000).toISOString()});
 }
 if(options.headers.authorization!=='Bearer '+token)throw new Error('Missing platform credential');
 if(url.pathname.endsWith('/account'))return Response.json({actor:{displayName:'Fixture User',tier:'free'},freeQuota:{remaining,limit:10},freeAstMaxBytes:remaining?100000:30000,afterTrialAstMaxBytes:30000,subscriptionUrl:'https://www.melonbuild.com/subscribe'});
 if(url.pathname.endsWith('/logout')){const body=JSON.parse(options.body);if(body.all!==undefined&&body.all!==true)throw new Error('Invalid revocation request');return Response.json({ok:true});}
 if(url.pathname.endsWith('/previews')){
  const {items}=JSON.parse(options.body);
  if(process.env.CLI_TEST_PREVIEW_BODY)appendFileSync(process.env.CLI_TEST_PREVIEW_BODY,JSON.stringify(items)+'\n');
  const images=Object.fromEntries(items.map(({id})=>[id,process.env.CLI_TEST_PREVIEW_MISSING===id?null:'https://s3-alpha.figma.com/preview-'+id+'.png']));
  return Response.json({images});
 }
 if(url.pathname.endsWith('/conversions')){
  if(process.env.CLI_TEST_BODY)appendFileSync(process.env.CLI_TEST_BODY,String(options.body)+'\n');
  if(process.env.CLI_TEST_LIMIT){
   const member=process.env.CLI_TEST_LIMIT==='member';
   const limit={kind:'nodes',max:member?50000:6000,actual:member?50001:6001,atLeast:true};
   const message=member?'当前会员账号最多 50,000 个节点；已读取至少 50,001 个节点，请缩小选择范围。':'当前免费账号最多 6,000 个节点；已读取至少 6,001 个节点，本次不扣免费次数。\n订阅：https://www.melonbuild.com/subscribe';
   return Response.json({requestId:'limit-request',error:{code:'DESIGN_TOO_LARGE',message,limit,...(member?{}:{subscriptionUrl:'https://www.melonbuild.com/subscribe'})}},{status:413});
  }

  if(process.env.CLI_TEST_QUOTA)return Response.json({error:{code:'FREE_QUOTA_EXHAUSTED',message:'免费次数已用完'}},{status:403});
  const body=JSON.parse(options.body);if(process.env.CLI_TEST_DEV&&body.clientMode!=='dev')throw new Error('Missing dev mode');if(body.format!=='json')throw new Error('Must request compact JSON');
  if(process.env.CLI_TEST_PREPARE){
   const data=body.url.includes('node-id=1-1')?{...designFixture,nodes:[frame('1:1',0)]}:designFixture;
   return Response.json({ast:JSON.stringify(body.forceRefresh?{...data,name:'Updated'}:data),astVersion:'1'});
  }
  return Response.json({ast:JSON.stringify(ast),astVersion:'1',astJsonBytes:Buffer.byteLength(JSON.stringify(ast)),summary:'{"nodes":[]}',...(body.outputs?.[0]==='html'?{html:'<!doctype html><html><head><style>.bg{background-image:url(https://s3-alpha.figma.com/bg.svg?x=1)}</style></head><body><img src="https://s3-alpha.figma.com/icon.svg?a=1&amp;b=2"><p>https://www.figma.com/design/Abc123</p></body></html>',report:{fonts:['Inter'],warnings:[]}}:{}),freeQuota:{remaining:process.env.CLI_TEST_AFTER_TRIAL?0:8,limit:10}});
 }
 throw new Error('Unexpected path '+url.pathname);
};
