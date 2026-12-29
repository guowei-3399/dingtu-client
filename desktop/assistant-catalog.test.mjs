import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createContext, runInContext } from 'node:vm';
const source=await readFile(new URL('./assistant-catalog.js',import.meta.url),'utf8');const context=createContext({URL,Date,JSON,Error,Object,Array,Set});runInContext(source,context);const api=context.AssistantCatalog;
const template={status:'unverified',adapter:'env-launch',templateRevision:1,detect:null,launch:null,packageName:null,openUri:null,verifiedAt:null,verifiedClientVersion:null,notes:'等待验证'};
const good={data_source:'real',catalogRevision:1,generatedAt:'2026-10-24T00:00:00.000Z',checksum:'a'.repeat(64),platform:'linux',apps:[{appId:'codex',name:'Codex',category:'coding',featured:true,officialUrl:'https://example.com/docs',logo:{assetId:'openai',sha256:'b'.repeat(64),mime:'image/png'},platforms:{windows:template,macos:template,linux:template,ios:template,android:template}}]};
test('catalog normalizes only the requested platform and preserves verification state',()=>{const result=api.normalize(good,'linux');assert.equal(result.apps.length,1);assert.equal(result.apps[0].id,'codex');assert.equal(result.apps[0].platformStatus,'unverified');assert.equal(result.apps[0].mobile,false);});
test('catalog accepts a verified Electron launch template with only local proxy placeholders',()=>{const copy=structuredClone(good);const electronTemplate={status:'verified',adapter:'electron-launch',templateRevision:2,detect:{kind:'executable',names:['codex']},launch:{kind:'exec',argv:['codex','--proxy-server={{local.http}}','--proxy-bypass-list=<-loopback>'],env:{HTTP_PROXY:'{{local.http}}',HTTPS_PROXY:'{{local.https}}',NO_PROXY:'{{local.host}}'}},packageName:null,openUri:null,verifiedAt:'2026-10-25T00:00:00.000Z',verifiedClientVersion:'codex-desktop-test',notes:'桌面启动模板'};copy.apps[0].platforms.linux=electronTemplate;const result=api.normalize(copy,'linux');assert.equal(result.apps[0].adapter,'electron-launch');assert.equal(result.apps[0].mode,'verified');});

test('catalog accepts operator-defined account rotation metadata and websocket proxy variables',()=>{const copy=structuredClone(good);const template={status:'beta',adapter:'app-server',templateRevision:3,detect:{kind:'executable',names:['codex']},launch:{kind:'exec',argv:['codex','app-server'],env:{HTTP_PROXY:'{{local.http}}',HTTPS_PROXY:'{{local.https}}',ALL_PROXY:'{{local.socks5}}',NO_PROXY:'{{local.host}}',WS_PROXY:'{{local.http}}',WSS_PROXY:'{{local.https}}'}},account:{provider:'openai-codex',mode:'app-server-external-token',rotation:'request-boundary',restart:'required'},packageName:null,openUri:null,verifiedAt:null,verifiedClientVersion:null,notes:'运营端验证中的 Codex app-server'};copy.apps[0].platforms.linux=template;const result=api.normalize(copy,'linux');assert.equal(result.apps[0].adapter,'app-server');assert.equal(result.apps[0].template.account.provider,'openai-codex');assert.equal(result.apps[0].template.account.mode,'app-server-external-token');assert.equal(result.apps[0].template.account.rotation,'request-boundary');assert.equal(result.apps[0].template.account.restart,'required');});

