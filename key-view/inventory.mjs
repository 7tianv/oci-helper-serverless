// Read-only OCI inventory. Never pass through SDK models (they include key material).
async function eachPage(fetchPage, consume) {
  const seen = new Set();
  let page;
  do {
    const result = await fetchPage(page);
    if (!Array.isArray(result?.items)) throw new Error('Invalid OCI page');
    consume(result.items);
    page = result.opcNextPage;
    if (page && seen.has(page)) throw new Error('Repeated OCI page');
    seen.add(page);
  } while (page);
}

async function pool(items, visit) {
  let next = 0;
  await Promise.all(Array.from({length: Math.min(3, items.length)}, async () => {
    while (next < items.length) await visit(items[next++]);
  }));
}

const normalize = value => String(value || '').replace(/[:\s-]/g, '').toLowerCase();

function reason(error) {
  const status = Number(error?.statusCode ?? error?.status);
  if ([401, 403, 404].includes(status)) return '权限不足或资源不可见';
  if (status === 429) return 'OCI 限流，请稍后刷新';
  return '读取失败，请稍后刷新';
}

async function readDomain(client, consume) {
  // Identity Domains uses SCIM pagination (one-based). Do not request the public key body.
  let startIndex = 1;
  for (;;) {
    const {apiKeys} = await client.listApiKeys({
      startIndex, count: 100, attributes: 'fingerprint,user,meta'
    });
    const total = apiKeys?.totalResults;
    const rows = apiKeys?.resources ?? (total === 0 ? [] : null);
    if (!Array.isArray(rows) || (apiKeys.startIndex != null && apiKeys.startIndex !== startIndex)) {
      throw new Error('Invalid SCIM page');
    }
    for (const key of rows) consume(key);
    startIndex += rows.length;
    if (total != null ? startIndex > total : rows.length < 100) return;
    if (!rows.length) throw new Error('Incomplete SCIM page');
  }
}

export async function inventory(clients, cfg, domainsClient) {
  const {identity} = clients;
  const root = cfg.tenancy_ocid;
  const warnings = new Set();
  const records = new Map();
  const users = new Map([[cfg.user_ocid, '当前配置用户']]);
  const domains = new Map();
  const compartments = new Set([root]);
  const warn = (scope, error) => warnings.add(scope + ' · ' + reason(error));

  function add(userId, name, domain, key) {
    const fingerprint = key.fingerprint;
    const fp = normalize(fingerprint);
    if (!userId || typeof fingerprint !== 'string' || !fp) {
      warnings.add('部分记录缺少用户或指纹');
      return;
    }
    const id = userId + '/' + fp;
    const existing = records.get(id);
    if (existing) {
      existing.state ||= key.lifecycleState || null;
      if (domain !== 'IAM') existing.domain = domain;
      return;
    }
    const created = key.timeCreated ?? key.meta?.created;
    records.set(id, {
      userId, name: name || userId, domain, fingerprint,
      state: key.lifecycleState || null,
      created: created && Number.isFinite(Date.parse(created)) ? new Date(created).toISOString() : null,
      current: userId === cfg.user_ocid && fp === normalize(cfg.fingerprint)
    });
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
      const {items, opcNextPage} = await identity.listApiKeys({userId});
      if (!Array.isArray(items)) throw new Error('Invalid key list');
      for (const key of items) add(userId, name, 'IAM', key);
      // This SDK's per-user method has no page parameter. OCI currently limits users to 3 keys.
      if (opcNextPage) throw new Error('Incomplete key list');
    } catch (error) {
      defaultErrors.push([name, error]);
    }
  }

  // Domains can live below the root. Only OCI responses supply domain endpoints.
  try {
    await eachPage(page => identity.listCompartments({
      compartmentId: root, compartmentIdInSubtree: true, accessLevel: 'ACCESSIBLE',
      lifecycleState: 'ACTIVE', page
    }), items => {
      for (const item of items) if (item.id) compartments.add(item.id);
    });
  } catch (error) { warn('子区间列表', error); }

  await pool([...compartments], async compartmentId => {
    try {
      await eachPage(page => identity.listDomains({compartmentId, page}), items => {
        for (const domain of items) {
          if (domain.lifecycleState !== 'DELETED') domains.set(domain.id || domain.url, domain);
        }
      });
    } catch (error) { warn('身份域列表', error); }
  });

  async function scanDomain(domain) {
    const label = domain.displayName || domain.name || '身份域';
    try {
      const url = new URL(domain.url);
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid domain');
      await readDomain(domainsClient(clients, url.origin), key => {
        const owner = key.user;
        add(owner?.ocid || (owner?.value && (domain.id || url.origin) + '/' + owner.value),
            owner?.name || owner?.display, label, key);
      });
      return true;
    } catch (error) {
      warn(label, error);
      return false;
    }
  }

  // Large directories can exhaust a Worker's subrequest budget. Prefer a SCIM
  // inventory there and keep the direct check for the configured signing user.
  const allDomains = [...domains.values()];
  const primary = allDomains.find(d => d.isDefault);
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

export function registerKeyInventory(app, {getCfg, clientsFor, domainsClient}) {
  app.get('/api/cfgs/:id/iam/api-keys', async c => {
    c.header('Cache-Control', 'private, no-store');
    try {
      const cfg = await getCfg(c.env, c.req.param('id'));
      if (!cfg) return c.json({error: '配置不存在'}, 404);
      const clients = await clientsFor(c.env, cfg);
      const data = await inventory(clients, cfg, domainsClient);
      return c.json(data);
    } catch {
      return c.json({error: '无法查询 API 签名密钥，请检查配置及 OCI 权限。'}, 502);
    }
  });
}
