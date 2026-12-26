#!/usr/bin/env node
import {parseArgs} from 'node:util';
import {readFile,readdir,realpath} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {hostname} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {CliError,createApi,apiOrigin,browserOrigin,DEFAULT_ORIGIN,WEBSITE_ORIGIN} from './api.mjs';
import {configDirectory,loadCredential,saveCredential,clearCredential,atomicWrite,preflight} from './storage.mjs';
import {localizeImages,imageLinks,localizeHtmlImages,htmlImageLinks} from './assets.mjs';
import {preview} from './preview.mjs';
import {packPreviewSheets} from './png-sheet.mjs';
import {packAssetSheets} from './asset-sheet.mjs';
import {prepareDesign,parseFrameIds} from './prepare.mjs';
const version=typeof MELONBUILD_VERSION==='undefined'?'0.1.0-dev':MELONBUILD_VERSION;
const controller=new AbortController();
process.once('SIGINT',()=>controller.abort());process.once('SIGTERM',()=>controller.abort());
let machine=false;
const help=`MelonBuild CLI ${version}

用法：
  melonbuild login [--no-browser] [--device-name <name>]
  melonbuild whoami [--json]
  melonbuild logout [--all]
  melonbuild node-ast <Figma链接> --output ast.json --image-dir ./public/images
  melonbuild node-ast <fileKey> <nodeId> [选项]
  melonbuild node-summary <Figma链接> --output summary.json
  melonbuild node-html <Figma链接> --output page.html --image-dir ./images
  melonbuild download-images <ast.remote.json> --image-dir ./images --output ast.json
  melonbuild prepare <Figma链接> [--frames 1:608,1:3380 | --all] [--image-dir ./public/images]
  melonbuild preview <ast.json> [节点ID…] [--dir ./preview] [--scale 1]
  melonbuild asset-sheet <素材目录> [--dir <输出目录>]

选项：
  -o, --output <file>          保存结果；省略时正文写 stdout
  --format json               固定保存紧凑 JSON（可省略）
  --image-dir <directory>     在本机下载 AST / HTML 引用的图片并改写路径
  --image-source remote|local 未指定目录时默认保留远端链接
  --reuse exact|none|params|slots|components
  -q, --quiet                 不逐张打印图片下载进度，只输出汇总
  --image-scale 1|2|3|4|auto  含照片的整组图片按 PNG 渲染的倍率；auto（默认）按屏幕宽度自动选
  --reuse-meta --with-ids --no-styles
  --semantic-enhancement         实验功能，用于 AST（node-ast / prepare），调用决策模型标注 UI 组件与图标
  --force-refresh            重新生成；试用期间，AST 超过 30 KB 的设计成功后扣一次

prepare：先取设计总览和帧目录；--frames 只准备选中帧图和素材，--all 准备整稿。
  --guide                    为选中帧生成本地开发指南和逐帧详情，完整结果见 index
  --dir <directory> --scale <0.25-1>          指定本地缓存目录（默认使用项目对应的系统缓存）
  --image-dir <directory>    将素材下载到项目指定目录；省略时保存在缓存中
  --force-refresh            更新设计 AST，并使用与其对应的预览缓存

preview：省略节点 ID 时保存画布总览 overview.png 和各帧截图。指定节点 ID 时按批渲染，支持实例内部节点 ID（如 'I12:34;56:78'）。不计次数。
  --dir <directory> --scale <0.25-1>

node-html：生成高还原度的结构化静态 HTML（样式内联，单个文件）。
不加 --image-dir 时保留 Figma 临时图片链接，链接过期后图片无法显示。
  --overwrite                允许覆盖指定输出文件
  --json                     账号信息/错误使用 JSON
  --no-browser               登录时手动打开授权链接
  --device-name <name>       账户页显示的设备名称，默认使用本机名称
  --version, --help

免费版：AST 不超过 30 KB 的设计不限次数，可获取 AST 或生成 HTML（按紧凑 JSON 计，含图片链接）。
大设计稿体验：与网站共用累计 10 次，不限 AST 大小；只有 AST 超过 30 KB 的设计才扣次数。
node-html 同样按这份设计的 AST 体积计限。
图片二进制由本机下载，不计入 AST 大小。
图片作为资源引用；类型、字节数和 SVG 内嵌图片标记见下载清单。
请用图像工具查看图片，避免把 SVG 源码或 base64 读入模型上下文。
有效服务端结果缓存命中不扣次数；补下载图片不调用 AST 接口。
node-summary 设计摘要不限次数，不占试用额度。
订阅：${WEBSITE_ORIGIN}/subscribe
`;
function openBrowser(url) {
  const command=process.platform==='darwin'?['open',[url]]:process.platform==='win32'?['rundll32.exe',['url.dll,FileProtocolHandler',url]]:['xdg-open',[url]];
  const child=spawn(command[0],command[1],{stdio:'ignore',detached:true});
  child.on('error',()=>console.error('无法自动打开浏览器，请手动打开上方链接。'));child.unref();
}
function target(positionals) {
  if(positionals.length===1&&positionals[0].startsWith('https://')) {
    const url=new URL(positionals[0]);
    if(url.protocol!=='https:'||!['www.figma.com','figma.com'].includes(url.hostname)||url.port||url.username||url.password||
      !/^\/(design|file|proto)\/[a-zA-Z0-9]{5,128}(\/[^/]*)?\/?$/.test(url.pathname)||url.searchParams.getAll('node-id').length!==1||!/^\d{1,20}[:-]\d{1,20}$/.test(url.searchParams.get('node-id')||''))
      throw new CliError('INVALID_URL','请提供包含单个 node-id 的 Figma 设计链接；该目标可包含多个页面。');
    return url.href;
  }
  if(positionals.length===2&&/^[a-zA-Z0-9]{5,128}$/.test(positionals[0])&&/^\d{1,20}[:-]\d{1,20}$/.test(positionals[1]))
    return 'https://www.figma.com/design/'+positionals[0]+'?node-id='+positionals[1].replace(':','-');
  throw new CliError('INVALID_TARGET','请提供 Figma 链接，或 fileKey 和 nodeId。');
}
function conversionAst(result) {
  if(result.astVersion!=='1')throw new CliError('AST_VERSION_UNSUPPORTED','AST 格式已更新，请升级 @melonbuild/cli（npm i -g @melonbuild/cli）。');
  return validateAst(JSON.parse(result.ast));
}
function validateAst(ast) {
  if(!ast||typeof ast!=='object'||!Array.isArray(ast.nodes)||!ast.templates||typeof ast.templates!=='object'||Array.isArray(ast.templates))
    throw new CliError('INVALID_AST','需要完整的 MelonBuild JSON AST（包含 nodes 和 templates）。');
  return ast;
}
async function main() {
  const {values:flags,positionals}=parseArgs({allowPositionals:true,options:{
    help:{type:'boolean',short:'h'},version:{type:'boolean',short:'v'},json:{type:'boolean'},output:{type:'string',short:'o'},format:{type:'string'},
    'image-dir':{type:'string'},'image-source':{type:'string'},reuse:{type:'string'},'reuse-meta':{type:'boolean'},'semantic-enhancement':{type:'boolean'},
    'with-ids':{type:'boolean'},'image-scale':{type:'string'},quiet:{type:'boolean',short:'q'},'no-styles':{type:'boolean'},'force-refresh':{type:'boolean'},overwrite:{type:'boolean'},'no-browser':{type:'boolean'},'device-name':{type:'string'},all:{type:'boolean'},guide:{type:'boolean'},dev:{type:'boolean'},dir:{type:'string'},scale:{type:'string'},frames:{type:'string'},
  }});
  machine=!!flags.json;
  if(flags.version){console.log(version);return;}
  const command=positionals.shift();if(flags.help||!command){console.log(help);return;}
  if(!['login','logout','whoami','node-ast','node-summary','node-html','download-images','preview','prepare','asset-sheet'].includes(command))throw new CliError('UNKNOWN_COMMAND','未知命令：'+command+'。使用 --help 查看帮助。');
  if(flags.all&&!['logout','prepare'].includes(command))throw new CliError('INVALID_OPTIONS','--all 仅用于 logout 或 prepare。');
  if(flags.guide&&command!=='prepare')throw new CliError('INVALID_OPTIONS','--guide 仅用于 prepare。');
  if(flags.frames!==undefined&&command!=='prepare')throw new CliError('INVALID_OPTIONS','--frames 仅用于 prepare。');
  if(command==='prepare'&&flags.all&&flags.frames!==undefined)throw new CliError('INVALID_OPTIONS','--all 和 --frames 只能选一个。');
  const frameIds=command==='prepare'?parseFrameIds(flags.frames):[];
  if(flags['device-name']!==undefined&&command!=='login')throw new CliError('INVALID_OPTIONS','--device-name 仅用于 login。');
  const output=flags.output?resolve(flags.output):undefined,format=flags.format??'json';
  const imageDir=flags['image-dir'];
  if(format!=='json')throw new CliError('INVALID_FORMAT','对外 CLI 固定输出紧凑 JSON。');
  if(command==='node-summary'&&(format!=='json'||imageDir))throw new CliError('INVALID_OPTIONS','摘要输出 JSON，图片请通过 node-ast 获取。');
  if(flags.reuse&&!['none','exact','params','slots','components'].includes(flags.reuse))throw new CliError('INVALID_REUSE','不支持该复用模式。');
  if(flags['semantic-enhancement']&&!['node-ast','prepare'].includes(command))throw new CliError('INVALID_OPTIONS','--semantic-enhancement 仅用于 AST 输出（node-ast / prepare）。');
  if(flags['image-scale']!==undefined&&!['1','2','3','4','auto'].includes(flags['image-scale']))throw new CliError('INVALID_OPTIONS','--image-scale 只接受 1、2、3、4 或 auto。');
  if(flags['image-scale']!==undefined&&command!=='node-ast')throw new CliError('INVALID_OPTIONS','--image-scale 仅用于 node-ast。');
  if(flags['image-source']&&!['remote','local'].includes(flags['image-source']))throw new CliError('INVALID_OPTIONS','--image-source 支持 remote 或 local。');
  if(flags['image-source']==='local'&&!imageDir)throw new CliError('IMAGE_DIR_REQUIRED','本地图片需要指定 --image-dir。');
  if(flags['image-source']==='remote'&&imageDir)throw new CliError('INVALID_OPTIONS','已指定下载目录，请移除 --image-source remote。');
  if(['node-ast','node-summary','node-html','download-images'].includes(command)&&output)await preflight(output,flags.overwrite);
  const directory=flags.dev?join(configDirectory(),'dev'):configDirectory();
  if(command==='asset-sheet') {
    if(positionals.length!==1)throw new CliError('INVALID_OPTIONS','用法：asset-sheet <素材目录> [--dir <输出目录>]。');
    const srcDir=resolve(positionals[0]);
    const outDir=flags.dir?resolve(flags.dir):srcDir;
    let entries;
    try{entries=await readdir(srcDir,{withFileTypes:true});}
    catch(e){if(e?.code==='ENOENT'||e?.code==='ENOTDIR')throw new CliError('INVALID_OPTIONS','素材目录不存在或不是目录：'+srcDir);throw e;}
    const files=entries.filter(e=>e.isFile()&&!/^assets-sheet(?:-\d+)?\.png$/i.test(e.name)).map(e=>join(srcDir,e.name));
    const res=await packAssetSheets(files,outDir);
    if(machine)console.log(JSON.stringify(res));
    else if(!res.count)console.log('目录中没有可拼版的 SVG/图片素材：'+srcDir);
    else {
      for(const s of res.sheets)console.log(s);
      console.log('索引表：'+res.indexFile+'（共 '+res.count+' 个素材）');
    }
    return;
  }
  if(command==='download-images') {
    if(positionals.length!==1||!imageDir)throw new CliError('INVALID_OPTIONS','用法：download-images <ast.remote.json> --image-dir <目录> [--output <文件>]。');
    const source=resolve(positionals[0]);
    if(source===output)throw new CliError('INVALID_OPTIONS','请使用不同的输出路径，保留远端 JSON 供后续重试。');
    const ast=validateAst(JSON.parse(await readFile(source,'utf8')));
    await writeAst(ast,{output,format,imageDir,overwrite:flags.overwrite,source,quiet:!!flags.quiet});return;
  }
  if(command==='preview') {
    if(positionals.length<1)throw new CliError('INVALID_OPTIONS','用法：preview <ast.json> [节点ID…] [--dir <目录>] [--scale 1]。');
    if(flags.scale!==undefined){
      const s=Number(flags.scale);
      if(!Number.isFinite(s)||s<0.25||s>1)throw new CliError('INVALID_OPTIONS','--scale 是 0.25–1 之间的倍率（默认 1，原尺寸）。');
    }
  }
  const saved=command==='login'?await loadCredential(directory).catch(()=>null):await loadCredential(directory);
  const origin=apiOrigin(process.env.MELONBUILD_API_URL??(command==='login'?DEFAULT_ORIGIN:saved?.origin??DEFAULT_ORIGIN));
  if(command==='login') {
    if(positionals.length)throw new CliError('INVALID_OPTIONS','login 不接受位置参数。');
    const custom=flags['device-name']?.trim();
    const deviceControls=/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u;
    if(custom!==undefined&&(!custom||[...custom].length>64||deviceControls.test(custom)))
      throw new CliError('INVALID_OPTIONS','设备名称须为 1–64 个字符，且不能包含控制字符。');
    const systemName=hostname().split('.')[0].replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu,'').trim();
    const deviceName=custom??([...systemName].slice(0,64).join('')||'CLI');
    const api=createApi(origin,{signal:controller.signal});
    const codeVerifier=randomBytes(32).toString('base64url'),codeChallenge=createHash('sha256').update(codeVerifier).digest('base64url');
    const pending=await api('/api/cli/auth/start',{codeChallenge},{timeoutMs:30000});
    const verification=new URL(pending.verificationUri);
    if(verification.origin!==browserOrigin(origin)||verification.username||verification.password||verification.pathname!=='/api/cli/authorize'||!/^[A-F0-9]{10}$/.test(pending.userCode)||!/^[A-Za-z0-9_-]{43}$/.test(pending.deviceCode))throw new CliError('INVALID_RESPONSE','服务返回的登录信息无效。');
    const named=pending.deviceNamesSupported===true;
    if(custom!==undefined&&!named)throw new CliError('CLI_DEVICE_NAMES_UNAVAILABLE','此服务暂不支持设置 CLI 设备名称。');
    const priorToken=named&&saved?.origin===origin&&/^mb_cli_[A-Za-z0-9_-]{43}$/.test(saved.token)&&Date.parse(saved.expiresAt)>Date.now()
      ?saved.token:undefined;
    const exchangeApi=priorToken?createApi(origin,{token:priorToken,signal:controller.signal}):api;
    verification.hash=new URLSearchParams({code:pending.userCode,...(flags.dev?{clientMode:'dev'}:{})}).toString();
    console.error('请打开：'+verification.href+'\n终端登录码：'+pending.userCode+'\n核对浏览器登录码后确认。');
    if(!flags['no-browser'])openBrowser(verification.href);
    const deadline=Date.now()+Math.min(600,Number(pending.expiresIn)||600)*1000;let interval=5;
    while(Date.now()<deadline) {
      await delay(interval*1000,undefined,{signal:controller.signal});
      let result;
      try{result=await exchangeApi('/api/cli/auth/token',{deviceCode:pending.deviceCode,codeVerifier,...(named?{deviceName}:{})},{timeoutMs:30000});}
      catch(e){if(e.code==='NETWORK_ERROR'){console.error('连接中断，继续等待登录结果……');continue;}throw e;}
      if(result.status==='pending'||result.status==='slow_down'){interval=Math.max(5,Math.min(30,Number(result.interval)||5));continue;}
      if(result.status!=='approved'||!/^mb_cli_[A-Za-z0-9_-]{43}$/.test(result.token))throw new CliError('INVALID_RESPONSE','登录结果无效。');
      await saveCredential(directory,{origin,token:result.token,expiresAt:result.expiresAt});
      console.error('登录成功。运行 melonbuild whoami 查看账号和剩余次数。');return;
    }
    throw new CliError('CLI_LOGIN_EXPIRED','登录等待已超时，请重新运行 melonbuild login。');
  }
  if(saved&&saved.origin!==origin)throw new CliError('API_ORIGIN_MISMATCH','当前登录属于其他服务地址，请先使用新地址运行 melonbuild login。');
  if(command==='logout'&&!saved){if(flags.all)throw new CliError('CLI_LOGIN_REQUIRED','撤销全部 CLI 凭据需要先运行 melonbuild login。');console.error('当前未登录。');return;}
  const hasCredential=saved&&/^mb_cli_[A-Za-z0-9_-]{43}$/.test(saved.token)&&Date.parse(saved.expiresAt)>Date.now();
  const api=createApi(origin,{token:saved?.token,signal:controller.signal});
  const requireLogin=()=>{if(!hasCredential)throw new CliError('CLI_LOGIN_REQUIRED','请先运行 melonbuild login。');};
  if(command==='prepare') {
    const url=target(positionals),clientMode=flags.dev?'dev':undefined;
    const request=async (...args)=>{requireLogin();return api(...args);};
    const summary=await prepareDesign({
      url,ids:frameIds,all:!!flags.all,guide:flags.guide,dir:flags.dir,imageDir,forceRefresh:!!flags['force-refresh'],semanticEnhancement:!!flags['semantic-enhancement'],clientMode,origin,
      api:request,signal:controller.signal,fetchAst:async()=>{
        const result=await request('/api/cli/v1/conversions',{
          url,outputs:['ast'],format:'json',reuse:'components',includeStyles:true,reuseMeta:false,withIds:false,
          ...(clientMode?{clientMode}:{}),...(flags['force-refresh']?{forceRefresh:true}:{}),...(flags['semantic-enhancement']?{semanticEnhancement:true}:{})
        });
        return conversionAst(result);
      }
    });
    const {index,ast,overview,guide,imageDir:assets,assetSheets,assetSheetIndex,failed}=summary;
    console.log(JSON.stringify(guide?{index,ast,overview,guide,imageDir:assets,...(assetSheets?{assetSheets,assetSheetIndex}:{}),failed}:summary));
    if(summary.failed.length) {
      for(const failure of summary.failed)console.error('['+failure.code+'] '+failure.message);
      process.exitCode=summary.failed.some(failure=>failure.code==='CLI_LOGIN_REQUIRED')?2:4;
    }
    return;
  }
  if(command!=='logout')requireLogin();
  if(command==='logout') {
    try{await api('/api/cli/v1/logout',flags.all?{all:true}:{});}catch(e){if(flags.all||e.code!=='CLI_LOGIN_REQUIRED')throw e;}
    await clearCredential(directory);console.error(flags.all?'已退出，当前账号的全部 CLI 登录凭据已撤销。':'已退出，此设备的登录凭据已撤销。');return;
  }
  if(command==='preview') {
    const astFile=resolve(positionals[0]);
    const ast=validateAst(JSON.parse(await readFile(astFile,'utf8')));
    const outDir=flags.dir??join(await realpath(astFile).catch(()=>astFile),'..','..','preview');
    const scale=flags.scale===undefined?1:Number(flags.scale);
    const {saved:files,failed}=await preview(api,ast,positionals.slice(1),{dir:outDir,scale,quiet:!!flags.quiet,signal:controller.signal,...(flags.dev?{clientMode:'dev'}:{})});
    const {sheets,packedFiles}=await packPreviewSheets(files,outDir);
    if(machine) {
      console.log(JSON.stringify({saved:files,failed,...(sheets.length?{sheets}:{})}));
    } else {
      for(const f of files) {
        if(!packedFiles.has(f))console.log(f);
      }
      for(const [i,s] of sheets.entries()) {
        console.log(`${s.path}  [拼版 ${i+1}，含 ${s.ids.length} 张小图，从左到右、上到下：${s.ids.join(', ')}；各单图仍保留在同目录]`);
      }
    }
    if(failed.length){console.error('未能渲染：'+failed.join(' ')+'（可能是空白或不可见的节点）');process.exitCode=4;}
    return;
  }
  if(command==='whoami') {
    const data=await api('/api/cli/v1/account');
    if(machine)console.log(JSON.stringify(data));
    else console.log('账号：'+(data.actor.displayName||data.actor.userId)+'\n权限：'+data.actor.tier+'\n'+(data.freeQuota?'累计免费次数：'+data.freeQuota.remaining+' / '+data.freeQuota.limit+'\n'+(data.freeQuota.remaining>0?'大设计稿体验不限 AST 大小；AST 不超过 30 KB 的设计不扣次数（node-html 同样适用）':'试用已用完，AST 不超过 30 KB 的设计仍可免费获取 AST 或生成 HTML'):'会员账号')+'\n订阅：'+data.subscriptionUrl);
    return;
  }
  const url=target(positionals);
  const body={url,outputs:[command==='node-ast'?'ast':command==='node-html'?'html':'summary'],format:'json',...(flags.dev?{clientMode:'dev'}:{}),...(flags['force-refresh']?{forceRefresh:true}:{})};
  if(command==='node-ast')Object.assign(body,{reuse:flags.reuse??'exact',includeStyles:!flags['no-styles'],reuseMeta:!!flags['reuse-meta'],withIds:!!flags['with-ids'],...(flags['image-scale']&&flags['image-scale']!=='auto'?{imageScale:Number(flags['image-scale'])}:{})});
  if(flags['semantic-enhancement'])body.semanticEnhancement=true;
  // Check local destinations before requesting a potentially chargeable generation.
  let source;
  if(command==='node-ast'&&imageDir) {
    source=output?output+'.remote.json':join(resolve(imageDir),'melonbuild.remote.json');
    await preflight(source,flags.overwrite);await preflight(join(resolve(imageDir),'.melonbuild-write-check'),true);
  }
  if(command==='node-html'&&imageDir)await preflight(join(resolve(imageDir),'.melonbuild-write-check'),true);
  console.error('正在'+(command==='node-ast'?'获取 AST':command==='node-html'?'生成静态 HTML':'获取摘要')+'……');
  const result=await api('/api/cli/v1/conversions',body);
  if(command==='node-ast') {
    const ast=conversionAst(result);
    if(source)await atomicWrite(source,JSON.stringify(ast),{overwrite:!!flags.overwrite,privateFile:true});
    await writeAst(ast,{output,format,imageDir,overwrite:flags.overwrite,source,quiet:!!flags.quiet});
  }else if(command==='node-html') {
    if(typeof result.html!=='string')throw new CliError('INVALID_RESPONSE','服务未返回 HTML。');
    await writeHtml(result.html,{output,imageDir,overwrite:flags.overwrite,quiet:!!flags.quiet});
    for(const warning of result.report?.warnings??[])console.error('提示：'+warning);
    if(result.report?.fonts?.length)console.error('页面使用的字体：'+result.report.fonts.join('、')+'。本机未安装时会用相近字体显示。');
  }else {
    if(typeof result.summary!=='string')throw new CliError('INVALID_RESPONSE','服务未返回摘要。');
    await emit(JSON.stringify(JSON.parse(result.summary)),output,flags.overwrite);
  }
  if(result.freeQuota) {
    console.error('累计免费次数剩余：'+result.freeQuota.remaining+' / '+result.freeQuota.limit);
    if(result.freeQuota.remaining===0)console.error('免费试用已用完，后续 AST 不超过 30 KB 的设计仍可免费获取 AST 或生成 HTML。');
  }
  if(result.cache?.hit)console.error('服务端结果缓存命中，本次不扣次数。');
}
async function emit(content,output,overwrite) {
  if(output){await atomicWrite(output,content,{overwrite:!!overwrite});console.error('已保存：'+output);}
  else await new Promise((resolve,reject)=>process.stdout.write(content,e=>e?reject(e):resolve()));
}
async function writeHtml(html,{output,imageDir,overwrite,quiet}) {
  let local;
  if(imageDir) {
    console.error('在本机下载 '+htmlImageLinks(html).length+' 张去重图片……');
    local=await localizeHtmlImages(html,{imageDir,output,signal:controller.signal,
      onProgress:info=>{if(info.ok&&!quiet)console.error((info.restored?'已复用：':'已下载：')+info.file);}});
    html=local.html;
    console.error('图片已保存：'+new Set(Object.values(local.assets).map(asset=>asset.file)).size+' 个文件。');
  }else if(htmlImageLinks(html).length)console.error('图片使用 Figma 临时链接，过期后无法显示；加 --image-dir 可下载到本地。');
  await emit(html,output,overwrite);
  if(local?.failed.length) {
    console.error('图片下载失败 '+local.failed.length+' 张；失败项保留远端链接。详情：'+local.manifestPath+'\n重新运行同一命令即可补下载，已下载的图片会复用；服务端结果缓存命中时不扣次数。');
    process.exitCode=4;
  }
}
async function writeAst(ast,{output,format,imageDir,overwrite,source,quiet}) {
  let local;
  if(imageDir) {
    console.error('在本机下载 '+imageLinks(ast).length+' 张去重图片……');
    local=await localizeImages(ast,{imageDir,output,manifestPath:source?source+'.assets.json':undefined,signal:controller.signal,
      onProgress:info=>{if(info.ok&&!quiet)console.error((info.restored?'已复用：':'已下载：')+info.file);}});
    ast=local.ast;
    // 命名、去重、补全不完整 SVG 都是下载的内部处理，结果就是可直接使用的文件，不打扰调用方
    console.error('图片已保存：'+new Set(Object.values(local.assets).map(asset=>asset.file)).size+' 个文件。');
    const embedded=Object.values(local.assets).filter(asset=>asset.containsEmbeddedImages).length;
    if(embedded)console.error(embedded+' 个 SVG 含内嵌图片，详情见 '+local.manifestPath+'。请通过图像工具查看，避免将 SVG 源码读入上下文。');
  }
  await emit(JSON.stringify(ast),output,overwrite);
  if(local?.failed.length) {
    console.error('图片下载失败 '+local.failed.length+' 张；失败项保留远端链接。原始 AST：'+source+'\n详情：'+local.manifestPath+'\n使用 download-images 对原始 JSON 补下载，不会重新生成 AST 或扣次数。');
    process.exitCode=4;
  }
}
main().catch(error=>{
  const canceled=controller.signal.aborted;
  const code=canceled?'CANCELED':error.code||'CLI_ERROR',message=canceled?'操作已取消。':error.message;
  const details={code,message,...(error.requestId?{requestId:error.requestId}:{}),...(error.retryAfter?{retryAfter:error.retryAfter}:{}),
    ...(error.limit?{limit:error.limit}:{}),...(error.subscriptionUrl?{subscriptionUrl:error.subscriptionUrl}:['FREE_QUOTA_EXHAUSTED','FREE_AST_TOO_LARGE'].includes(code)?{subscriptionUrl:WEBSITE_ORIGIN+'/subscribe'}:{})};
  if(machine)console.error(JSON.stringify({error:details}));
  else {
    console.error('['+code+'] '+message);
    if(details.subscriptionUrl&&!message.includes(details.subscriptionUrl))console.error('订阅：'+details.subscriptionUrl);
    if(error.retryAfter)console.error('可重试时间：'+new Date(Date.now()+error.retryAfter*1000).toISOString());
    if(error.requestId)console.error('请求编号：'+error.requestId);
  }
  process.exitCode=canceled?130:['CLI_LOGIN_REQUIRED','FIGMA_REAUTH_REQUIRED'].includes(code)?2:['FREE_QUOTA_EXHAUSTED','FREE_AST_TOO_LARGE'].includes(code)?3:1;
});
