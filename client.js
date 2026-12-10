// dsh-ledger 的浏览器半身：在「插件」页的账本详情页里画出设置与产品介绍。
// 设置值走 configForms（Host 端 Config 的 volatile 字段），改动即写入 profile 的 patch。
window.__ModuleLoader__.load({
  id: 'dsh-ledger',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const NS = 'dsh-ledger';

    const C = {
      text: 'var(--dsw-alias-label-primary, #1f2329)',
      dim: 'var(--dsw-alias-label-secondary, #6b7280)',
      faint: 'var(--dsw-alias-label-caption, #9aa1ad)',
      line: 'var(--dsw-alias-border-l2, #e9ebef)',
      pill: 'var(--dsw-alias-bg-module-platform, #f2f3f5)',
      card: 'var(--dsw-alias-bg-layer-1, #fbfbfc)',
      warn: '#a0522d',
    };

    const DEFAULTS = {
      remindEntry: 'all', handoffSource: true,
      thresholdUnit: 'value', threshold: 20, thresholdPercent: 20, remindMode: 'both',
      autoHandoff: true, pickCount: 10, withGoal: true,
    };

    const rowStyle = {
      display: 'flex', alignItems: 'center', justifyContent: 'space-between',
      gap: 20, padding: '11px 0', borderBottom: '1px solid ' + C.line,
    };
    const labelStyle = { fontSize: 14, color: C.text };
    const descStyle = { fontSize: 12.5, color: C.dim, marginTop: 2 };
    const lockedStyle = { fontSize: 13, color: C.dim, whiteSpace: 'nowrap' };
    const selectStyle = (disabled) => ({
      appearance: 'none', border: 0, borderRadius: 999, minWidth: 120,
      padding: '7px 30px 7px 14px', font: 'inherit', fontSize: 13, textAlign: 'center',
      color: C.text, background: C.pill, cursor: disabled ? 'default' : 'pointer',
      opacity: disabled ? 0.55 : 1,
      backgroundImage: "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6'%3E%3Cpath d='M1 1l4 4 4-4' stroke='%237a8290' fill='none' stroke-width='1.4'/%3E%3C/svg%3E\")",
      backgroundRepeat: 'no-repeat', backgroundPosition: 'right 12px center',
    });
    const inputStyle = (disabled) => ({
      width: 100, border: '1px solid ' + C.line, borderRadius: 8, padding: '7px 10px',
      font: 'inherit', fontSize: 13, textAlign: 'right', color: C.text, background: 'transparent',
      opacity: disabled ? 0.55 : 1,
    });
    const tagStyle = {
      fontSize: 11, color: C.faint, border: '1px solid ' + C.line,
      borderRadius: 4, padding: '1px 6px', marginLeft: 8, fontWeight: 400,
    };

    function Row(props) {
      return h('div', { style: rowStyle },
        h('div', null,
          h('div', { style: labelStyle },
            props.label,
            props.tag ? h('span', { style: tagStyle }, props.tag) : null),
          props.desc ? h('div', { style: descStyle }, props.desc) : null),
        h('div', { style: { flex: '0 0 auto' } }, props.children));
    }

    function Select(props) {
      return h('select', {
        value: String(props.value),
        disabled: props.disabled,
        onChange: (e) => props.onChange(e.target.value),
        style: selectStyle(props.disabled),
        'aria-label': props.label,
      }, props.options.map((o) => h('option', { key: o[0], value: o[0] }, o[1])));
    }

    function Group(props) {
      return h('section', { style: { marginTop: 26 } },
        h('h3', {
          style: { fontSize: 15, fontWeight: 600, margin: '0 0 4px', color: C.text },
        }, props.title),
        props.children);
    }

    function Page(props) {
      const t = props.t || ((key) => key);
      const form = props.form;
      const snap = React.useSyncExternalStore(
        (cb) => form.subscribe(cb),
        () => form.getSnapshot(),
        () => form.getSnapshot(),
      );
      const value = { ...DEFAULTS, ...((snap && snap.value) || {}) };
      const ready = snap && snap.status === 'ready';
      const locked = !ready || !snap.writable;
      const [err, setErr] = React.useState(null);
      const [note, setNote] = React.useState('');
      const [pendingNote, setPendingNote] = React.useState('');
      const [confirmOpen, setConfirmOpen] = React.useState(false);
      const [st, setSt] = React.useState(null);
      const [refs, setRefs] = React.useState([]);
      const [report, setReport] = React.useState(null);
      const pullRefs = () => fetch('/dsh-ledger/references').then((r) => r.json()).then((j) => {
        if (j && j.ok) { setRefs(j.references || []); setReport(j.report || null); }
        else if (j && j.error) setErr(t('refsTitle') + ': ' + j.error);
      }).catch((e) => setErr(t('refsTitle') + ': ' + e.message));
      React.useEffect(() => {
        let alive = true;
        const pull = () => fetch('/dsh-ledger/status').then((r) => r.json()).then((j) => {
          if (!alive) return;
          setSt(j);
          if (j && j.pending === false) setPendingNote('');
        }).catch(() => {});
        pull();
        pullRefs();
        const timer = setInterval(() => { pull(); pullRefs(); }, 5000);
        return () => { alive = false; clearInterval(timer); };
      }, []);
      const reviewRefs = () => fetch('/dsh-ledger/references', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'review' }),
      }).then((r) => r.json()).then((j) => {
        if (!j.ok) { setErr(t('refsTitle') + ': ' + (j.error || '未知错误')); return pullRefs(); }
        const added = (j.added || []);
        const removed = (j.removed || []);
        let msg = added.length ? t('reportAdded') + '：' + added.map((a) => a.file + '（' + a.lines + t('lines') + '）').join('、') : '没有可加入的参考文件';
        if (removed.length) msg += '；已清理不存在的引用：' + removed.join('、');
        setNote(msg);
        return pullRefs();
      }).catch((e) => setErr(t('refsTitle') + ': ' + e.message));
      const delRef = (file) => fetch('/dsh-ledger/references', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'delete', file }),
      }).then((r) => r.json()).then((j) => { if (!j.ok) setErr(t('refsTitle') + ': ' + (j.error || '未知错误')); else setNote('已删除：' + file); return pullRefs(); }).catch((e) => setErr(t('refsTitle') + ': ' + e.message));
      const doLoad = () => {
        fetch('/dsh-ledger/load', { method: 'POST' }).then((r) => r.json()).then((j) => {
          if (j && j.ok && j.pending) { setErr(null); setNote(''); setPendingNote('点完在会话窗口发一条消息即可。这条消息会正常发出，弹窗在它进模型前先问。'); }
          else if (j && j.ok) { setErr(null); setPendingNote(''); setNote(t('loadHistory') + '：' + (j.file || '已加载')); }
          else setErr(t('loadHistory') + ': ' + ((j && j.error) || '未知错误'));
          fetch('/dsh-ledger/status').then((r) => r.json()).then(setSt).catch(() => {});
        }).catch((e) => setErr(t('loadHistory') + ': ' + e.message));
      };
      const loadHistory = () => setConfirmOpen(true);
      const write = (field, next) => {
        form.set(field, next).then((ok) => {
          setErr(ok ? null : t('writeRefused'));
        }).catch(() => setErr(t('writeRefused')));
      };
      const set = (field, next) => { if (!locked) write(field, next); };

      const unitValue = value.thresholdUnit === 'percent' ? value.thresholdPercent : value.threshold;

      return h('div', { style: { fontSize: 14, color: C.text, paddingBottom: 8 } },

        st && st.disabled
          ? h('div', {
              style: {
                border: '1px solid #c0392b', background: '#fff8f6', borderRadius: 8,
                padding: '12px 16px', marginBottom: 18, fontSize: 13.5,
              },
            }, t('disabledBanner'))
          : null,

        note
          ? h('div', {
              style: {
                border: '1px solid #cfe0ff', background: '#f2f7ff', borderRadius: 8,
                padding: '8px 12px', marginBottom: 16, fontSize: 13, wordBreak: 'break-all',
              },
            }, note)
          : null,

        h(Group, { title: t('g1') },
          h(Row, {
            label: t('remindEntry'), desc: t('remindEntryDesc'),
          }, h(Select, {
            label: t('remindEntry'), value: value.remindEntry, disabled: locked,
            onChange: (v) => set('remindEntry', v),
            options: [['all', t('all')], ['over', t('overOnly')], ['none', t('none')]],
          }))),

        h(Group, { title: t('g2') },
          h(Row, {
            label: t('threshold'), desc: t('thresholdDesc'),
          }, h('div', { style: { display: 'flex', alignItems: 'center', gap: 9 } },
            h('span', {
              style: {
                width: 0, height: 0, borderLeft: '5px solid transparent',
                borderRight: '5px solid transparent', borderBottom: '9px solid ' + C.faint,
                opacity: 0.55,
              },
            }),
            h('input', {
              type: 'number', value: unitValue, disabled: locked, readOnly: locked,
              onChange: (e) => set('threshold', Math.max(10, Math.min(100, Number(e.target.value) || 20))),
              style: inputStyle(locked), 'aria-label': t('threshold'),
            }),
            h('span', { style: { fontSize: 13, color: C.dim, minWidth: 14 } },
              value.thresholdUnit === 'percent' ? '%' : t('wan')))),
          h(Row, {
            label: t('remindMode'), desc: t('remindModeDesc'),
          }, h(Select, {
            label: t('remindMode'), value: value.remindMode, disabled: locked,
            onChange: (v) => set('remindMode', v),
            options: [['both', t('both')], ['page', t('pageOnly')], ['message', t('messageOnly')]],
          }))),

        h(Group, { title: t('g3') },
          h(Row, { label: t('pickCount'), desc: t('pickCountDesc') },
            h(Select, {
              label: t('pickCount'), value: String(value.pickCount), disabled: locked,
              onChange: (v) => set('pickCount', Number(v)),
              options: [['5', '5'], ['10', '10'], ['20', '20']],
            })),
          h(Row, { label: t('withGoal'), desc: t('withGoalDesc') },
            h(Select, {
              label: t('withGoal'), value: value.withGoal ? 'on' : 'off', disabled: locked,
              onChange: (v) => set('withGoal', v === 'on'),
              options: [['on', t('on')], ['off', t('off')]],
            }))),

        h(Group, { title: t('g4') },
          h(Row, { label: t('readOnly'), desc: t('readOnlyDesc') },
            h('span', { style: lockedStyle }, t('readOnlyTag'))),
          h(Row, { label: t('location'), desc: t('locationDesc') },
            h('span', { style: { fontSize: 13, color: C.dim } },
              h('code', {
                style: {
                  background: C.pill, borderRadius: 4, padding: '1px 5px', fontSize: 12.5,
                  fontFamily: '"Cascadia Mono", Consolas, monospace',
                },
              }, (st && st.file) ? st.file : '.dsh-ledger/ledger.jsonl'), ' · ' + t('fixed'))),
          h(Row, { label: t('loadHistory'), desc: t('loadHistoryDesc') },
            h('button', {
              onClick: loadHistory,
              style: {
                border: 0, borderRadius: 999, padding: '7px 16px', font: 'inherit',
                fontSize: 13, cursor: 'pointer', color: '#fff', background: '#1f2329',
              },
            }, (st && st.loaded) ? t('loadedBtn') : t('loadHistory'))),
          pendingNote ? h('div', {
                style: {
                  border: '1px solid #cfe0ff', background: '#f2f7ff', borderRadius: 8,
                  padding: '8px 12px', marginTop: 10, fontSize: 13, wordBreak: 'break-all',
                },
              }, pendingNote)
            : null),
        h(Group, { title: t('refsTitle') },
          refs.length === 0
            ? h('div', { style: { fontSize: 13, color: C.dim, padding: '8px 0' } }, t('refsEmpty'))
            : refs.map((r) => h('div', {
                key: r.file,
                style: {
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                  gap: 12, padding: '8px 0', borderBottom: '1px solid ' + C.line,
                },
              },
              h('span', { style: { fontSize: 13, color: C.text, wordBreak: 'break-all' } },
                r.file + ' · ' + r.lines + t('lines')),
              h('button', {
                onClick: () => delRef(r.file),
                style: { border: 0, background: 'transparent', color: C.warn, cursor: 'pointer', fontSize: 13 },
              }, t('del')))),
          report && report.added && report.added.length
            ? h('div', { style: { marginTop: 10, fontSize: 12.5, color: C.dim } },
                t('reportAdded') + '：' + report.added.map((a) => a.file + '（' + a.lines + t('lines') + '）').join('、'))
            : null,
          report && report.removed && report.removed.length
            ? h('div', { style: { marginTop: 6, fontSize: 12.5, color: C.warn } },
                '已清理不存在的引用：' + report.removed.join('、'))
            : null,
          h('div', { style: { marginTop: 12 } },
            h('button', {
              onClick: reviewRefs,
              style: {
                border: 0, borderRadius: 999, padding: '7px 16px', font: 'inherit',
                fontSize: 13, cursor: 'pointer', color: '#fff', background: '#7a8290',
              },
            }, t('reviewRefs')))),

        err ? h('div', { style: { marginTop: 12, fontSize: 12.5, color: C.warn } }, err) : null,

        confirmOpen ? h('div', {
          style: {
            position: 'fixed', inset: 0, background: 'rgba(15,18,23,.35)',
            display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 9999,
          },
          onClick: () => setConfirmOpen(false),
        }, h('div', {
          style: {
            background: '#fff', borderRadius: 12, padding: '18px 20px', width: 'min(400px, 88vw)',
            boxShadow: '0 10px 40px rgba(0,0,0,.22)',
          },
          onClick: (e) => e.stopPropagation(),
        },
          h('div', { style: { fontSize: 15, fontWeight: 600, color: C.text } }, '要重载 DSH 会话历史吗？'),
          h('div', { style: { fontSize: 12.5, color: C.dim, margin: '6px 0 16px' } }, '其他答案默认「稍后」'),
          h('div', { style: { display: 'flex', gap: 10, justifyContent: 'flex-end' } },
            h('button', {
              onClick: () => { setConfirmOpen(false); doLoad(); },
              style: {
                border: 0, borderRadius: 999, padding: '8px 16px', font: 'inherit',
                fontSize: 13, cursor: 'pointer', color: '#fff', background: '#1f2329',
              },
            }, '重载 DSH 会话历史'),
            h('button', {
              onClick: () => setConfirmOpen(false),
              style: {
                border: '1px solid ' + C.line, borderRadius: 999, padding: '8px 16px', font: 'inherit',
                fontSize: 13, cursor: 'pointer', color: C.text, background: '#fff',
              },
            }, '稍后'))))
        : null);
    }

    const zh = {
      g1: '入口与可见性', g2: '上下文提醒', g3: '临时记录', g4: '历史记录',
      remindEntry: '上下文提醒', remindEntryDesc: '到线时在对话结尾说一句',
      all: '全部', overOnly: '仅超线', none: '不显示',
      threshold: '提醒阈值', thresholdDesc: '默认 20 万；点左边三角切百分比，默认 20%',
      wan: '万',
      remindMode: '提醒方式', remindModeDesc: '消息会占几行上下文，页面提示不占',
      both: '页面 + 消息', pageOnly: '仅页面', messageOnly: '仅消息',
      pickCount: '临时记录内最多存几条', pickCountDesc: '条数越多越占 token',
      withGoal: '带目标', withGoalDesc: '多带最近 3 条 goal 条目，并附上最新的「还差什么」',
      on: '开', off: '关',
      readOnly: '提示', readOnlyDesc: '为保证运行正常，请不要更改历史记录文件的内容，若执意修改，后果自负',
      readOnlyTag: '只读',
      location: '存放目录', locationDesc: '历史记录的位置', fixed: '默认，不可改',
      locked: '锁定 · 不可改',
      disabledBanner: '插件停用中。若想使用该插件，请点击「重载 DSH 会话历史」重新授权。',
      loadHistory: '重载 DSH 会话历史',
      loadHistoryDesc: '重新记录一次当前 DSH 中正在运行的会话窗口的历史（插件内有去重功能，不会造成同一消息的重复记录）。也是重新进行授权的入口。',
      loadedBtn: '重载一次',
      refsTitle: '参考文件',
      refsEmpty: '还没有参考文件。',
      lines: ' 行',
      del: '删除',
      reviewRefs: '审查同名文件，以增加参考文件',
      reportAdded: '审查通过，参考文件增加',
      unavailable: '暂不可用',
      features: '产品介绍',
      f1t: '每轮落账', f1d: ' — 谁说的、做到哪、目标是什么、还有什么没结，落一行，带出处行号。',
      f2t: '新窗口先交接再答', f2d: ' — 第一轮自动读上一窗口的账，先写交接再回答，不靠用户提醒。',
      f3t: '交接不生成卡', f3d: ' — 规则挑账行，不调模型；0 秒、几百 token。',
      f4t: '改判留痕', f4d: ' — 记错了追加墓碑，原行留着；下个窗口看得到「这条已作废」。',
      f5t: '每条可核', f5d: ' — 账行带 src，能翻到原文；不是模型转述的卡。',
      f6t: '上下文到线提醒', f6d: ' — 默认 20 万，用户可改；只在这个插件里，不碰宿主设置。',
      f7t: '只服务 DSH 窗口', f7d: ' — 不跨模型、不组队、不做多 agent；后台辅助，不占界面。',
      tagline: '下一个窗口直接读上一个窗口的账，先交接再回答；不是一份总结，是每条带出处的账行。',
      writeRefused: '这一项没写进去（Host 拒绝了，或当前只读）',
      loading: '读取中…',
    };

    const en = {
      g1: 'Entry and visibility', g2: 'Context warning', g3: 'Temporary record', g4: 'History',
      remindEntry: 'Context warning', remindEntryDesc: 'Say a line at the end of the reply when over the line',
      all: 'All', overOnly: 'Over only', none: 'Hidden',
      threshold: 'Warning threshold', thresholdDesc: 'Default 200K; use the left triangle to switch to percent, default 20%',
      wan: 'K',
      remindMode: 'Warning channel', remindModeDesc: 'A message costs context lines; a page hint does not',
      both: 'Page + message', pageOnly: 'Page only', messageOnly: 'Message only',
      pickCount: 'Max lines kept in the temporary record', pickCountDesc: 'More lines cost more tokens',
      withGoal: 'Carry the goal', withGoalDesc: 'Carry the newest 3 goal rows, with their latest progress',
      on: 'On', off: 'Off',
      readOnly: 'Note', readOnlyDesc: 'Do not change the history file; if you do, it is at your own risk',
      readOnlyTag: 'Read-only',
      location: 'Location', locationDesc: 'Where the history file lives', fixed: 'default, fixed',
      locked: 'Locked',
      disabledBanner: 'The plugin is stopped. To use it, click "Reload DSH session history" and authorize again.',
      loadHistory: 'Reload DSH session history',
      loadHistoryDesc: 'Records the currently running DSH session windows again (deduplicated, so no message is written twice). It is also where you re-authorize.',
      loadedBtn: 'Reload again',
      refsTitle: 'Reference files',
      refsEmpty: 'No reference files yet.',
      lines: ' lines',
      del: 'Delete',
      reviewRefs: 'Review same-name files to add references',
      reportAdded: 'Review passed, references added',
      unavailable: 'Unavailable',
      features: 'What it does',
      f1t: 'One line per turn', f1d: ' — who said it, where it got to, the goal, what is left, with a source line.',
      f2t: 'Handoff before answering', f2d: ' — the first turn reads the previous window ledger and writes the handoff first.',
      f3t: 'No generated card', f3d: ' — rules pick ledger lines, no model call; 0s and a few hundred tokens.',
      f4t: 'Corrections leave a mark', f4d: ' — a wrong line gets a tombstone; the original stays.',
      f5t: 'Every line can be checked', f5d: ' — lines carry src, pointing back at the original text.',
      f6t: 'Context warning', f6d: ' — default 200K, editable; inside this plugin only.',
      f7t: 'Only for DSH windows', f7d: ' — no cross-model, no teams, no multi-agent; a background helper.',
      tagline: 'The next window reads the previous window ledger and answers after the handoff.',
      writeRefused: 'Not saved (the Host refused or the value is read-only)',
      loading: 'Loading…',
    };

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        const t = ctx.locale.bind(NS);
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-ledger: dictionaries');
        const form = ctx.configForms.get(NS);
        ctx.effect(
          () => ctx.configForms.whileServed([NS], () => ctx.slots.inject('plugins.bundle.config', () =>
            ctx.slots.register({
              name: 'plugins.bundle.config',
              key: NS,
              locale: NS,
            }, (props) => h(Page, { ...props, t, form })))),
          'dsh-ledger: config page',
        );
      },
    };
  },
});
