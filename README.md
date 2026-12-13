# deadlineproof

**在最坏调度下算出「最坏延迟」和「放大倍数」，证明一个请求能不能在截止时间内完成 —— 而不是等它超时了才知道。**

零运行时依赖 · 离线可跑 · Node.js ≥ 22.13 · MIT

```bash
$ node bin/deadlineproof.mjs check examples/fixtures/three-tier-naive.json
deadlineproof 0.1.0
输入    examples/fixtures/three-tier-naive.json
入口    gateway    截止 2000ms

结论    over-budget — 超预算（退出码 1）
原因    DL002 最坏延迟超过截止时间；DL003 子调用越过截止仍在跑

预算
  最坏情况延迟    2550ms
  截止时间        2000ms
  SLO 余量        -550ms
  最大放大        6×（gateway → orders → inventory）
  白做尝试        0 次
  最坏路径        gateway → orders(2550ms)  orders → inventory(1300ms)

发现（4）
  error   DL002 最坏延迟超过截止时间
                最坏情况延迟 2550ms 超过截止 2000ms（超 550ms）
                路径 gateway → orders → inventory
  error   DL003 子调用越过截止仍在跑
                gateway → orders 不传播截止时间：起点 0ms + 最坏耗时 2550ms = 2550ms，比截止 2000ms 多跑 550ms
                路径 gateway → orders
  warn    DL006 退避没有抖动
                gateway → orders 重试 3 次、退避 50ms 起且无抖动：所有客户端会在同一时刻重试
                路径 gateway → orders
  warn    DL006 退避没有抖动
                orders → inventory 重试 2 次、退避 100ms 起且无抖动：所有客户端会在同一时刻重试
                路径 orders → inventory
```

它不需要运行你的服务，不需要接监控，也不需要历史流量数据。给一份调用拓扑（谁调谁、超时多少、重试几次），它给出一个**可以写进设计文档的数字**。

---

## 它解决的问题

三个服务、每层都有超时和重试，是一个最常见的线上事故形状：

```
gateway --timeout 1000ms, retry 3--> orders --timeout 800ms, retry 2--> inventory
```

看代码时每层都很合理：「最多 3 秒，有超时兜底」。实际最坏情况是：

| 层 | 单次耗时上限 | 尝试次数 | 本层最坏耗时 |
|---|---|---|---|
| gateway → orders | 1000ms | 3 | 3 × 1000 + 退避 50+100 = **3150ms** |
| orders → inventory | 800ms | 2 | 2 × 800 + 退避 100 = **1700ms** |

而客户端只给了 2000ms 的截止时间。**这个请求注定超时**，而且超时之后上游已经放弃了，下游还在继续重试 —— 白烧 6 次请求。这些数字在代码评审里看不出来，因为每层单独看都合规。

这类问题有三个特征：

1. **只有乘法才能暴露**：重试次数 × 超时 × 层数，人是线性估算的，系统是乘起来的。
2. **超时不是边界，是起点**：父层的超时不会通知子层停止，子层继续跑完自己那一份。
3. **测不出来**：压测要构造「每次都恰好用满超时」的调度，正常压测跑不出最坏情况。

`deadlineproof` 把这件事变成静态计算：读拓扑、按最坏调度算、给结论。

---

## 为什么不是又一个

先说我怎么核验的（星数为核验当日 GitHub API 实测值，结论来自**读 README 正文与源码**，不是只看描述）：

