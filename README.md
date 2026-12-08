# 海冰观测流核对台

岸站把合成的观测条带和批次收尾记录交给值班员。工具在本地读取文件，标出缺测、状态冲突及需要查回的原始证据。样例坐标是虚构的整数，不能用于实际航行。

已安装 Node.js 22 或更高版本时，可从锁定的工具包构建。运行编译结果只需要 Node.js 的内置模块。

```sh
npm ci
npm run build
npm start -- --help
npm test
npm run acceptance
```

## 从样例开始

```sh
npm start -- encode --events samples/events.json --output /tmp/observation.ice
npm start -- inspect --file /tmp/observation.ice --chunk 7 --save /tmp/observation.cursor
npm start -- handoff --file /tmp/observation.ice --desk samples/desk.json
npm start -- evidence --file /tmp/observation.ice --batch first --strip band2
npm start -- certify --file /tmp/observation.ice --district north --sector east --from 2 --to 20 --save /tmp/observation.proof
npm start -- verify --file /tmp/observation.ice --proof /tmp/observation.proof
```

输出为 JSON。写报告、写游标和编码文件要求新路径。已存在时返回错误。命令返回码 2 表示输入或执行失败，错误从标准错误输出；使用 `--salvage yes` 则可以在成功返回的检查结果里看到已确认前缀和停止原因。

## 观测协议

一帧由 ASCII 标记 `@`、无前导零的正文 UTF-8 字节数、冒号、8 位小写 CRC32C、冒号、所声明长度的 JSON 正文和一个 LF 组成。载荷最多 65,536 字节，校验值用来发现数据损坏。所有范围用 [起点, 终点)，帧和载荷的原始字节偏移从 0 开始。读取边界与记录边界无关。

批次始于 `begin`，包含批次编号、区域编号、UTC 观测时刻和预计样本数量。每条 `sample` 有从 1 起的序号、唯一条带编号、扇区、范围、观测状态和简短说明。收尾是 `commit` 或 `cancel`，写出已收到的样本数，只有样本收齐时才能提交。当前协议每次接收一个开放批次。相同批次的等价重传有自己的收据，首次接受的原文仍保持原位。每区域的后续新结果需采用更晚的观测时刻。

覆盖状态有缺测（empty）、未知（unknown）、无浮冰（clear）、有浮冰（drift）和证据冲突（disputed）。未知表明有条带但观测无法判断；缺测表明该范围没有可用条带。重叠的有浮冰和无浮冰条带会标出冲突区域。交接单按区间分派复核或补测，引用固定大小的证据表并注明哪些引用因上限未列。

## 复核和恢复

`timeline` 按区域查询历史观测；`changes` 对比同一区域两个时刻的范围变化；`coverage` 查询指定批次和扇区；`locate` 从源字节反查；`areas` 用责任区域登记表统计不可判读的长度。`diagnose` 可在多种读入宽度下复算收据、覆盖、出处及错误位置，输出分项摘要。

可以用旧的 `--cursor` 再次检查已追加的同一文件。工具复算游标之前的完整前缀并核对摘要和收据链。截断或中途改写时返回原因。证明则固定到原先生成证明的位置，即使文件后来追加也可复核当时的覆盖。

`parts` 读取同目录下的分片清单。清单结构为 `{"version":1,"name":"incoming","parts":[{"name":"piece1","bytes":12,"hash":"小写 SHA-256"}]}`。索引内的范围用拼接后的逻辑字节坐标，返回命中的文件及文件内坐标。分片内容无法核实时整份清单退回。

### 缺片下的有限交接与补片复核

跨站传输中某个分片可能隔天才能补到。`parts-gap` 在分片文件缺失时不中止整份清单，而是按清单声明的字节数把缺片登记为逻辑间隙：每个分片先凭自身 SHA-256 独立核验，未通过核验的字节不会进入解析；缺片后通过对候选帧标记做完整帧探测重新同步，被打断帧的残余并入待复核范围。只有完整落在已核验分片内、字节范围不触及任何间隙的批次才产生独立收据并进入交接；跨缺片或仅剩残余帧的批次不形成结论，其区域降级为 `pending-shard`，缺片与跨缺片未知范围列入 `pending`。`--save` 固化当时的分片清单（含每片哈希）、间隙和独立收据，作为可日后复算的有限交接记录。

补回晚到分片后用 `recheck --record` 按记录中的清单重新核验：旧记录里独立可证的收据逐条重现（批次与字节范围一致）才算 `priorReportReproducible`；新增收据只归入触及旧间隙的 `affectedReceipts`，仍缺的分片继续保留在 `pendingRanges`。补到的分片凭独立摘要验明，与缺片无关的已确认材料正文不会被重新读取为结论依据。

`receipts` 按源收尾顺序查收据。`--after` 指定上一条已检查的序号，`--limit` 限制当前页数量，也可按 `--district` 或 `--outcome` 筛选。将返回的 `next` 作为下一页参数，空值表示已到结尾。
