import test from 'node:test';
import assert from 'node:assert/strict';
import { normalize } from '../src/model.mjs';
import { chain } from './helpers.mjs';

// 接受原始 JSON，也接受已经 normalize 过的结果（避免测试里再包一层）。
const errs = (raw) => {
  if (raw && typeof raw === 'object' && 'ok' in raw && Array.isArray(raw.errors)) {
    assert.equal(raw.ok, false, '本用例应当被判为不合法');
    return raw.errors;
  }
  const r = normalize(raw);
  assert.equal(r.ok, false, '本用例应当被判为不合法');
  return r.errors;
};
const hasPath = (errors, path) => errors.some((e) => e.path === path);

test('model: 最小合法拓扑', () => {
  const r = normalize(chain('a', [{ to: 'b', timeoutMs: 100 }], { deadlineMs: 1000 }));
  assert.equal(r.ok, true);
  assert.equal(r.topology.entry, 'a');
  assert.equal(r.topology.nodes.a.calls[0].attempts, 1);
});

test('model: 顶层未知字段报错（防止拼错整段被忽略）', () => {
  const r = normalize({ ...chain('a', [{ to: 'b', timeoutMs: 100 }]), deadLineMs: 100 });
  assert.equal(r.ok, false);
  assert.ok(hasPath(r.errors, '$.deadLineMs'));
});

test('model: 节点未知字段报错', () => {
  const r = normalize({ entry: 'a', nodes: { a: { calls: [], retries: [] }, b: { calls: [] } } });
  assert.ok(hasPath(errs(r), '$.nodes.a.retries'));
});

test('model: 调用未知字段报错 —— timeoutMS 大小写写错必须炸', () => {
  const r = normalize({ entry: 'a', nodes: { a: { calls: [{ to: 'b', timeoutMS: 300 }] }, b: { calls: [] } } });
  const errors = errs(r);
  assert.ok(hasPath(errors, '$.nodes.a.calls[0].timeoutMS'), '拼写错误必须报错，否则会静默变成「无超时」');
});

test('model: retry 里的未知字段报错', () => {
  const r = normalize({
    entry: 'a',
    nodes: { a: { calls: [{ to: 'b', timeoutMs: 100, retry: { attemps: 3 } }] }, b: { calls: [] } },
  });
  assert.ok(hasPath(errs(r), '$.nodes.a.calls[0].retry.attemps'));
});

test('model: entry 缺失 / nodes 为空', () => {
  assert.ok(hasPath(errs({ nodes: { a: { calls: [] } } }), '$.entry'));
  assert.ok(hasPath(errs({ entry: 'a', nodes: {} }), '$.nodes'));
});

test('model: version 只接受 1', () => {
  const r = normalize({ version: 2, entry: 'a', nodes: { a: { calls: [] } } });
  assert.ok(hasPath(errs(r), '$.version'));
});

test('model: deadlineMs 必须是正整数', () => {
  const base = { entry: 'a', nodes: { a: { calls: [] } } };
  assert.ok(hasPath(errs({ ...base, deadlineMs: 0 }), '$.deadlineMs'));
  assert.ok(hasPath(errs({ ...base, deadlineMs: 1.5 }), '$.deadlineMs'));
  assert.equal(normalize({ ...base, deadlineMs: 2000 }).topology.deadlineMs, 2000);
});

test('model: attempts 必须是正整数', () => {
  const mk = (attempts) => ({
    entry: 'a',
    nodes: { a: { calls: [{ to: 'b', timeoutMs: 100, retry: { attempts } }] }, b: { calls: [] } },
  });
  assert.ok(hasPath(errs(mk(0)), '$.nodes.a.calls[0].retry.attempts'));
  assert.ok(hasPath(errs(mk(2.5)), '$.nodes.a.calls[0].retry.attempts'));
  assert.equal(normalize(mk(3)).topology.nodes.a.calls[0].attempts, 3);
});

