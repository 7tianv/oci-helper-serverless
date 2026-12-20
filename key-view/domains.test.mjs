import {test} from 'node:test';
import assert from 'node:assert/strict';
import {inventory} from './inventory.mjs';
import {domainIndex} from './directory.mjs';
import {domainDetail, scanDetails} from './domain-detail.mjs';

const cfg = {tenancy_ocid:'root', user_ocid:'alice', fingerprint:'aa:01'};
const primary = {id:'domain1', displayName:'Renamed', type:'DEFAULT', compartmentId:'root',
  lifecycleState:'ACTIVE', url:'https://default.example.test', timeCreated:'2023-01-01T00:00:00Z',
  definedTags:{secret:'DO_NOT_RETURN'}};
const secondary = {id:'domain2', displayName:'Default', type:'SECONDARY', compartmentId:'child',
  url:'https://secondary.example.test/'};
const page = (items=[],opcNextPage) => ({items,opcNextPage});
const fail = statusCode => () => { throw Object.assign(new Error('DO_NOT_RETURN'), {statusCode}); };
const identity = {
  listCompartments:async () => page(),
  listDomains:async () => page([primary]),
  listUsers:async () => page([{id:'alice',name:'Alice',email:'a@example.test',
    isMfaActivated:true,lifecycleState:'ACTIVE',timeCreated:primary.timeCreated}]),
  listGroups:async () => page([{id:'g',name:'Admins'}]),
  listUserGroupMemberships:async () => page([{userId:'alice',groupId:'g'}]),
  listApiKeys:async () => page([{fingerprint:'AA01',lifecycleState:'ACTIVE',keyValue:'DO_NOT_RETURN'}])
};
const noSecrets = x => assert.doesNotMatch(JSON.stringify(x), /DO_NOT_RETURN|https:|keyValue|privateKey/);

test('enumerates ANY including nested compartments, paginates, separates errors and omits raw SDK fields', async () => {
  const visited = [];
  const data = await domainIndex({identity:{...identity,
    listCompartments:async p => {
      assert.equal(p.accessLevel,'ANY');
      assert.equal(p.compartmentIdInSubtree,true);
      return p.page ? page([{id:'blocked',name:'Restricted'}]) : page([{id:'child',name:'Team'}],'next');
    },
    listDomains:async ({compartmentId,page:next}) => {
      visited.push(compartmentId);
      if (compartmentId === 'blocked') fail(403)();
      if (compartmentId === 'child') return page([secondary]);
      return next ? page([primary]) : page([{id:'gone',lifecycleState:'DELETED'}],'more');
    }}},cfg);
  assert.deepEqual(visited.sort(),['blocked','child','root','root']);
  assert.deepEqual(data.items.map(d=>d.id),['domain1','domain2']);
  assert.equal(data.items[0].type,'DEFAULT');
  assert.equal(data.items[1].compartment,'Team');
  assert.match(data.warnings[0],/Restricted.*权限/);
  noSecrets(data);
});

test('a denied ANY query still shows accessible domains and a partial warning', async () => {
  const data = await domainIndex({identity:{...identity,
    listCompartments:async p=>p.accessLevel==='ANY'?fail(403)():page([{id:'child'}]),
    listDomains:async p=>page([p.compartmentId==='child'?secondary:primary])}},cfg);
  assert.equal(data.items.length,2);
  assert.match(data.warnings[0],/全部子区间/);
});

test('real DEFAULT type does not cause a duplicate SCIM request in either view', async () => {
  let calls = 0;
  const shouldNotRun = () => {calls++;fail(400)();};
  const a = await inventory({identity},cfg,shouldNotRun);
  const b = await scanDetails({identity},cfg,shouldNotRun,primary);
  assert.equal(calls,0);
  assert.ok(a.items[0].current && b.keys[0].current);
  assert.deepEqual([...a.warnings,...b.warnings],[]);
  assert.deepEqual(b.users[0].groups,['Admins']);
  assert.equal(b.users[0].mfa,'ENABLED');
  assert.equal(b.users[0].email,'a@example.test');
  assert.ok(b.keysComplete && b.usersComplete);
  noSecrets(b);
});

