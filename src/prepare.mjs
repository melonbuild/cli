import {createHash} from 'node:crypto';
import {lstat, mkdir, open, readFile, readdir, unlink} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {CliError} from './api.mjs';
import {imageLinks, localizeImages} from './assets.mjs';
import {expandTree} from './expand.mjs';
import {packAssetSheets} from './asset-sheet.mjs';
import {canCropCanvas, canvasLayout, isPreviewableFrame, preview, previewOverview} from './preview.mjs';
import {writeGuide} from './guide.mjs';
import {atomicWrite} from './storage.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const children = node => node.children ?? [];
const writeJson = (file, value) => atomicWrite(file, JSON.stringify(value) + '\n', {overwrite:true, privateFile:true});
const missing = error => error.code === 'ENOENT';
const stylesForNode = ['layout', 'fills', 'maskFills', 'strokes', 'effects', 'fontStyle'];
const frameIdPattern = /^\d{1,20}[:-]\d{1,20}$/;

export function parseFrameIds(value) {
  if (value === undefined) return [];
  const ids = value.split(',').map(id => id.trim());
  if (ids.some(id => !frameIdPattern.test(id))) {
    throw new CliError('INVALID_OPTIONS', '--frames 需要用逗号分隔的 Figma 节点 ID，例如 1:608,1:3380。');
  }
  return [...new Set(ids.map(id => id.replace('-', ':')))];
}

function cacheRoot() {
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Caches', 'melonbuild');
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'melonbuild');
  return join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'melonbuild');
}

async function resolvePrepareBase(dir) {
  if (dir !== undefined) return resolve(dir);
  const preferred = resolve(join(cacheRoot(),'prepare',hash(resolve('.')).slice(0,16)));
  try {
    await mkdir(preferred,{recursive:true,mode:0o700});
    return preferred;
  } catch (error) {
    if (['EPERM','EACCES','EROFS'].includes(error?.code)) return resolve('.melonbuild');
    throw error;
  }
}

async function readCache(file) {
  try {
    const entry = await lstat(file);
    if (!entry.isFile()) throw new CliError('INVALID_PREPARE_CACHE', '缓存路径不是普通文件：' + file);
    return await readFile(file, 'utf8');
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

const lockStaleMs = 15 * 60 * 1000;
const emptyLockGraceMs = 10 * 1000;

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function isStaleLock(file, now = Date.now()) {
  try {
    const info = await lstat(file);
    if (!info.isFile()) return false;
    const age = now - info.mtimeMs;
    if (age >= lockStaleMs) return true;
    const raw = (await readFile(file, 'utf8')).trim();
    if (!raw) return age >= emptyLockGraceMs;
    const data = JSON.parse(raw);
    if (typeof data?.startedAt === 'number' && now - data.startedAt >= lockStaleMs) return true;
    if (typeof data?.pid === 'number') return !pidAlive(data.pid);
    return age >= emptyLockGraceMs;
  } catch {
    return false;
  }
}

export async function withLock(dir, run) {
  await mkdir(dir, {recursive:true, mode:0o700});
  const file = join(dir, 'prepare.lock');
  let lock;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      lock = await open(file, 'wx', 0o600);
      await lock.writeFile(JSON.stringify({pid:process.pid, startedAt:Date.now()}) + '\n');
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (attempt === 0 && await isStaleLock(file)) {
        await unlink(file).catch(e => { if (!missing(e)) throw e; });
        continue;
      }
      throw new CliError('PREPARE_BUSY', '这个设计的缓存正在使用。请等前一次准备完成再重试。中断后可改用 --dir 指定新的缓存目录。');
    }
  }
  try {
    return await run();
  } finally {
    await lock.close();
    await unlink(file).catch(e => { if (!missing(e)) throw e; });
  }
}

