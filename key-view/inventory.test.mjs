import {test} from 'node:test';
import assert from 'node:assert/strict';
import {inventory, registerKeyInventory} from './inventory.mjs';

const cfg = {user_ocid: 'alice', fingerprint: 'AA:01', tenancy_ocid: 'tenant',
  private_key_enc: 'MUST_NOT_LEAK'};
const page = (items = [], opcNextPage) => ({items, opcNextPage});
const base = {
  listUsers: async () => page([{id:'alice',name:'Alice'}]),
  listCompartments: async () => page(),
  listDomains: async () => page(),
  listApiKeys: async () => page()
};
const forbidden = () => {throw Object.assign(new Error('MUST_NOT_LEAK'), {statusCode:403});};

test('paginates users, returns metadata only and matches both owner and fingerprint', async () => {
  const identity = {
    ...base,
    listUsers: async q => {
      assert.equal(q.compartmentId, 'tenant');
      return q.page ? page([{id:'bob',name:'Bob'}]) : page([{id:'alice',name:'Alice'}], 'second');
    },
    listApiKeys: async ({userId}) => page([
      {userId, fingerprint:'aa:01', lifecycleState:'ACTIVE', timeCreated:'2025-03-03T01:02:03Z',
       keyValue:'MUST_NOT_LEAK', privateKey:'MUST_NOT_LEAK'},
      {userId, fingerprint:'bb:02', lifecycleState:'INACTIVE'}
    ])
  };
  const data = await inventory({identity}, cfg);
  assert.equal(data.items.length,4);
  assert.equal(data.items.filter(k => k.current).length,1);
  assert.deepEqual(data.items[0], {
    name:'Alice', userId:'alice', domain:'IAM', fingerprint:'aa:01', state:'ACTIVE',
    created:'2025-03-03T01:02:03.000Z',current:true
  });
  assert.doesNotMatch(JSON.stringify(data),/MUST_NOT_LEAK/);
  assert.deepEqual(data.warnings,[]);
});

test('a restricted user can still read their own keys, partial results are explicit', async () => {
  const identity = {...base, listUsers:forbidden, listCompartments:forbidden, listDomains:forbidden,
    listApiKeys: async ({userId}) => {
      assert.equal(userId, cfg.user_ocid);
      return page([{fingerprint:'aa01'}]);
    }};
  const data = await inventory({identity}, cfg);
  assert.equal(data.items[0].current,true);
  assert.ok(data.warnings.some(w=>w.includes('权限不足')));
  assert.doesNotMatch(JSON.stringify(data),/MUST_NOT_LEAK/);
});

test('one denied user does not lose accessible keys or become an empty success',async () => {
  const identity = {...base, listUsers:async()=>page([{id:'bob',name:'Bob'}]),
    listApiKeys: async ({userId})=>userId==='bob'?forbidden():page([{fingerprint:'aa01'}])};
  const data = await inventory({identity}, cfg);
  assert.equal(data.items.length,1);
  assert.match(data.warnings[0],/Bob/);
  assert.deepEqual(await inventory({identity:base},cfg),{items:[],warnings:[]});
});

test('reads additional domains in child compartments, pages SCIM, excludes raw keys',async () => {
  const identity = {...base,
    listCompartments:async q=>q.page?page([{id:'nested'}]):page([],'more'),
    listDomains:async q=>q.compartmentId==='nested'
      ?page([{id:'d1',displayName:'Dev',url:'https://demo.example.com/'}])
      :page([{id:'d0',type:'DEFAULT',url:'https://default.example.com/'}])};
  const data = await inventory({identity}, cfg, (_,url)=>{
    assert.equal(url,'https://demo.example.com');
    return {listApiKeys:async ({startIndex,attributes})=>{
      assert.ok(startIndex===1 || startIndex===2);
      assert.equal(attributes,'fingerprint,user,meta');
      return {apiKeys:{totalResults:2,startIndex,resources:[{
        user:{ocid:'user'+startIndex,name:'Tester'},fingerprint:'aa:01',
        key:'MUST_NOT_LEAK',meta:{created:'2025-01-12T12:00:00Z'}
      }]}};
    }};
  });
  assert.deepEqual(data.warnings,[]);
  assert.equal(data.items.length,2);
  assert.ok(data.items.every(k=>k.domain==='Dev' && !k.current && k.created));
  assert.doesNotMatch(JSON.stringify(data),/MUST_NOT_LEAK/);
});

