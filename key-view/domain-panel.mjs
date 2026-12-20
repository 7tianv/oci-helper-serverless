// Mounted alongside the existing read-only signing-key dialog.
export function createDomainPanel({h, ref, Button, Dialog, Icon, api, notify}) {
  const date = value => value ? new Date(value).toLocaleString('zh-CN', {hour12:false}) : '未提供';
  const muted = 'text-xs text-slate-400 break-all';
  const warning = 'text-xs text-amber-300 break-all';
  const mfa = {ENABLED:'已启用', DISABLED:'已停用', ENROLLED:'已注册', UN_ENROLLED:'未注册', IGNORED:'已跳过'};
  const count = (n, done) => done ? String(n) : n ? '至少 ' + n : '未知';
  const short = (label, onClick, attrs = {}) =>
    h(Button, {size:'sm', onClick, ...attrs}, {default: () => label});
  const line = (label, value) => h('p', {class: muted}, [label + '　', h('span', {class:'text-slate-200'}, value)]);
  const alerts = list => list?.length ? h('div', {role:'alert', class:warning},
    list.map(text => h('p', null, text))) : null;
  return {
    name: 'DomainInventory',
    props: {cfgId: {type:String, required:true}},
    setup(props) {
      const open = ref(false), busy = ref(false), filter = ref('');
      const index = ref(null), details = ref({}), expanded = ref(new Set()), error = ref('');
      let pending;
      function close() {
        pending?.abort();
        pending = null;
        open.value = busy.value = false;
        index.value = null;
        details.value = {};
        filter.value = error.value = '';
        expanded.value.clear();
      }
      async function load() {
        pending?.abort();
        const request = pending = new AbortController();
        const cfg = props.cfgId;
        open.value = busy.value = true;
        error.value = '';
        index.value = null;
        details.value = {};
        try {
          const result = await api.domains(cfg, request.signal);
          if (pending !== request) return;
          if (!Array.isArray(result.items) || !Array.isArray(result.warnings)) throw new Error('身份域列表格式异常');
          index.value = result;
          let next = 0;
          // A failure in one domain must not block the rest of the directory.
          const worker = async () => {
            while (pending === request && next < result.items.length) {
              const domain = result.items[next++];
              try {
                const data = await api.domainDetail(cfg, domain.id, domain.compartmentId, request.signal);
                if (pending !== request) return;
                if (data.id !== domain.id || ![data.users, data.keys, data.warnings].every(Array.isArray)) {
                  throw new Error('身份域详情格式异常');
                }
                details.value[domain.id] = data;
              } catch (e) {
                if (pending === request) details.value[domain.id] = {error:e.message || '详情读取失败'};
              }
            }
          };
          await Promise.all([worker(), worker()]);
        } catch (e) {
          if (pending === request) error.value = e.message || '身份域列表读取失败';
        } finally {
          if (pending === request) busy.value = false;
        }
      }
      async function copy(value) {
        try { await navigator.clipboard.writeText(value); notify('已复制指纹', 'success'); }
        catch { notify('复制失败，请手动选择指纹', 'error'); }
      }
      function keyRow(k) {
        return h('div', {key:k.userId + '/' + k.fingerprint, class:'space-y-1'}, [
          h('div', {class:'flex items-center gap-2'}, [
            h('code', {class:'flex-1 text-xs break-all text-slate-200'}, k.fingerprint),
            short('复制指纹', () => copy(k.fingerprint), {variant:'ghost'})
          ]),
          h('p', {class:muted}, [
            k.current && h('span', {class:'text-sky-300'}, '当前配置使用 · '),
            (k.state || '状态未提供') + ' · 创建于 ' + date(k.created)
          ])
        ]);
      }
      function userRow(user, keys, complete) {
        const groups = user.groups ? user.groups.join('、') || '无' : '未返回';
        return h('li', {key:user.id, class:'space-y-1 rounded-lg bg-white/[0.03] px-3 py-2 break-all'}, [
          h('div', {class:'flex flex-wrap items-center gap-2'}, [
            h('strong', {class:'text-slate-200', title:user.id}, user.name),
            h('span', {class:user.state === 'ACTIVE' ? 'text-xs text-emerald-300' : muted}, user.state || '状态未提供')
          ]),
          line('当前邮箱', user.email || '未返回'), line('用户组', groups),
          line('MFA', mfa[user.mfa] || '未知'), line('创建时间', date(user.created)),
          line('签名密钥', count(keys.length, complete) + (complete || keys.length ? ' 把' : '')),
          ...keys.map(keyRow)
        ]);
      }
      function domainRow(d, needle) {
        const data = details.value[d.id];
        const ready = !!data && !data.error;
        const complete = ready && data.usersComplete && data.keysComplete && !data.warnings.length;
        const status = !data ? '查询中…' : data.error ? '读取失败' : complete ? '成功' : '部分可见';
        const matches = values => values.some(v => String(v || '').toLowerCase().includes(needle));
        const hit = !needle || matches([d.name, d.id, d.compartment, d.region, d.type, status]);
        const shown = expanded.value.has(d.id) || (!!needle && !hit);
        const owned = new Map(), users = [], other = [];
        if (ready && shown) {
          for (const key of data.keys) {
            if (!owned.has(key.userId)) owned.set(key.userId, []);
            owned.get(key.userId).push(key);
          }
          for (const user of data.users) {
            const keys = owned.get(user.id) || [];
            owned.delete(user.id);
            if (hit || matches([user.name, user.email, user.id, ...(user.groups || []), ...keys.map(k => k.fingerprint)])) {
              users.push(userRow(user, keys, data.keysComplete));
            }
          }
          for (const keys of owned.values()) for (const k of keys) {
            if (hit || matches([k.name, k.userId, k.fingerprint])) other.push(h('li', null, [line('密钥所属用户', k.name), keyRow(k)]));
          }
        }
        if (!hit && !users.length && !other.length) return null;
        const toggle = () => {
          if (!hit) filter.value = '';
          if (shown) expanded.value.delete(d.id);
          else expanded.value.add(d.id);
        };
        const counts = ready ? '用户 ' + count(data.users.length, data.usersComplete) +
          '　密钥 ' + count(data.keys.length, data.keysComplete) : '用户 未知　密钥 未知';
        return h('li', {key:d.id, class:'rounded-lg ring-1 ring-white/10 px-3 py-2 space-y-2'}, [
          h('button', {type:'button', class:'w-full text-left space-y-1', 'aria-expanded':shown, onClick:toggle}, [
            h('span', {class:'flex items-center gap-2'}, [
              h('strong', {class:'flex-1 break-all text-slate-200'}, d.name),
              h('span', {class:complete ? 'text-xs text-emerald-300' : data ? warning : muted}, status),
              h('span', {class:'text-sky-300', 'aria-hidden':true}, shown ? '−' : '＋')
            ]),
            h('span', {class:'block ' + muted}, [
              d.type === 'DEFAULT' ? '默认域' : d.type === 'SECONDARY' ? '自定义域' : '身份域',
              ' · ' + d.compartment + ' · ' + (d.state || '状态未提供')
            ]),
            h('span', {class:'block text-xs text-slate-200'}, counts)
          ]),
          data?.error ? alerts([data.error]) : alerts(data?.warnings),
          shown && h('div', {class:'space-y-2'}, [
            line('域 OCID', d.id), line('主区域', d.region || '未提供'),
            line('许可类型', d.license || '未提供'), line('创建时间', date(d.created)),
            ready && !data.users.length && data.usersComplete && h('p', {class:muted}, '当前可见范围内没有用户。'),
            (users.length || other.length) ? h('ul', {class:'space-y-2'}, [...users, ...other]) : null
          ])
        ]);
      }
      function content() {
        if (error.value) return alerts([error.value]);
        if (!index.value) return h('p', {role:'status'}, '正在查询根区间和子区间…');
        const {items, warnings} = index.value;
        const rows = items.map(d => domainRow(d, filter.value.trim().toLowerCase())).filter(Boolean);
        const finished = Object.values(details.value);
        const incomplete = warnings.length || finished.some(d => d.error || d.warnings.length || !d.keysComplete || !d.usersComplete);
        return h('div', {class:'text-sm text-slate-300 space-y-3'}, [
          h('div', {role:'status', class:'flex flex-wrap gap-2 items-center'}, [
            h('strong', null, '已发现 ' + items.length + ' 个身份域'),
            items.length > 0 && h('span', {class:muted}, '已查询 ' + finished.length + ' / ' + items.length)
          ]),
          !!incomplete && h('p', {class:warning}, '部分范围未能确认，数量可能不完整。'),
          alerts(warnings),
          items.length > 0 && h('input', {type:'search', 'aria-label':'筛选身份域',
            placeholder:'搜索身份域、用户、邮箱、组或指纹', value:filter.value,
            class:'w-full rounded-lg bg-white/[0.03] px-3 py-2 ring-1 ring-white/10',
            onInput:event => {filter.value = event.target.value;}}),
          rows.length ? h('ul', {class:'space-y-3'}, rows) :
            h('p', null, !items.length ? '未发现可见的身份域。' : busy.value ? '仍在查询详情…' : '没有匹配的记录。')
        ]);
      }
      return () => h('div', {onVnodeUnmounted:close}, [
        h(Button, {onClick:load, disabled:!props.cfgId}, {default:() => [h(Icon, {class:'size-3.5'}), '身份域管理']}),
        h(Dialog, {title:'身份域管理', modelValue:open.value, 'onUpdate:modelValue':close, width:'max-w-2xl',
          description:'点开身份域查看用户、当前邮箱、用户组和 API 签名密钥。仅显示当前配置有权读取的信息。'}, {
          default:content,
          footer:() => h('div', {class:'flex justify-end gap-2'}, [
            short('刷新', load, {loading:busy.value}), short('关闭', close, {variant:'primary'})
          ])
        })
      ]);
    }
  };
}
