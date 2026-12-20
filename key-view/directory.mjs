// Keep OCI SDK objects inside the Worker. Only the selected metadata leaves the API.
export async function eachPage(fetchPage, consume) {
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

export async function pool(items, visit) {
  let next = 0;
  await Promise.all(Array.from({length: Math.min(3, items.length)}, async () => {
    while (next < items.length) await visit(items[next++]);
  }));
}

export function reason(error) {
  const status = Number(error?.statusCode ?? error?.status);
  if ([401, 403, 404].includes(status)) return '权限不足或资源不可见';
  if (status === 429) return 'OCI 限流，请稍后刷新';
  if (status === 400) return 'OCI 拒绝了请求（HTTP 400）';
  if (Number.isInteger(status) && status >= 400 && status < 600) return 'OCI 请求失败（HTTP ' + status + '）';
  return '读取失败，请稍后刷新';
}

export const isPrimary = d => d.type === 'DEFAULT' || (d.type == null && d.isDefault === true);
export const toDate = value => value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
export const normalize = value => String(value || '').replace(/[:\s-]/g, '').toLowerCase();

export function directoryClient(clients, domainsClient, domain) {
  // Only use URLs obtained from OCI through listDomains, never a supplied endpoint.
  const url = new URL(domain.url || domain.homeRegionUrl);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid domain');
  return domainsClient(clients, url.origin);
}

async function compartments(identity, root, warn) {
  const found = new Map([[root, '根区间']]);
  const list = accessLevel => eachPage(page => identity.listCompartments({
    compartmentId: root, compartmentIdInSubtree: true, accessLevel, lifecycleState: 'ACTIVE', page
  }), items => {
    for (const item of items) if (item.id && item.id !== root) found.set(item.id, item.name || item.id);
  });
  try { await list('ANY'); }
  catch (error) {
    warn('全部子区间', error);
    if ([401, 403, 404].includes(Number(error?.statusCode ?? error?.status))) {
      try { await list('ACCESSIBLE'); } catch (e) { warn('可见子区间', e); }
    }
  }
  return found;
}

export async function discover(identity, root, warn, only) {
  const found = new Map();
  // For a detail request, recheck that the compartment belongs to this tenant.
  const scopes = only === root ? new Map([[root, '根区间']]) : await compartments(identity, root, warn);
  await pool(only ? (scopes.has(only) ? [only] : []) : [...scopes.keys()], async compartmentId => {
    const compartmentName = scopes.get(compartmentId);
    try {
      await eachPage(page => identity.listDomains({compartmentId, page}), items => {
        for (const d of items) {
          if (d.lifecycleState === 'DELETED') continue;
          if (!d.id || (d.compartmentId && d.compartmentId !== compartmentId)) {
            warn(compartmentName + ' · 身份域信息不完整');
            continue;
          }
          found.set(d.id, {...d, compartmentId, compartmentName});
        }
      });
    } catch (error) { warn(compartmentName + ' · 身份域列表', error); }
  });
  return [...found.values()].sort((a,b) => Number(isPrimary(b)) - Number(isPrimary(a)) ||
    (a.displayName || a.id).localeCompare(b.displayName || b.id));
}

export async function domainIndex({identity}, cfg) {
  const warnings = [];
  const domains = await discover(identity, cfg.tenancy_ocid, (label, error) =>
    warnings.push(error ? label + ' · ' + reason(error) : label));
  return {items: domains.map(d => ({
    id: d.id, name: d.displayName || d.name || d.id, type: isPrimary(d) ? 'DEFAULT' : d.type || null,
    state: d.lifecycleState || null, created: toDate(d.timeCreated), region: d.homeRegion || null,
    compartmentId: d.compartmentId, compartment: d.compartmentName, license: d.licenseType || null
  })), warnings};
}

export async function readScim(client, resource, attributes, consume) {
  const method = resource === 'users' ? 'listUsers' : 'listApiKeys';
  let startIndex = 1;
  for (;;) {
    const response = await client[method]({startIndex, count: 100, attributes});
    const data = response?.[resource];
    const total = data?.totalResults;
    const rows = data?.resources ?? (total === 0 ? [] : null);
    if (!Array.isArray(rows) || (data.startIndex != null && data.startIndex !== startIndex) ||
        (total != null && (!Number.isSafeInteger(total) || total < 0))) {
      throw new Error('Invalid SCIM page');
    }
    for (const row of rows) consume(row);
    startIndex += rows.length;
    if (total != null ? startIndex > total : rows.length < 100) return;
    if (!rows.length) throw new Error('Incomplete SCIM page');
  }
}

export const readDomain = (client, consume) => readScim(client, 'apiKeys', 'fingerprint,user,meta', consume);

export async function readIamKeys(identity, userId, consume) {
  const {items, opcNextPage} = await identity.listApiKeys({userId});
  if (!Array.isArray(items)) throw new Error('Invalid key list');
  for (const key of items) consume(key);
  if (opcNextPage) throw new Error('Incomplete key list');
}

export async function individualKeys(identity, ocids, consume) {
  const failed = [];
  await pool([...ocids], async id => {
    try { await readIamKeys(identity, id, key => consume(id, key)); }
    catch (e) { failed.push([id, e]); }
  });
  return failed;
}

export function keyMetadata(userId, key, cfg) {
  const fingerprint = key.fingerprint;
  if (!userId || typeof fingerprint !== 'string' || !normalize(fingerprint)) return null;
  return {
    userId, fingerprint, state: key.lifecycleState || null,
    created: toDate(key.timeCreated ?? key.meta?.created),
    current: userId === cfg.user_ocid && normalize(fingerprint) === normalize(cfg.fingerprint)
  };
}