test('secondary pages include keyless users, match SCIM ids, and select only primary email and MFA status',async()=>{
  const data = await scanDetails({identity},cfg,(_,origin)=>{
    assert.equal(origin,'https://secondary.example.test');
    return {
      listUsers:async ({startIndex})=>({users:{startIndex,totalResults:2,resources:[startIndex===1?
        {id:'s1',ocid:'o1',userName:'A',active:true,emails:[{value:'DO_NOT_RETURN'},{primary:true,value:'new@example.test'}],
          meta:{created:'2021-03-04T00:00:00Z'},groups:[{display:'Team',ref:'DO_NOT_RETURN'}],
          urnIetfParamsScimSchemasOracleIdcsExtensionMfaUser:{mfaStatus:'ENROLLED',devices:['DO_NOT_RETURN']}}:
        {id:'s2',ocid:'o2',userName:'B',active:false,groups:[]}]}}),
      listApiKeys:async ()=>({apiKeys:{totalResults:2,resources:[
        {user:{value:'s1'},fingerprint:'af:01',key:'DO_NOT_RETURN'},
        {user:{ocid:'o1'},fingerprint:'AF01'}]}})
    };
  },secondary);
  assert.equal(data.users.length,2);
  assert.equal(data.keys.length,1);
  assert.equal(data.keys[0].userId,'o1');
  assert.equal(data.users[0].email,'new@example.test');
  assert.equal(data.users[0].mfa,'ENROLLED');
  assert.equal(data.users[1].state,'INACTIVE');
  assert.equal(data.users[1].mfa,null);
  assert.deepEqual(data.users[0].groups,['Team']);
  assert.deepEqual(data.warnings,[]);
  noSecrets(data);
});

test('distinguishes confirmed empty, inaccessible, and partially read directories',async()=>{
  const run = client => scanDetails({identity},cfg,()=>client,secondary);
  const empty = await run({listUsers:async()=>({users:{totalResults:0}}), listApiKeys:async()=>({apiKeys:{totalResults:0}})});
  assert.ok(empty.usersComplete && empty.keysComplete);
  assert.deepEqual([empty.users,empty.keys,empty.warnings],[[],[],[]]);
  const blocked = await run({listUsers:fail(403),listApiKeys:fail(400)});
  assert.ok(!blocked.usersComplete && !blocked.keysComplete);
  assert.match(blocked.warnings.join(' '),/权限.*HTTP 400/);
  const partial = await run({listUsers:async({startIndex})=>startIndex===1?
    {users:{totalResults:2,resources:[{id:'s1',ocid:'u1'}]}}:fail(403)(),listApiKeys:fail(400)});
  assert.equal(partial.keys.length,1);
  assert.equal(partial.users.length,1);
  assert.ok(!partial.usersComplete && !partial.keysComplete);
  noSecrets([blocked,partial]);
});

test('failed bulk keys fall back to known OCIDs, and access errors are not converted to zeros',async()=>{
  const scim=()=>({listUsers:async()=>({users:{resources:[{id:'s1',ocid:'u1'}]}}), listApiKeys:fail(400)});
  const ok=await scanDetails({identity},cfg,scim,secondary);
  assert.ok(ok.usersComplete && ok.keysComplete);
  assert.equal(ok.keys[0].userId,'u1');
  const bad=await scanDetails({identity:{...identity,listApiKeys:fail(403)}},cfg,scim,secondary);
  assert.equal(bad.keysComplete,false);
  assert.match(bad.warnings.join(' '),/权限/);
  noSecrets(bad);
});

test('detail requests cannot supply their own endpoint or bypass tenant discovery',async()=>{
  let called=0;
  const client=()=>{called++;fail(400)();};
  const get=(id,compartment)=>domainDetail({identity},cfg,client,{param:()=>id,query:()=>compartment});
  assert.ok((await get('https://forged.invalid','root')).error);
  assert.ok((await get('domain1','unrelated')).error);
  assert.equal((await get('domain1','root')).users.length,1);
  assert.equal(called,0);
});

test('a real secondary named Default stays visible if the default domain was renamed',async()=>{
  const x = {...identity,listDomains:async()=>page([primary,{...secondary,compartmentId:'root'}])};
  const a=await inventory({identity:x},cfg,()=>({listApiKeys:fail(400)}));
  assert.deepEqual(a.warnings,['Default · OCI 拒绝了请求（HTTP 400）']);
  assert.equal(a.items.length,1);
});

test('keys-only endpoint also recovers a secondary domain after HTTP 400 without fetching emails',async()=>{
  const x = {...identity,listDomains:async()=>page([primary,{...secondary,compartmentId:'root'}])};
  const scim = ()=>({listApiKeys:fail(400),listUsers:async({attributes})=>{
    assert.equal(attributes,'id,ocid,userName');
    return {users:{resources:[{ocid:'u2',userName:'Second'}],totalResults:1}};
  }});
  const data = await inventory({identity:x},cfg,scim);
  assert.deepEqual(data.warnings,[]);
  assert.equal(data.items.length,2);
  assert.equal(data.items[1].name,'Second');
  assert.equal(data.items[1].domain,'Default');
  noSecrets(data);
});