test('model: backoffMaxMs 小于 backoffMs 报错', () => {
  const r = normalize({
    entry: 'a',
    nodes: { a: { calls: [{ to: 'b', timeoutMs: 100, retry: { attempts: 2, backoffMs: 500, backoffMaxMs: 100 } }] }, b: { calls: [] } },
  });
  assert.ok(hasPath(errs(r), '$.nodes.a.calls[0].retry.backoffMaxMs'));
});

test('model: retryOn 里的未知条件报错', () => {
  const r = normalize({
    entry: 'a',
    nodes: { a: { calls: [{ to: 'b', timeoutMs: 100, retry: { attempts: 2, retryOn: ['banana'] } }] }, b: { calls: [] } },
  });
  assert.ok(hasPath(errs(r), '$.nodes.a.calls[0].retry.retryOn[0]'));
});

test('model: retryOn 支持 timeout/connect/5xx/4xx/数字状态码', () => {
  const r = normalize({
    entry: 'a',
    nodes: {
      a: { calls: [{ to: 'b', timeoutMs: 100, retry: { attempts: 2, retryOn: ['timeout', 'connect', '5xx', '4xx', 503] } }] },
      b: { calls: [] },
    },
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.topology.nodes.a.calls[0].retryOn, ['timeout', 'connect', '5xx', '4xx', 503]);
});

test('model: to 指向不存在的节点报错', () => {
  const r = normalize({ entry: 'a', nodes: { a: { calls: [{ to: 'ghost', timeoutMs: 100 }] } } });
  assert.ok(hasPath(errs(r), '$.nodes.a.calls[0].to'));
});

test('model: fanout 只接受 sequential/parallel', () => {
  const r = normalize({ entry: 'a', nodes: { a: { fanout: 'race', calls: [] } } });
  assert.ok(hasPath(errs(r), '$.nodes.a.fanout'));
});

test('model: 由 method 推导幂等性（GET 幂等，POST 非幂等）', () => {
  const get = normalize(chain('a', [{ to: 'b', timeoutMs: 100, method: 'get' }]));
  assert.equal(get.topology.nodes.a.calls[0].idempotent, true);
  const post = normalize(chain('a', [{ to: 'b', timeoutMs: 100, method: 'POST' }]));
  assert.equal(post.topology.nodes.a.calls[0].idempotent, false);
});

test('model: 显式 idempotent 覆盖 method 推导', () => {
  const r = normalize(chain('a', [{ to: 'b', timeoutMs: 100, method: 'POST', idempotent: true }]));
  assert.equal(r.topology.nodes.a.calls[0].idempotent, true);
});

test('model: 未声明 propagatesDeadline 默认不传播，并留下注记', () => {
  const r = normalize(chain('a', [{ to: 'b', timeoutMs: 100 }]));
  assert.equal(r.topology.nodes.a.calls[0].propagates, false);
  assert.ok(r.notes.some((n) => n.includes('不传播')), '默认值必须写进注记');
});

test('model: 显式声明 propagatesDeadline 时不再产生该注记', () => {
  const r = normalize(chain('a', [{ to: 'b', timeoutMs: 100, propagatesDeadline: true }]));
  assert.equal(r.topology.nodes.a.calls[0].propagates, true);
  assert.equal(r.notes.some((n) => n.includes('不传播')), false);
});

test('model: 不可达节点进注记，且不参与结论', () => {
  const r = normalize({
    entry: 'a',
    nodes: { a: { calls: [] }, orphan: { calls: [{ to: 'a', timeoutMs: 10 }] } },
  });
  assert.deepEqual(r.topology.unreachable, ['orphan']);
  assert.ok(r.notes.some((n) => n.includes('不可达')));
});

test('model: 重试但未声明幂等性 → 注记，不据此判定', () => {
  const r = normalize(chain('a', [{ to: 'b', timeoutMs: 100, attempts: 3 }]));
  assert.ok(r.notes.some((n) => n.includes('幂等')));
});

test('model: description 是允许的字段', () => {
  const r = normalize({
    description: '演示',
    entry: 'a',
    nodes: { a: { description: '入口', calls: [] } },
  });
  assert.equal(r.ok, true);
});