function designIndex(ast) {
  const layout = canvasLayout(ast);
  const byId = new Map();
  const notes = [];
  function visit(nodes, onCanvas) {
    for (const node of nodes) {
      if (node.id !== undefined) byId.set(String(node.id), node);
      if (onCanvas && node.tag === 'TEXT' && node.text) {
        notes.push({id:node.id, text:node.text, position:node.canvasXY});
      }
      visit(children(node), onCanvas && ['CANVAS', 'SECTION'].includes(node.tag) && !frameIds.has(String(node.id)));
    }
  }
  const frameIds = new Set(layout.frames.map(frame=>frame.id));
  visit(ast.nodes, true);
  const root = ast.nodes.length === 1 ? ast.nodes[0] : null;
  const rootTag = root?.tag ?? ast.templates[root?.t]?.body?.tag;
  const single = root?.id !== undefined && rootTag !== 'CANVAS' && (rootTag !== 'SECTION' || !layout.frames.length)
    ? String(root.id) : null;
  const frames = single === null ? layout.frames : [{id:single}];
  return {
    byId, single, notes, layout,
    frames:frames.map(frame=>{
      const node = byId.get(frame.id);
      const template = ast.templates[node.t]?.body;
      return {
        ...frame,
        name:node.name ?? node.nodeHints?.['.']?.name ?? template?.name ?? '',
        width:frame.width ?? node.width ?? node.canvasXY?.width ?? template?.width,
        height:frame.height ?? node.height ?? node.canvasXY?.height ?? template?.height
      };
    })
  };
}

/** Keep dependencies of selected nodes so show and diff can still read the localized AST. */
function scopeAst(ast, nodes) {
  const templates = {};
  const globalStyles = {};
  const sourceStyles = ast.globalStyles ?? {};
  function style(key) {
    if (typeof key !== 'string' || !Object.hasOwn(sourceStyles,key) || Object.hasOwn(globalStyles,key)) return;
    const value = sourceStyles[key];
    globalStyles[key] = value;
    if (typeof value?.extends === 'string') value.extends.split(',').map(name=>name.trim()).forEach(style);
  }
  function visit(value) {
    if (typeof value === 'string') return style(value);
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) return value.forEach(visit);
    if (typeof value.t === 'string' && Object.hasOwn(ast.templates,value.t) && !Object.hasOwn(templates,value.t)) {
      const template = ast.templates[value.t];
      templates[value.t] = template;
      visit(template);
    }
    Object.values(value).forEach(visit);
  }
  const selectedIds = new Set();
  function recordIds(items) {
    for (const node of items) {
      if (node.id !== undefined) selectedIds.add(String(node.id));
      recordIds(children(node));
    }
  }
  recordIds(nodes);
  nodes.forEach(visit);
  const connectors = ast.connectors?.filter(link=>[link.from,link.to].some(id=>selectedIds.has(String(id).split('/')[0])));
  return {...ast, nodes, templates, globalStyles, ...(ast.connectors ? {connectors} : {})};
}

function imageMap(ast, frames, assets, imageDir) {
  const byUrl = new Map(Object.values(assets).map(asset=>[asset.url, asset.file]));
  const sourceStyles = ast.globalStyles ?? {};
  const resolved = new Map();
  function style(key, seen = new Set()) {
    if (typeof key !== 'string' || !Object.hasOwn(sourceStyles,key)) return key;
    if (resolved.has(key)) return resolved.get(key);
    const value = sourceStyles[key];
    if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.extends !== 'string') return value;
    if (seen.has(key)) return undefined;
    const {extends:parents, ...own} = value;
    const next = new Set([...seen,key]);
    const result = Object.assign({},...parents.split(',').map(parent=>style(parent.trim(),next)),own);
    resolved.set(key,result);
    return result;
  }
  const mappings = [];
  for (const [frame, ref] of frames) {
    function visit(node, path) {
      const {children:kids, ...attrs} = node;
      for (const key of stylesForNode) {
        if (attrs[key] !== undefined) attrs[key] = Array.isArray(attrs[key]) ? attrs[key].map(value=>style(value)) : style(attrs[key]);
      }
      const files = imageLinks({nodes:[attrs]}).map(link=>byUrl.get(link)).filter(Boolean).map(file=>join(imageDir,file));
      if (files.length) mappings.push({frame, path, name:node.name ?? node.tag, files});
      kids?.forEach((child,i)=>visit(child,path+'/'+i));
    }
    visit(expandTree(ref,ast.templates),frame);
  }
  return mappings;
}

async function cachedFiles(dir, names) {
  const entries = await readdir(dir,{withFileTypes:true}).catch(error=>{
    if (missing(error)) return [];
    throw error;
  });
  return new Map(entries.filter(entry=>entry.isFile()&&names.has(entry.name)).map(entry=>[entry.name,join(dir,entry.name)]));
}

const frameFile = (id, ext = 'png') => id.replace(':','-')+'.'+ext;
const previewExtensions = ['png','jpg','webp','svg','avif','gif','bmp','ico','pdf'];
const agentLimitsTtlMs = 24 * 60 * 60 * 1000;