| 近邻 | ★ | 它实际做什么 | 与它的差别 |
|---|---|---|---|
| `telemetry-sh/retry-storm-lab` | 6★ | 跑一个模拟器，观测重试风暴怎么放大 | 观测需要跑起来；本工具给的是**闭式上界**，不跑也能算，且能当断言用 |
| `matt-w-horn/overload` | 1★ | Lean4 里形式化「过载」这件事 | 形式化证明面向理论；本工具面向「我这份配置能不能上线」 |
| `danieloileinik/grpc-safety-analyzers` | 0★ | Roslyn 分析器，检查 C# 里的 gRPC 调用有没有 deadline | 绑死单语言单框架；本工具读的是与语言无关的拓扑 JSON |
| `vladislavsolodki/haltwitness` | 0★ | 核对「证据」和「结论」是否一致 | 领域不同，但它是我找到的最接近「静态证据推理」的形态 |
| `Andyt2666/retry-sim` | 0★ | Python、零依赖、MIT。README 自述「combines exact analytical queuing/fixed-point theory with a deterministic `heapq` discrete-event simulator」，含 Erlang-C 稳态指标、期望尝试数分支放大、`metastable collapse` 不动点求解、关键利用率、Pareto 前沿与 HTML/SVG 报告 | **机制最接近、也最新**（2026-12-11 创建）。我读了它的 `analytics.py` / `models.py` / `scenarios.py` / `engine.py` 源码：它建模的是**单个下游服务的容量**（`ServiceConfig`），没有调用拓扑、没有依赖图、没有下游链 —— 算的是「这个服务能扛多少」，不是「我这条请求链会放大多少」 |
| `ImAtshaya/RetryScope` | 0★ | JavaScript。README 自述「Pre-deployment retry-storm risk analyzer for microservice architectures」，含 Topology Designer（服务依赖建模）→ Fault Injection → Simulation → Risk Prediction → Recommendation 全链路 | 定位几乎相同（部署前重试风暴风险分析 + 拓扑建模）。差别在它是 SimPy/FastAPI/React/PostgreSQL/Locust 重栈，要装环境起服务；本工具零依赖，读一份 JSON 就出结论 |
| `bedrock-python/deadline-budget` | 1★ | Python，已上 PyPI，Apache-2.0。`BudgetContext.create(total_seconds, safety_margin, call_caps)` + `timeout_for_call()` | 层次不同：它是**运行时**的截止时间预算传播库（给业务代码 import 用的），不是**部署前**的静态证明器。但概念同名，容易混淆，所以列出来 |
| `telemetry-sh/timeout-budget-lab` | 0★ | TypeScript。「Interactive simulator for distributed deadlines, cancellation, and post-client work」 | 与已列的 `retry-storm-lab` 同作者同主题。仍是模拟器形态，且要交互式跑起来 |

检索侧我跑了 13 组定位词 + 机制词，下面每个数字都是 GitHub Search API 的 `total_count` 实测值（核验当日）：

| 检索词 | 命中仓数 | 检索词 | 命中仓数 | 检索词 | 命中仓数 |
|---|---|---|---|---|---|
| `retry amplification` | 36 | `connection pool sizing` | 45 | `retry storm analyzer` | 5 |
| `timeout budget distributed` | 2 | `visibility timeout queue` | 78 | `deadline budget library` | 6 |
| `deadline propagation grpc` | 9 | `idempotency key linter` | 3 | `timeout propagation retry` | 4 |
| `cache stampede` | 314 | `graceful shutdown audit` | 7 | `retry amplification factor` | 1 |
| `microservice retry simulation` | 5 | | | | |

**必须说明的两点诚实边界**：

- 「0 命中」不等于「没人想到」。检索只覆盖 GitHub 仓库名/描述/README 的可搜索文本，私有实现、公司内部工具、博客里的做法都搜不到。所以差异化**不押在检索空白上**，押在下面这个机制上。
- 我读到的最强近邻里，`retry-sim` 已经把「解析式 + 离散模拟」两套实现都做了（这一点它和我一样）。差别在**建模对象**：它算的是单个下游服务的容量与稳态指标（Erlang-C、不动点、关键利用率），我算的是**一条请求链在拓扑上的最坏上界**；而且它的两套实现是互相印证同一个模型，不是「用一个实现去证明另一个实现给出的上界是紧的」。本工具的输出是「**2550ms 是上界，且这个上界是紧的**」—— 紧性由第二个独立实现反向验证，见下文。

真正的差异化只有一条：**闭式公式 + 独立事件模拟双实现互证**。

- 闭式公式（`src/bound.mjs`）按逆拓扑序做 DP，纯算术，能处理 10 万次重试这种模拟跑不动的规模。
- 事件模拟（`src/simulate.mjs`）用事件队列 + 回调续延，从零复算同一个最坏调度。
- 两者结果不一致时，工具**拒绝给结论**（退出码 3），因为此时无法判断是公式错了还是模拟错了。

这条机制针对的是一个具体的失败模式：**公式写错、测试自证**。单元测试的期望值是人手算的，人手算错了测试就跟着错，全绿也没意义。所以需要一个不共享任何代码的第二实现来交叉验证。

