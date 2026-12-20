import {directoryClient, discover, domainIndex, eachPage, individualKeys, isPrimary, keyMetadata,
  normalize, pool, readDomain, readIamKeys, readScim, reason} from './directory.mjs';
import {domainDetail} from './domain-detail.mjs';

export async function inventory(clients, cfg, domainsClient) {
  const {identity} = clients;
  const root = cfg.tenancy_ocid;
  const warnings = new Set();
  const records = new Map();
  const users = new Map([[cfg.user_ocid, '当前配置用户']]);
  const warn = (scope, error) => warnings.add(error ? scope + ' · ' + reason(error) : scope);

  function add(userId, name, domain, key) {
    const meta = keyMetadata(userId, key, cfg);
    if (!meta) {
      warnings.add('部分记录缺少用户或指纹');
      return;
    }
    const id = userId + '/' + normalize(meta.fingerprint);
    const existing = records.get(id);
    if (existing) {
      existing.state ||= meta.state;
      if (domain !== 'IAM') existing.domain = domain;
      return;
    }
    records.set(id, {...meta, name: name || userId, domain});
  }

  // The existing tenant view fetches only the first 100 users. Read all pages here.
  const defaultErrors = [];
  try {
    await eachPage(page => identity.listUsers({compartmentId: root, limit: 100, page}), items => {
      for (const user of items) if (user.id) users.set(user.id, user.name || user.id);
    });
  } catch (error) {
    defaultErrors.push(['IAM 用户列表', error]);
  }
  async function readUser([userId, name]) {
    try {
      await readIamKeys(identity, userId, key => add(userId, name, 'IAM', key));
    } catch (error) {
      defaultErrors.push([name, error]);
    }
  }

  const allDomains = await discover(identity, root, warn);
  async function scanDomain(domain) {
    const label = domain.displayName || domain.name || '身份域';
    let client;
    let received = false;
    try {
      client = directoryClient(clients, domainsClient, domain);
      await readDomain(client, key => {
        received = true;
        const owner = key.user;
        add(owner?.ocid || (owner?.value && domain.id + '/' + owner.value),
            owner?.name || owner?.display, label, key);
      });
      return true;
    } catch (error) {
      // An unfiltered SCIM key search can fail even if individual IAM lookups work.
      // Only query user identifiers and names for this keys-only endpoint.
      if (!isPrimary(domain) && client && !received) {
        const owners = new Map();
        let complete = true;
        try {
          await readScim(client, 'users', 'id,ocid,userName', u => {
            if (u.ocid) owners.set(u.ocid, u.userName);
            else complete = false;
          });
        } catch { complete = false; }
        const failed = await individualKeys(identity, owners.keys(),
          (id, key) => add(id, owners.get(id), label, key));
        if (complete && owners.size && !failed.length) return true;
      }
      warn(label, error);
      return false;
    }
  }

  // Large directories can exhaust a Worker's subrequest budget. Prefer a SCIM
  // inventory there and keep the direct check for the configured signing user.
  const primary = allDomains.find(isPrimary);
  const bulk = primary && users.size > 12;
  const scanned = bulk && await scanDomain(primary);
  if (scanned) {
    await readUser([cfg.user_ocid, users.get(cfg.user_ocid)]);
  } else {
    await pool([...users], readUser);
  }
  if (primary && !bulk && defaultErrors.length) await scanDomain(primary);
  await pool(allDomains.filter(d => d !== primary), scanDomain);
  for (const [name, error] of defaultErrors) warn(name, error);

  const items = [...records.values()].sort((a, b) =>
    Number(b.current) - Number(a.current) || a.name.localeCompare(b.name) ||
    (b.created || '').localeCompare(a.created || ''));
  return {items, warnings: [...warnings]};
}

function registerReadOnly(app, path, {getCfg, clientsFor, domainsClient}, read) {
  app.get('/api/cfgs/:id/iam/' + path, async c => {
    c.header('Cache-Control', 'private, no-store');
    try {
      const cfg = await getCfg(c.env, c.req.param('id'));
      if (!cfg) return c.json({error: '配置不存在'}, 404);
      const clients = await clientsFor(c.env, cfg);
      const data = await read(clients, cfg, domainsClient, c.req);
      if (data.error) return c.json(data, 404);
      return c.json(data);
    } catch {
      return c.json({error: '无法获取身份与密钥信息，请检查配置及 OCI 权限。'}, 502);
    }
  });
}

export function registerKeyInventory(app, dependencies) {
  registerReadOnly(app, 'api-keys', dependencies, inventory);
  registerReadOnly(app, 'domains', dependencies, domainIndex);
  registerReadOnly(app, 'domains/:domainId', dependencies, domainDetail);
}