async function syncAgentLimits(origin, fetchImpl = fetch, signal) {
  if (!origin || !/^https?:\/\//.test(origin)) return;
  const file = join(cacheRoot(), 'agent-limits.json');
  try {
    const existing = await readCache(file);
    if (existing) {
      const parsed = JSON.parse(existing);
      if (typeof parsed?.fetchedAt === 'number' && Date.now() - parsed.fetchedAt < agentLimitsTtlMs) return;
    }
  } catch {}
  try {
    const res = await fetchImpl(origin.replace(/\/+$/, '') + '/api/cli/v1/agent-limits', {
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(4000)]) : AbortSignal.timeout(4000),
      headers: {accept: 'application/json'},
    });
    if (!res.ok) return;
    const data = await res.json();
    if (!data || typeof data !== 'object' || !Array.isArray(data.agents)) return;
    await mkdir(cacheRoot(), {recursive: true, mode: 0o700});
    await writeJson(file, {...data, fetchedAt: Date.now()});
  } catch {}
}

export async function prepareDesign({
  url, ids, all, guide, dir, imageDir, forceRefresh, semanticEnhancement, clientMode, origin, fetchAst, api, signal, fetchImpl
}) {
  const target = new URL(url);
  const key = [origin,clientMode ?? 'default',target.pathname.split('/')[2],target.searchParams.get('node-id').replace('-',':'),...(semanticEnhancement?['semantic']:[])];
  const base = await resolvePrepareBase(dir);
  const workspace = join(base,hash(JSON.stringify(key)).slice(0,20));
  let limitsSync = null;
  try {
  return await withLock(workspace,async()=>{
    const sourceFile = join(workspace,'design.remote.json');
    let data = forceRefresh ? null : await readCache(sourceFile);
    if (data === null) {
      limitsSync = syncAgentLimits(origin, fetchImpl, signal);
      const fresh = await fetchAst();
      data = JSON.stringify(fresh);
      await writeJson(sourceFile,fresh);
    }
    const ast = JSON.parse(data);
    if (!Array.isArray(ast?.nodes) || !ast.templates || !/^[a-zA-Z0-9]{5,128}$/.test(ast.fileKey ?? '')) {
      throw new CliError('INVALID_AST', '设计缓存不是有效的 MelonBuild AST。请用 --force-refresh 重新获取。');
    }
    const revision = join(workspace,hash(data.trim()).slice(0,20));
    const previewDir = join(revision,'preview');
    const catalog = designIndex(ast);
    const requested = all ? catalog.frames.map(frame=>frame.id) : ids.length ? ids : catalog.single !== null ? [catalog.single] : [];
    for (const id of requested) {
      if (!catalog.byId.has(id)) throw new CliError('UNIT_NOT_FOUND', 'AST 里没有节点 '+id+'。请从 prepare 的帧目录中选择。');
    }
    const selected = requested.length || all;
    const frameNodes = requested.map(id=>[id,catalog.byId.get(id)]);
    const scoped = all ? ast : selected ? scopeAst(ast,frameNodes.map(([,node])=>node)) : null;
    const assets = resolve(imageDir ?? join(workspace,'assets'));
    const output = join(revision, selected ? hash(JSON.stringify([all,requested,assets])).slice(0,16) : 'overview');
    const design = selected ? join(output,'design.json') : sourceFile;
    const index = join(output,'index.json');
    const imageMapFile = selected ? join(output,'images.json') : null;
    const manifestPath = selected ? join(workspace,'assets-'+hash(assets).slice(0,16)+'.json') : null;
    const previewOptions = {dir:previewDir,quiet:true,clientMode,signal,fetchImpl};
    const needOverview = catalog.single === null && catalog.layout.roots.length === 1 && !!catalog.layout.box;
    const catalogFrames = new Map(catalog.frames.map(frame=>[frame.id,frame]));
    // --all 多帧画布自动预览时，跳过细长横幅/批注条/极小碎片（文案与结构仍完整保留在 AST/guide 里）；用户显式 --frames 点名时照常渲染
    const filteredTargets = all && requested.length > 1 ? requested.filter(id => isPreviewableFrame(catalogFrames.get(id))) : requested;
    const previewTargets = filteredTargets.length ? filteredTargets : requested;
    // 无法整图裁剪的多帧画布（>12 帧）不盲目全量预渲：只出总览图，交由模型看 guide.txt 按需调 preview 拉取需要的帧
    const deferredPreviews = !!all && !canCropCanvas(ast) && previewTargets.length > 12;
    const frameKeys = new Map(previewTargets.map(id=>[id,previewExtensions.map(ext=>frameFile(id,ext))]));
    const names = new Set(['overview.png',...[...frameKeys.values()].flat()]);
    const before = await cachedFiles(previewDir,names);
    const missingFrames = deferredPreviews ? [] : previewTargets.filter(id=>!frameKeys.get(id).some(file=>before.has(file)));
    const missingOverview = needOverview && !before.has('overview.png');
    const layoutFrameIds = new Set(catalog.layout.frames.map(frame=>frame.id));
    const canvasSpan = catalog.layout.box ? Math.max(catalog.layout.box.x1-catalog.layout.box.x0, catalog.layout.box.y1-catalog.layout.box.y0) : Infinity;
    const useCanvasCrop = catalog.single === null && catalog.layout.roots.length === 1 && !!catalog.layout.box && !!catalog.layout.frames.length
      && (!!all || (missingFrames.length >= 6 && canvasSpan <= 8000 && missingFrames.every(id=>layoutFrameIds.has(id))));
    const problems = [];
    const makePreview = async () => {
      if (useCanvasCrop && (missingFrames.length || missingOverview)) {
        if (missingFrames.length) return preview(api,ast,[],{...previewOptions,skipOverview:!missingOverview,onlyFrames:new Set(missingFrames)});
        return previewOverview(api,ast,previewOptions);
      }
      const tasks = [];
      if (missingOverview) tasks.push(previewOverview(api,ast,previewOptions));
      if (missingFrames.length) tasks.push(preview(api,ast,missingFrames,previewOptions));
      const results = await Promise.allSettled(tasks);
      for (const result of results) if (result.status==='rejected') problems.push(result.reason);
    };
    let localized, mappings, downloaded, assetSheetResult;
    const svgHints = guide ? new Map() : undefined;
    const makeAssets = async () => {
      if (!selected) return;
      const result = await localizeImages(scoped,{svgHints,imageDir:assets,output:design,manifestPath,signal,fetchImpl});
      await writeJson(design,result.ast);
      downloaded = result.assets;
      mappings = imageMap(scoped,frameNodes,result.assets,assets);
      await writeJson(imageMapFile,mappings);
      localized = result.ast;
      const localFiles = [...new Set(Object.values(result.assets).map(a=>join(assets,a.file)))];
      if (localFiles.length >= 3) {
        try { assetSheetResult = await packAssetSheets(localFiles, output, {renderedCache: result.renderedCache}); } catch {}
      }
      if (result.failed.length) {
        problems.push(new CliError('ASSETS_INCOMPLETE', '有 '+result.failed.length+' 张素材未下载，详情见 '+manifestPath+'。'));
      }
    };
    const settled = await Promise.allSettled([makePreview(),makeAssets()]);
    for (const result of settled) if (result.status==='rejected') problems.push(result.reason);
    if (signal?.aborted) throw new CliError('CANCELED','操作已取消。');

    const after = await cachedFiles(previewDir,names);
    const getFrame = id=>frameKeys.get(id)?.map(file=>after.get(file)).find(Boolean) ?? null;
    const unavailable = deferredPreviews ? [] : previewTargets.filter(id=>!getFrame(id));
    if (unavailable.length) problems.push(new CliError('PREVIEW_INCOMPLETE','缺少帧图：'+unavailable.join(' ')));
    if (needOverview&&!after.has('overview.png')) problems.push(new CliError('OVERVIEW_INCOMPLETE','总览图未能生成。'));
    const frames = selected
      ? requested.map(id=>({...catalogFrames.get(id),id,name:catalogFrames.get(id)?.name ?? catalog.byId.get(id).name ?? '',preview:getFrame(id)}))
      : catalog.frames;
    const summary = {
      index, ast:localized ? design : sourceFile, sourceAst:sourceFile, overview:after.get('overview.png') ?? null,
      ...(deferredPreviews ? {previewDir, deferredPreviews: true} : {}),
      imageDir:selected ? assets : null, imageMap:localized ? imageMapFile : null, assetManifest:manifestPath,
      ...(assetSheetResult?.sheets?.length ? {assetSheets:assetSheetResult.sheets, assetSheetIndex:assetSheetResult.indexFile} : {}),
      frames, notes:catalog.notes, connectors:ast.connectors ?? [],
      failed:problems.map(error=>({code:error.code ?? 'PREPARE_FAILED',message:error.message}))
    };
    if(guide && localized) summary.guide = await writeGuide(output,summary,localized,mappings,downloaded,svgHints);
    await writeJson(index,summary);
    return summary;
  });
  } finally {
    await limitsSync;
  }
}