test('rejects repeated page tokens and continues to report results as partial',async () => {
  const data = await inventory({identity:{...base,listUsers:async()=>page([],'same')}},cfg);
  assert.ok(data.warnings.length>0);
});

test('read-only route uses stored configuration, never returns raw errors',async ()=>{
  const handlers = new Map();
  const app = {get(path, fn){handlers.set(path, fn);}};
  const run = ctx => handlers.get('/api/cfgs/:id/iam/api-keys')(ctx);
  let selected;
  registerKeyInventory(app,{
    getCfg:async (_,id)=>{assert.equal(id,'demo');return selected;},
    clientsFor:async (_,stored)=>{assert.equal(stored,cfg);return {identity:base};}
  });
  const ctx={req:{param:()=> 'demo'},header:(name,value)=>{assert.equal(name,'Cache-Control');assert.match(value,/no-store/);},
    json:(body,status=200)=>({body,status})};
  assert.deepEqual([...handlers.keys()],['api-keys','domains','domains/:domainId'].map(p=>'/api/cfgs/:id/iam/'+p));
  for (const handler of handlers.values()) assert.equal((await handler(ctx)).status,404);
  selected=cfg;
  assert.deepEqual(await run(ctx),{status:200,body:{items:[],warnings:[]}});
  registerKeyInventory(app,{getCfg:forbidden});
  for (const handler of handlers.values()) {
    const response=await handler(ctx);
    assert.equal(response.status,502);
    assert.doesNotMatch(JSON.stringify(response),/MUST_NOT_LEAK/);
  }
});

test('built Worker enforces the same login requirement as the tenant route',async()=>{
  const {default:worker}=await import('../.wrangler/key-view/worker.mjs');
  const statement={bind(key){return {...this, first:async()=>key==='auth.session_version'?{value:'test-version'}:null};},first:async()=>null,run:async()=>({}),all:async()=>({results:[]})};
  const env={DB:{prepare:()=>statement,batch:async()=>[]},KEY_SECRET:'test-only',
    AUTH_SECRET:'test-only', AUTH_PASSWORD:'test-only'};
  const get=(path,init)=>worker.fetch(new Request('https://test.invalid'+path,init),env,{waitUntil(){}});
  const paths=['api-keys','domains','domains/demo?compartment=root'].map(p=>'/api/cfgs/demo/iam/'+p);
  for (const path of paths) assert.equal((await get(path)).status,401);
  const login=await get('/api/login',{method:'POST',body:JSON.stringify({password:env.AUTH_PASSWORD})});
  const {token}=await login.json();
  const headers={authorization:'Bearer '+token};
  for (const path of paths) {
    const response=await get(path,{headers});
    assert.equal(response.status,404);
    assert.match(response.headers.get('Cache-Control'),/no-store/);
    assert.equal((await get(path,{headers,method:'POST'})).status,404);
  }
});

test('large default domains use SCIM rather than one request for every user', async () => {
  const users=Array.from({length:77}, (_,i)=>({id:'user'+i}));
  let calls=0;
  const identity={...base,listUsers:async()=>page(users),
    listDomains:async()=>page([{id:'d',type:'DEFAULT',url:'https://main.example.com'}]),
    listApiKeys:async()=>{ calls++; return page([{fingerprint:'aa:01',lifecycleState:'ACTIVE'}]); }};
  const data=await inventory({identity}, cfg, ()=>({listApiKeys:async()=>({apiKeys:{
    totalResults:2,resources:[{user:{ocid:'alice'},fingerprint:'aa:01'},
      {user:{ocid:'user75'},fingerprint:'aa:01'}]}})}));
  assert.equal(calls,1);
  assert.equal(data.items.length,2);
  assert.ok(data.items[0].current);
  assert.equal(data.items[0].state,'ACTIVE');
});
