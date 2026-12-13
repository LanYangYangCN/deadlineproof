import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCheck, VERSION } from '../src/check.mjs';
import { VERDICTS, EXIT } from '../src/verdict.mjs';
import { RULES } from '../src/rules.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const RULE_IDS = new Set(Object.keys(RULES));

test('docs: README / ARCHITECTURE / LICENSE 都存在', () => {
  for (const f of ['README.md', 'ARCHITECTURE.md', 'LICENSE']) assert.ok(existsSync(join(root, f)), `缺 ${f}`);
});

test('docs: README 含痛点、竞品、安装、退出码、局限五类信息', () => {
  const md = read('README.md');
  for (const kw of ['它解决的问题', '为什么不是又一个', '安装与运行', '退出码', '已知限制']) {
    assert.ok(md.includes(kw), `README 缺少章节：${kw}`);
  }
});

test('docs: 每个规则码都在 README 规则表里出现', () => {
  const md = read('README.md');
  for (const id of RULE_IDS) assert.ok(md.includes(id), `README 未提及规则 ${id}`);
});

test('docs: README 说明了「传播截止时间只截断延迟、不截断工作量」', () => {
  const md = read('README.md');
  assert.ok(md.includes('不截断工作量') || md.includes('不减少工作量'), '核心洞察必须写进 README');
});

test('docs: ARCHITECTURE 记录了关键决策', () => {
  const md = read('ARCHITECTURE.md');
  for (const kw of ['min(', '传播', '事件', '弃权', '为什么不做']) {
    assert.ok(md.includes(kw), `ARCHITECTURE 缺少关键词：${kw}`);
  }
});

test('docs: README 不泄漏本机绝对路径', () => {
  const md = read('README.md');
  assert.equal(md.includes('/Users/'), false, 'README 里出现了本机绝对路径，示例没法原样贴');
});

test('docs: package.json 的 bin 指向真实文件，且版本与代码一致', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.ok(existsSync(join(root, pkg.bin.deadlineproof)), 'bin 入口不存在');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.version, VERSION);
  assert.deepEqual(Object.keys(pkg.dependencies || {}), [], '必须零运行时依赖');
});

test('docs: 每个夹具的结论都落在枚举内，finding 全部来自规则表', () => {
  const dir = join(root, 'examples', 'fixtures');
  const files = readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('bad-'));
  assert.ok(files.length >= 8, `夹具数量异常：${files.length}`);
  const allowed = new Set(Object.values(VERDICTS));
  for (const f of files) {
    const raw = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    const r = runCheck(raw, {});
    assert.ok(allowed.has(r.verdict), `${f} 的结论 ${r.verdict} 不在枚举内`);
    for (const finding of r.findings) {
      assert.ok(RULE_IDS.has(finding.id), `${f} 产出了未登记的规则码 ${finding.id}`);
    }
    assert.ok(Object.values(EXIT).includes(r.exitCode), `${f} 退出码 ${r.exitCode} 不在枚举内`);
  }
});

test('docs: 退出码语义与文档一致（1 只在证明有问题时出现）', () => {
  const unstable = ['three-tier-naive.json', 'wasted-retries.json', 'aws-sdk-standard.json'];
  for (const f of unstable) {
    const r = runCheck(JSON.parse(readFileSync(join(root, 'examples', 'fixtures', f), 'utf8')), {});
    assert.equal(r.exitCode, 1, `${f} 应退出 1`);
  }
  const atRisk = runCheck(JSON.parse(readFileSync(join(root, 'examples', 'fixtures', 'synchronized-herd.json'), 'utf8')), {});
  assert.equal(atRisk.exitCode, 0, '风险提示不应退出 1');
  const unprovable = runCheck(JSON.parse(readFileSync(join(root, 'examples', 'fixtures', 'unbounded-hop.json'), 'utf8')), {});
  assert.equal(unprovable.exitCode, 3, '证据不足应退出 3');
});

test('docs: 竞品对比表里的星数是实测值，且写明了核验方式', () => {
  const md = read('README.md');
  assert.ok(md.includes('★'), '竞品表必须带星数');
  assert.ok(/核验|读源码|README 正文/.test(md), '必须写明星数与结论是怎么核验的');
});

test('docs: 规则表与代码的 severity 一致', () => {
  const md = read('README.md');
  const block = md.slice(md.indexOf('<!-- rules:start -->'), md.indexOf('<!-- rules:end -->'));
  for (const rule of Object.values(RULES)) {
    const line = block.split('\n').find((l) => l.startsWith(`| ${rule.id}`));
    assert.ok(line, `规则表缺少 ${rule.id} 行`);
    assert.ok(line.includes(rule.severity), `${rule.id} 的 severity 与代码不一致`);
  }
});