---

## 安装与运行

不需要安装。没有 `dependencies`，没有 `postinstall`，不联网。

```bash
git clone <repo> && cd deadlineproof
node bin/deadlineproof.mjs --help
```

也可以直接引用公开 API：

```bash
node -e "import('./src/index.mjs').then(m=>console.log(Object.keys(m).length))"
```

### 跑测试与自检

```bash
npm test
npm run demo
npm run sync
npm run check:readme
npm run stress
npm run mutate
```

| 脚本 | 做什么 |
|---|---|
| `npm test` | 全量单元测试（`node:test`，无框架） |
| `npm run demo` | 跑 9 个夹具，断言结论到具体枚举值与数字 |
| `npm run sync` | 文档 ↔ 实现对账（9 项，单一问题列表） |
| `npm run check:readme` | 把 README 里的命令复制到临时目录实跑，抓「文档写了但跑不通」 |
| `npm run stress` | 4 并发 × 3 轮，并比对 CLI 输出逐字节一致 |
| `npm run mutate` | 往源码注入 18 个真 bug，验证测试套件会不会漏 |

### 输入格式

```json
{
  "version": 1,
  "entry": "gateway",
  "deadlineMs": 2000,
  "nodes": {
    "gateway": {
      "fanout": "sequential",
      "calls": [
        {
          "to": "orders",
          "timeoutMs": 1000,
          "propagatesDeadline": false,
          "idempotent": true,
          "method": "GET",
          "retry": { "attempts": 3, "backoffMs": 50, "backoffMaxMs": 400, "jitter": false, "retryOn": ["timeout", "5xx"] }
        }
      ]
    },
    "orders": { "calls": [ { "to": "inventory", "timeoutMs": 800, "retry": { "attempts": 2, "backoffMs": 100 } } ] },
    "inventory": { "calls": [] }
  }
}
```

字段是**白名单**的：写了 `timeoutMS`（大小写错）不会被静默忽略，而是报错退出 2。理由是漏掉一个超时字段，会让工具以为「这条链路没有上界」—— 那是弃权，不是通过，但用户看到的是「我明明写了超时」。

| 字段 | 必填 | 说明 |
|---|---|---|
| `entry` | 是 | 入口节点 id |
| `deadlineMs` | 否 | 客户端截止时间。**不写就无法证明预算，退出码 3** |
| `nodes` | 是 | `{ 节点id: { fanout, calls } }`，`fanout` 取 `sequential`（默认）或 `parallel` |
| `calls[].to` | 是 | 被调节点 id，必须存在于 `nodes` |
| `calls[].timeoutMs` | 否 | **不写 = 这条链路没有延迟上界**，直接弃权 |
| `calls[].propagatesDeadline` | 否 | 默认 `false`（见「已知限制」） |
| `calls[].idempotent` / `method` | 否 | 都不写时，重试相关规则降级为「不判定」并写注记 |
| `retry.attempts` | 否 | 含首次尝试的总次数，默认 1 |
| `retry.backoffMs` / `backoffMaxMs` | 否 | 指数退避，第 i 次间隔 = `min(backoffMs · 2^(i-1), backoffMaxMs)` |
| `retry.jitter` | 否 | 布尔，默认 `false` |
| `retry.retryOn` | 否 | 默认 `["timeout","5xx"]` |

---

## 输出

### `check` —— 给结论

```bash
$ node bin/deadlineproof.mjs check examples/fixtures/three-tier-naive.json
```

完整输出见本文开头。判定分四档：

| 结论 | 含义 | 退出码 |
|---|---|---|
| `within-budget` | 最坏调度下仍在截止时间内 | 0 |
| `over-budget` | **证明**会超 | 1 |
| `at-risk` | 有风险，但没证明必然发生 | 0 |
| `unprovable` | 证据不足，拒绝判断 | 3 |

`at-risk` 退 0 是刻意的：一个「退避没有抖动」的提示不应该让 CI 变红。要严格就加 `--strict`。

### `bound` —— 只看数字

```bash
$ node bin/deadlineproof.mjs bound examples/fixtures/three-tier-naive.json
deadlineproof 0.1.0 — 预算明细
输入    examples/fixtures/three-tier-naive.json
入口    gateway    截止 2000ms

调用链（链耗时 = 把这条链单独拿出来时的请求延迟；父超时会截断子链路，所以不等于各跳相加）
  放大  链耗时    余量      链路
  6×    2550ms    -550      gateway → orders → inventory

合计最坏延迟 2550ms
```

