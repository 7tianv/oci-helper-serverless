// This repository contains compiled releases only. Adapt a copy and fail on an
// incompatible upstream release instead of editing dist/ or bypassing middleware.
import {cpSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const out = '.wrangler/key-view';
const read = file => readFileSync(file, 'utf8');
function replaceOnce(text, anchor, value) {
  if (text.split(anchor).length !== 2) {
    throw new Error('OCI Helper 版本不匹配，请更新 key-view 适配代码。缺少唯一标记 ' + anchor);
  }
  return text.replace(anchor, () => value);
}

const worker = read('dist/index.js');
for (const name of ['Jt,"getCfg"', 'Wt,"clientsFor"', 'oH,"domainsClient"', 'Ne.get("/api/cfgs/:id/tenant"']) {
  if (!worker.includes(name)) throw new Error('Worker 接口已变动，缺少 ' + name);
}
const endpoint = 'Ne.get("/api/cfgs/:id/tenant"';
if (worker.lastIndexOf('Ne.use("/api/*"') < 0 ||
    worker.lastIndexOf('Ne.use("/api/*"') > worker.indexOf(endpoint) ||
    !worker.slice(0, worker.indexOf(endpoint)).includes('header("authorization")')) {
  throw new Error('未确认登录校验中间件');
}
const server = replaceOnce(worker, endpoint,
  'registerKeyInventory(Ne, {getCfg:Jt, clientsFor:Wt, domainsClient:oH});\n' + endpoint);

const assets = 'web-dist/assets/';
const index = 'index-BtbLZfiH.js';
const tenant = 'TenantView-DSOnXDGW.js';
const icon = 'network-DiBQeBg1.js';
if (!read(assets + icon).includes('as N}')) throw new Error('缺少身份域图标');
const clientHook = 'tenant:e=>ne(`/cfgs/${e}/tenant`)';
const client = replaceOnce(read(assets + index), clientHook, clientHook +
  ',domains:(id,signal)=>ne("/cfgs/"+encodeURIComponent(id)+"/iam/domains",{signal,cache:"no-store"})' +
  ',domainDetail:(id,d,c,signal)=>ne("/cfgs/"+encodeURIComponent(id)+"/iam/domains/"+encodeURIComponent(d)+"?compartment="+encodeURIComponent(c),{signal,cache:"no-store"})' +
  ',signingKeys:(id,signal)=>ne("/cfgs/"+encodeURIComponent(id)+"/iam/api-keys",{signal,cache:"no-store"})');
const button = 'o(p,{variant:"primary",onClick:ue}';
const view = replaceOnce(read(assets + tenant), button,
  'o(IdentityDomains,{key:"domains-"+f.value,cfgId:f.value},null,8,["cfgId"]),' +
  'o(SigningKeys,{key:f.value,cfgId:f.value},null,8,["cfgId"]),' + button);

// Keep generated files outside the release inputs and Wrangler's watched directories.
rmSync(out, {recursive: true, force: true});
mkdirSync(out, {recursive: true});
cpSync('web-dist', out + '/web', {recursive: true});
writeFileSync(out + '/worker.mjs',
  'import {registerKeyInventory} from "../../key-view/inventory.mjs";\n' + server);
writeFileSync(out + '/web/assets/' + index, client);
cpSync('key-view/domain-panel.mjs', out + '/web/assets/domain-panel.js');
cpSync('key-view/panel.mjs', out + '/web/assets/key-panel.js');
writeFileSync(out + '/web/assets/' + tenant, view +
  '\nimport {N as DomainIcon} from "./' + icon + '";\n' +
  'import {createDomainPanel} from "./domain-panel.js";\n' +
  'const IdentityDomains=createDomainPanel({h:o,ref:u,Button:p,Dialog:E,Icon:DomainIcon,api:C,notify:c});\n' +
  'import {createKeyPanel} from "./key-panel.js";\n' +
  'const SigningKeys=createKeyPanel({h:o,ref:u,Button:p,Dialog:E,KeyIcon:ie,api:C,notify:c});\n');
