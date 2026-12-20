import {directoryClient, discover, eachPage, individualKeys, isPrimary, keyMetadata, normalize,
  readDomain, readScim, reason, toDate} from './directory.mjs';

const mfaSchema = 'urn:ietf:params:scim:schemas:oracle:idcs:extension:mfa:User';
const basic = 'id,ocid,userName,emails,active,meta,groups';

function iamUser(u) {
  return {id: u.id, name: u.name || u.id, email: u.email || null, state: u.lifecycleState || null,
    created: toDate(u.timeCreated), groups: null,
    mfa: typeof u.isMfaActivated === 'boolean' ? (u.isMfaActivated ? 'ENABLED' : 'DISABLED') : null};
}

function scimUser(u) {
  const emails = Array.isArray(u.emails) ? u.emails : [];
  const groups = Array.isArray(u.groups)
    ? u.groups.map(g => g.display || g.nonUniqueDisplay || g.ocid || g.value).filter(Boolean) : null;
  const mfa = u.urnIetfParamsScimSchemasOracleIdcsExtensionMfaUser ?? u[mfaSchema];
  return {id: u.ocid || u.id, name: u.userName || u.displayName || u.ocid || u.id,
    email: (emails.find(e => e.primary) || emails[0])?.value || null,
    state: typeof u.active === 'boolean' ? (u.active ? 'ACTIVE' : 'INACTIVE') : null,
    created: toDate(u.meta?.created), groups, mfa: mfa?.mfaStatus || null};
}

// Memberships are fetched once per directory, including users without signing keys.
async function iamGroups(identity, root, users) {
  const groupNames = new Map();
  const memberships = new Map();
  const pageOf = method => page => identity[method]({compartmentId: root, page});
  await eachPage(pageOf('listGroups'), groups => {
    for (const g of groups) groupNames.set(g.id, g.name || g.id);
  });
  await eachPage(pageOf('listUserGroupMemberships'), rows => {
    for (const row of rows) {
      if (!users.has(row.userId) || !row.groupId || row.lifecycleState === 'DELETED') continue;
      if (!memberships.has(row.userId)) memberships.set(row.userId, new Set());
      memberships.get(row.userId).add(groupNames.get(row.groupId) || row.groupId);
    }
  });
  for (const user of users.values()) user.groups = [...(memberships.get(user.id) || [])].sort();
}

export async function scanDetails(clients, cfg, domainsClient, domain) {
  const {identity} = clients;
  const root = cfg.tenancy_ocid;
  const primary = isPrimary(domain);
  const users = new Map(), aliases = new Map(), keys = new Map(), ocids = new Set();
  const warnings = new Set();
  const warn = (label, err) => warnings.add(label + ' · ' + reason(err));
  let client;
  const scim = () => client ??= directoryClient(clients, domainsClient, domain);
  let usersComplete = false, keysComplete = false;
  const addUser = (user, scimId, ocid) => {
    if (!user.id) throw new Error('Missing identifier');
    if (scimId) aliases.set(scimId, user.id);
    if (ocid) ocids.add(ocid);
    users.set(user.id, user);
  };
  let iamError;
  if (primary) {
    try {
      await eachPage(page => identity.listUsers({compartmentId: root, limit: 100, page}), rows => {
        for (const u of rows) {
          if (!u.domainId || u.domainId === domain.id) addUser(iamUser(u), null, u.id);
        }
      });
      usersComplete = true;
    } catch (e) { iamError = e; }
    if (usersComplete && users.size) {
      try { await iamGroups(identity, root, users); }
      catch (e) { warn('用户组', e); }
    }
  }
  if (!usersComplete) {
    const consume = u => addUser(scimUser(u), u.id, u.ocid);
    try {
      try { await readScim(scim(), 'users', basic + ',' + mfaSchema + ':mfaStatus', consume); }
      catch (error) {
        if (Number(error?.statusCode ?? error?.status) !== 400) throw error;
        // Some domains do not accept the MFA extension in a search.
        await readScim(scim(), 'users', basic, consume);
      }
      usersComplete = true;
    } catch (e) {
      if (iamError) warn('IAM 用户', iamError);
      warn('域内用户', e);
    }
  }

  function addKey(id, key, owner) {
    const meta = keyMetadata(id, key, cfg);
    if (!meta) throw new Error('Incomplete key');
    const token = id + '/' + normalize(meta.fingerprint);
    const previous = keys.get(token);
    keys.set(token, {...meta, state: meta.state || previous?.state || null,
      created: meta.created || previous?.created || null,
      name: users.get(id)?.name || owner?.name || owner?.display || id});
  }
  async function bulkKeys() {
    await readDomain(scim(), key => {
      const owner = key.user;
      const id = aliases.get(owner?.value) || owner?.ocid || owner?.value;
      addKey(id, key, owner);
    });
  }
  // Small default domains already expose a reliable per-user IAM endpoint.
  // Elsewhere use SCIM first, then try known OCIDs if a bulk request fails.
  const direct = primary && usersComplete && users.size > 0 && users.size <= 12 &&
    ocids.size === users.size;
  let failed = direct ? await individualKeys(identity, ocids, addKey) : [];
  if (direct && !failed.length) keysComplete = true;
  else {
    try {
      await bulkKeys();
      keysComplete = true;
    } catch (e) {
      if (!direct) failed = await individualKeys(identity, ocids, addKey);
      keysComplete = usersComplete && users.size > 0 && ocids.size === users.size && !failed.length;
      if (!keysComplete) {
        warn('域内密钥', e);
        for (const [id, error] of failed) warn(users.get(id).name + ' 的密钥', error);
      }
    }
  }
  if ([...keys.values()].some(k => !users.has(k.userId))) {
    usersComplete = false;
    warnings.add('部分密钥未能匹配到用户，已单独列出');
  }
  return {id: domain.id, users: [...users.values()].sort((a,b) => a.name.localeCompare(b.name)),
    keys: [...keys.values()].sort((a,b) => Number(b.current) - Number(a.current) || a.name.localeCompare(b.name)),
    usersComplete, keysComplete, warnings: [...warnings]};
}

export async function domainDetail(clients, cfg, domainsClient, request) {
  const id = request.param('domainId');
  const compartment = request.query('compartment') || cfg.tenancy_ocid;
  const warnings = [];
  const domains = await discover(clients.identity, cfg.tenancy_ocid, (label, error) =>
    warnings.push(error ? label + ' · ' + reason(error) : label), compartment);
  const domain = domains.find(d => d.id === id);
  if (!domain) return {error: warnings[0] || '身份域已移除或当前无权访问，请刷新列表。'};
  return scanDetails(clients, cfg, domainsClient, domain);
}
