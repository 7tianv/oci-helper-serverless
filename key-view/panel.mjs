// Use the host app's Vue runtime, dialog, buttons and authenticated request helper.
export function createKeyPanel({h, ref, Button, Dialog, KeyIcon, api, notify}) {
  return {
    name: 'SigningKeyInventory',
    props: {cfgId: {type: String, required: true}},
    setup(props) {
      const open = ref(false);
      const busy = ref(false);
      const error = ref('');
      const result = ref(null);
      const filter = ref('');
      let pending;

      function close() {
        pending?.abort();
        pending = null;
        open.value = false;
        result.value = null;
        filter.value = '';
        busy.value = false;
      }

      async function load() {
        pending?.abort();
        const request = pending = new AbortController();
        open.value = true;
        busy.value = true;
        error.value = '';
        result.value = null;
        try {
          const data = await api.signingKeys(props.cfgId, request.signal);
          if (pending !== request) return;
          if (!Array.isArray(data.items) || !Array.isArray(data.warnings)) {
            throw new Error('接口返回格式异常，请检查前后端版本。');
          }
          result.value = data;
        } catch (e) {
          if (pending === request) error.value = e.message || '加载失败，请重试。';
        } finally {
          if (pending === request) busy.value = false;
        }
      }

      const button = (label, onClick, attrs = {}) =>
        h(Button, {size: 'sm', onClick, ...attrs}, {default: () => label});

      async function copy(text) {
        try {
          await navigator.clipboard.writeText(text);
          notify('已复制指纹', 'success');
        } catch { notify('复制失败，请手动选择指纹', 'error'); }
      }

      function card(key) {
        return h('li', {key: key.userId + '/' + key.fingerprint,
          class: 'rounded-lg bg-white/[0.03] px-3 py-2 ring-1 ring-white/10 space-y-2'}, [
          h('div', {class: 'flex flex-wrap items-center gap-2'}, [
            h('strong', {class: 'break-all text-sm text-slate-200', title: key.userId}, key.name),
            h('span', {class: 'break-all text-xs text-slate-400'}, key.domain),
            key.current && h('span', {class: 'text-xs text-sky-300'}, '当前配置使用')
          ]),
          h('div', {class: 'flex items-center gap-2'}, [
            h('code', {class: 'flex-1 break-all font-mono text-xs text-slate-200'}, key.fingerprint),
            button('复制指纹', () => copy(key.fingerprint), {variant: 'ghost'})
          ]),
          h('div', {class: 'flex flex-wrap items-center gap-2 text-xs text-slate-400'}, [
            h('span', {class: key.state === 'ACTIVE' ? 'text-emerald-300' : ''},
              key.state || '状态未提供'),
            h('span', null, '创建时间 ' + (key.created
              ? new Date(key.created).toLocaleString('zh-CN', {hour12: false}) : '—'))
          ])
        ]);
      }

      function content() {
        if (busy.value) return h('p', {role: 'status'}, '正在查询用户和身份域…');
        if (error.value) return h('p', {role: 'alert'}, error.value);
        if (!result.value) return null;
        const {items, warnings} = result.value;
        const needle = filter.value.trim().toLowerCase();
        const filtered = items.filter(k => [k.name, k.userId, k.domain, k.fingerprint, k.state]
          .some(v => v?.toLowerCase().includes(needle)));
        const count = new Set(items.map(k => k.userId)).size;
        return h('div', {class: 'space-y-3 text-sm text-slate-300'}, [
          h('div', {class: 'flex flex-wrap items-center gap-2', role: 'status'}, [
            h('strong', null, (warnings.length ? '已查到 ' : '共 ') + items.length + ' 把密钥'),
            h('span', {class: 'text-xs text-slate-400'}, '涉及 ' + count + ' 位用户')
          ]),
          warnings.length > 0 && h('div', {role: 'alert', class: 'text-xs text-amber-300 break-all'}, [
            h('p', null, '部分范围未能确认，数量可能不完整。'),
            ...warnings.map(w => h('p', {key: w}, w))
          ]),
          items.length > 0 && h('input', {
            type: 'search', 'aria-label': '筛选密钥', placeholder: '搜索用户、身份域、指纹或状态',
            class: 'w-full rounded-lg bg-white/[0.03] px-3 py-2 ring-1 ring-white/10',
            value: filter.value, onInput: event => { filter.value = event.target.value; }
          }),
          filtered.length
            ? h('ul', {class: 'space-y-3'}, filtered.map(card))
            : h('p', null, items.length ? '没有匹配的密钥。' :
              warnings.length ? '未获取到密钥，请检查以上提示。' : '当前可见范围内没有 API 签名密钥。')
        ]);
      }

      return () => h('div', null, [
        h(Button, {variant: 'secondary', onClick: load, disabled: !props.cfgId},
          {default: () => [h(KeyIcon, {class: 'size-3.5'}), '查看全部密钥']}),
        h(Dialog, {
          title: 'API 签名密钥', modelValue: open.value, 'onUpdate:modelValue': close,
          description: '当前租户中有权查看的密钥。仅显示指纹和基本信息。',
          width: 'max-w-2xl'
        }, {
          default: content,
          footer: () => h('div', {class: 'flex justify-end gap-2'}, [
            button('刷新', load, {loading: busy.value}), button('关闭', close, {variant: 'primary'})
          ])
        })
      ]);
    }
  };
}