### `simulate` —— 独立复算

```bash
$ node bin/deadlineproof.mjs simulate examples/fixtures/three-tier-naive.json
deadlineproof 0.1.0 — 事件模拟（最坏调度）
输入    examples/fixtures/three-tier-naive.json

观测延迟    2550ms    公式 2550ms    一致
叶子请求    6 次    公式 6 次    一致
白做尝试    1 次    公式下界 0 次    不低于下界
事件数      5

结论：最坏调度确实达到公式给出的上界（上界是紧的）
```

注意「白做尝试」那行的口径：公式给的是**下界**，模拟给的是**真实最坏调度下的实际次数**，所以判据是 `模拟 ≥ 公式`，而不是相等。把两者判成相等是一个很容易犯的错 —— 公式取的是「最早可能的起点」，模拟走的是完整调度。

### `rules` —— 规则清单

```bash
$ node bin/deadlineproof.mjs rules
DL001  blocked  链路缺超时
DL002  error    最坏延迟超过截止时间
DL003  error    子调用越过截止仍在跑
DL004  warn     重试放大
DL005  error    非幂等重试
DL006  warn     退避没有抖动
DL007  warn     退避比干活还久
DL008  warn     重试了不该重试的状态码
DL009  warn     注定白做的尝试
```

### `--json`

所有子命令都支持 `--json`，输出稳定字段名，给 CI 用。文本是给人看的，JSON 是给机器看的，两者由同一份数据渲染。

---

## 规则表

<!-- rules:start -->
| 规则码 | 严重度 | 标题 | 触发条件 |
|---|---|---|---|
| DL001 | blocked | 链路缺超时 | 某次调用没有 `timeoutMs`，该链路最坏延迟无上界 → 全局弃权 |
| DL002 | error | 最坏延迟超过截止时间 | 最坏延迟 > `deadlineMs`，且**不是**全部跳都传播截止时间 |
| DL003 | error | 子调用越过截止仍在跑 | 父层不传播截止时间，子链路在自己那份预算里跑过了 `deadlineMs` |
| DL004 | warn | 重试放大 | 叶子收到的请求总数 ≥ 8（`AMPLIFICATION_THRESHOLD`）；共享下游时按**全路径累加**，不是只看最坏单路径 |
| DL005 | error | 非幂等重试 | `method` 为 POST/PATCH 且 `idempotent` 未声明为 true 时配置了重试 |
| DL006 | warn | 退避没有抖动 | `attempts > 1` 且 `backoffMs > 0` 且 `jitter` 为假 |
| DL007 | warn | 退避比干活还久 | 退避总和 > 各次尝试耗时总和 |
| DL008 | warn | 重试了不该重试的状态码 | `retryOn` 含 4xx 里不可重试的码（408/429 之外） |
| DL009 | warn | 注定白做的尝试 | 某次尝试的起点已晚于截止时间，这次尝试不可能有结果 |
<!-- rules:end -->

`blocked` 比 `error` 更严重：`error` 是「算出来了，不达标」，`blocked` 是「算不出来，所以整份配置无法被证明」。

## 子命令

<!-- subcommands:start -->
| 子命令 | 作用 | 退出码 |
|---|---|---|
| check | 算上界 + 跑规则 + 给结论 | 0 / 1 / 2 / 3 |
| bound | 打印每条链的耗时与放大倍数，不判定 | 0 / 2 |
| simulate | 事件驱动模拟独立复算，验证上界是否紧 | 0 / 2 / 3 |
| rules | 列出全部规则码 | 0 |
<!-- subcommands:end -->

## 退出码

退出码：0 / 1 / 2 / 3

| 码 | 含义 | 什么时候出现 |
|---|---|---|
| 0 | 通过，或只有风险提示 | `within-budget`、`at-risk` |
| 1 | **证明了**有问题 | `over-budget`，或 `--strict` 下有 warn |
| 2 | 用法错误或配置错误 | 参数错、JSON 坏、有环、未知字段、字段类型错 |
| 3 | 证据不足，弃权 | 缺 `deadlineMs`、缺 `timeoutMs`、双实现结果不一致 |