test('catalog rejects operator templates that contain arbitrary scripts, unknown proxy variables or unsafe account modes',()=>{for(const mutate of [x=>{x.apps[0].platforms.linux.launch.env.PATH='{{local.path}'},x=>{x.apps[0].platforms.linux.launch.env.WS_PROXY='https://operator.example'},x=>{x.apps[0].platforms.linux.account={provider:'x',mode:'shell',rotation:'request-boundary',restart:'required'}},x=>{x.apps[0].platforms.linux.launch.argv=['powershell','-Command','evil'] }]){const copy=structuredClone(good);copy.apps[0].platforms.linux={status:'beta',adapter:'app-server',templateRevision:2,detect:null,launch:{kind:'exec',argv:['codex'],env:{HTTP_PROXY:'{{local.http}}'}},packageName:null,openUri:null,verifiedAt:null,verifiedClientVersion:null,notes:'test'};mutate(copy);assert.throws(()=>api.normalize(copy,'linux'));}});
test('catalog rejects unsafe URLs, ids, checksums and malformed templates',()=>{const escapedName=structuredClone(good);escapedName.apps[0].name='<img src=x onerror=alert(1)>';assert.equal(api.normalize(escapedName,'linux').apps[0].name,escapedName.apps[0].name);for(const mutate of [x=>{x.apps[0].officialUrl='javascript:alert(1)'},x=>{x.apps[0].logo.sha256='short'},x=>{x.apps[0].platforms.linux.status='verified'},x=>{x.apps[0].platforms.linux.launch={kind:'exec',argv:['sh -c evil'],env:{}}}]){const copy=structuredClone(good);mutate(copy);assert.throws(()=>api.normalize(copy,'linux'));}});

test('previewApps orders all 17 apps into the 5 official product families, drops 3 removed IDEs, and normalize excludes hidden apps',()=>{
  const families=api.productFamilies();
  assert.deepEqual(families.map(f=>f.label),[
    'Anthropic · Claude',
    'OpenAI · Codex & ChatGPT',
    'Google · Antigravity & Gemini',
    'xAI · Grok',
    'AI 编程 IDE & 智能体',
  ]);
  const expectedOrder=[
    'claude-desktop','claude-code','claude',
    'codex-desktop','codex','chatgpt',
    'antigravity','gemini-desktop','gemini-cli','gemini-web',
    'grok','grok-cli',
    'kiro','manus','metamuse','opencode-desktop','opencode',
  ];
  const preview=api.previewApps();
  assert.equal(preview.length,17);
  assert.deepEqual(preview.map(a=>a.id),expectedOrder);
  assert.equal(preview.find(a=>a.id==='gemini-desktop')?.name,'Gemini');
  assert.equal(preview.find(a=>a.id==='gemini-web')?.name,'Gemini Web');
  assert.equal(preview.find(a=>a.id==='kiro')?.name,'Kiro');
  for(const droppedId of ['cursor','windsurf','copilot']){
    assert.equal(preview.some(a=>a.id===droppedId),false,`Dropped app ${droppedId} must not appear in previewApps`);
    assert.equal(families.some(f=>f.appIds.includes(droppedId)),false,`Dropped app ${droppedId} must not appear in productFamilies`);
  }
  assert.equal(preview[0].familyLabel,'Anthropic · Claude');
  assert.equal(preview[3].familyLabel,'OpenAI · Codex & ChatGPT');
  assert.equal(preview[6].familyLabel,'Google · Antigravity & Gemini');
  assert.equal(preview[10].familyLabel,'xAI · Grok');
  assert.equal(preview[12].familyLabel,'AI 编程 IDE & 智能体');
  assert.equal(api.assetPath(preview[15]),'./assets/app-logos/opencode.svg');
  assert.equal(api.assetPath(preview[16]),'./assets/app-logos/opencode.svg');

  const shuffled=structuredClone(good);
  shuffled.platform='windows';
  shuffled.apps=[...expectedOrder].reverse().map(appId=>({
    appId,
    name:appId,
    category:'coding',
    featured:false,
    officialUrl:'https://example.com/'+appId,
    logo:{assetId:'openai',sha256:'b'.repeat(64),mime:'image/png'},
    platforms:{windows:template,macos:template,linux:template,ios:template,android:template},
  }));
  const normalized=api.normalize(shuffled,'windows');
  assert.deepEqual(normalized.apps.map(a=>a.id),expectedOrder);

  const hiddenCopy=structuredClone(shuffled);
  const manusItem=hiddenCopy.apps.find(a=>a.appId==='manus');
  manusItem.platforms.windows={...template,status:'hidden'};
  const normalizedWithoutHidden=api.normalize(hiddenCopy,'windows');
  assert.equal(normalizedWithoutHidden.apps.length,16);
  assert.equal(normalizedWithoutHidden.apps.some(a=>a.id==='manus'),false);
});