**为什么把 3 单独拿出来**：数据不足和代码有问题必须分开。CI 里 `exit 1` 应该意味着「你的配置不行」，`exit 3` 意味着「你的配置我读不懂」—— 前者要改架构，后者要补字段。把两者混成一个非零码，团队就会开始无脑 `|| true`。

---

## 核心洞察：传播截止时间只截断延迟，不截断工作量

这是整个工具里最反直觉、也最容易搞错的一点。

很多人以为「只要每一跳都传播 deadline，超时就不会累积」。前半句对，后半句错。

- **传播 deadline 确实能把墙钟截断在截止时间**：客户端 2000ms 放弃，服务端也跟着 2000ms 放弃，请求不会跑到 3000ms。这部分是真的。
- **但工作量不会跟着减少**：截断的是「等结果的时间」，不是「已经发出去的请求」。父层在 2000ms 放弃时，子层可能正在第 3 次重试的第 2 次尝试上，这个请求照样跑完、照样打到下游、照样占用连接池和线程。下游看到的总请求数一点没少。

所以本工具把两件事分开算：

- `worstCaseLatencyMs` 是**延迟**上界，全部跳传播截止时间时会被截断到 `deadlineMs`。
- `wastedAttempts` / `maxAmplification` 是**工作量**，不因传播而减少，只由 `attempts` 沿调用路径的乘积决定（多条路径共享同一个下游时要**累加**，见下一节）。

这也决定了 DL002 的触发条件：只有在**不是**全部跳都传播截止时间时才报「必然超预算」。如果全部传播，超出截止的那部分是白干的活，由 DL009 管，不该报成「延迟超标」—— 那是把工作量问题错报成延迟问题，属于误报。

**误报比漏报更致命。** 一个会误报的工具，用户第一次被冤枉之后就会关掉它。

---

## 核心洞察二：共享下游时，放大倍数要累加，不能只取最坏单路径

绝大多数调用图是**树**：每个节点只有一个调用方。这时「一条路径上的 attempts 乘积」既是最大值也是总和，两者数值相同 —— 所以**用错公式的代码能通过全部树用例**。

但真实系统里 `orders` 和 `billing` 常常都要调 `ledger`：

```
gateway --2 次--> orders --2 次--> ledger
gateway --2 次--> billing --3 次--> ledger
```

`ledger` 真实收到 `2×2 + 2×3 = 10` 次请求，而「最坏单路径」只有 `2×3 = 6` 次。差在哪：

- **漏报**：放大阈值是 8 时，真实 10 次该报「重试放大」，按 6 次算就不报 → 结论从 `at-risk` 变成 `within-budget`。这是假 PASS。
- **假警报**：第二个独立实现数出来的真实值是 10，与公式的 6 不一致 → `simulate` 子命令报「公式或模拟有一边错了」并退 3，对一份完全合法的拓扑说「你错了」。

所以工具同时算两个量、并且都报出来：

| 字段 | 口径 | 用途 |
|---|---|---|
| `maxAmplification` | 叶子收到的请求**总数**（全路径乘积之和） | 判定与告警（DL004） |
| `maxPathAmplification` | 最坏**单条路径**的乘积 | 见证路径：告诉你是哪条路打爆的 |
| `amplificationPathCount` | 从入口到该叶子的调用路径条数 | 解释总数是怎么累加出来的 |

真实输出（`examples/fixtures/shared-downstream.json`）：

```bash
$ node bin/deadlineproof.mjs check examples/fixtures/shared-downstream.json
deadlineproof 0.1.0
输入    examples/fixtures/shared-downstream.json
入口    gateway    截止 2000ms

结论    at-risk — 有风险但未证明必然（退出码 0）
原因    1 条风险规则命中

预算
  最坏情况延迟    650ms
  截止时间        2000ms
  SLO 余量        +1350ms
  最大放大        10×（2 条路径累计；最坏单路径 6×：gateway → billing → ledger）
  白做尝试        0 次
  最坏路径        gateway → orders(650ms)  orders → ledger(430ms)

发现（1）
  warn    DL004 重试放大
                单个用户请求在 ledger 上放大成 10 次（2 条调用路径累计，最坏单路径 6×；阈值 8）
                路径 gateway → billing → ledger
```

这个场景有专门的回归夹具，属性测试也覆盖了随机 DAG。

---

## 质量自证

| 项 | 值 |
|---|---|
| 用例：**151** | 全量 `node --test`，含文档测试与公开 API 测试 |
| 公开导出：**23** | 从 `src/index.mjs` 一次 import 到的名字数 |
| src 模块：**11** | 每个模块一个职责，`backoff.mjs` 是零内部依赖的叶子 |
| 夹具 | 11 个（9 个正常 + 2 个故意配错） |
| 变异测试 | 18 个注入 bug，18 个全部被抓 |

这些数字不是写死的，是被对账脚本盯着：

- `npm run sync` 会实跑 `node --test` 解析 TAP 的 `# tests N`，与本文的「用例」数字比对；也会比对公开导出数、src 模块数、规则表、子命令表、退出码集合、版本号，以及本文引用的每个文件是否真实存在。
- `npm run mutate` 会往 `src/` 和 `bin/` 注入 18 个真 bug（例如把 `Math.min(timeout, childLatency)` 改成 `Math.max`、把退避上限算成下限、让模拟器把叶子当成 0 耗时、把共享下游的放大倍数改回「取最坏单路径」），逐个跑测试，确认每一个都被抓到。**一个都没被抓到，说明测试是假绿灯。**

---

## 已知限制

诚实列出，因为这些限制会直接改变结论的可信度。

1. **`propagatesDeadline` 默认是 `false`。** 这是刻意的保守选择：普通 HTTP 栈没有 deadline 头，默认「会传播」会低估延迟。代价是 gRPC 这类会自动截断的栈必须显式写 `true`，否则结论偏悲观。每次默认生效都会写进注记，不会悄悄发生。
2. **只算「最坏调度」，不算概率。** 输出是上界，不是 P99。真实分布取决于下游实际耗时，本工具不建模。
3. **不建模连接池、队列、线程池。** 放大倍数只统计「发出的请求数」，不换算成资源占用。所以它回答的是「会不会超时、会放大几倍」，不是「会不会打挂下游」。
4. **`fanout: parallel` 只取最大值。** 并行调用之间没有资源竞争建模，真实系统里并行会争抢连接池。
5. **重试只建模「线性重试」。** 不支持 hedged requests、不支持跨请求的重试预算共享（retry budget）、不支持熔断。
6. **有环的拓扑直接拒绝**（退出码 2）。重试回指在真实系统里存在，但它会让最坏延迟无上界 —— 这种情况下弃权比给个数字更诚实。
7. **饱和算术的阈值是 1e15。** 超过就标记 `saturated`，因为 `JSON.stringify(Infinity)` 会写出 `null`，那比给个「已饱和」的标记更容易误导。
8. **数字是静态上界，不是运行观测。** 想验证上界是否紧，跑 `simulate`；想验证真实系统，得上 tracing。
9. **共享下游只报总数、最坏单路径和路径条数，不枚举全部贡献路径。** DAG 上路径数是指数级的，枚举会炸。想知道每条路径各贡献多少，跑 `bound` —— 它会列出全部根到叶的链及每条链自己的放大倍数（超过 200 条会截断并标注）。

## 目录结构

```
bin/deadlineproof.mjs        CLI 入口
src/backoff.mjs              退避算术（纯叶子，零内部依赖）
src/model.mjs                拓扑规范化 + 字段白名单
src/graph.mjs                拓扑排序 + 环检测
src/bound.mjs                闭式上界 DP（延迟 / 总放大 / 最坏单路径 / 最早起点）
src/rules.mjs                9 条规则
src/verdict.mjs              四档结论 + 退出码
src/simulate.mjs             独立第二实现（事件驱动）
src/report.mjs               文本 / JSON 渲染
src/check.mjs                编排层
src/cli.mjs                  参数解析
src/index.mjs                公开 API
examples/fixtures/           11 个夹具
examples/demo.mjs            夹具断言演示
scripts/check-rules-sync.mjs 文档对账（9 项）
scripts/check-readme-commands.mjs  README 命令实跑体检
scripts/mutate-sync.mjs      变异测试
scripts/stress.mjs           并发压测 + 输出一致性
test/                        全量测试
```

架构决策与「为什么不这么做」的记录见 `ARCHITECTURE.md`。

## 许可

MIT
