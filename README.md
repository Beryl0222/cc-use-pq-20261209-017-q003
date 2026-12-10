# 多枪赛事寄存交接台

值守组用合成资料复盘寄存包的收件、运输及领取。包件只能处于一处，只有收齐各岗材料时才可发可回查清单。项目不处理真实参赛者或身份资料。

使用 Node.js 22。先执行 npm ci 装锁定的开发依赖，然后用 npm test、npm run build 和 npm run acceptance 验证。npm run desk -- --help 显示各命令的参数。验收入口会在临时目录构造样例。以下规则及时间只服务离线样例。

使用 encode 可以将一个合成 JSON 文件写成原件。文件携带 shift、team、batch 和 rows，明细均有 kind、box、at、seq。时刻是当天相对整数毫秒，序号从 1 连续，动作时间不回拨。receive 还带 wave、origin、stub。load 带 run，unload 带 run 与 tent。领取 claim 需要 tent 及对应的 stub，取消 cancel 只作用于仍在原点的包件。包号和取件条当天不复用。读入的包件记录不要求所有动作同在一份原件，但只应用确实封条完整的资料。

除每条动作一个包帧的旧表示外，新终端可写成成组包：一个 BD01 包帧的正文是 `{"kind":"group","members":[<明细>, ...]}`（正文直接是明细数组也受理），成员就是带 kind、box、at、seq 及各自参数的动作。成组包与普通帧共用帧校验和与末尾 seal；seal 的 count 按展开后的明细成员总数核对，rollup 仍按各包帧正文顺序拼接，同时兼容按成员正文拼接的 rollup。只有完整且校验通过的成组帧才会一次性展开成员；任意读边界下读到半个成员字节时不计入任何交接，帧未结束时该包只报 incomplete。组内任一成员的序号或时刻违例按 sequence/movement 记录，封条不完整的整份原件不进入复算。encode 的 fixture 可在 rows 中放 `{"kind":"group","members":[...]}`，也可用顶层 groups（每项是一个成员列表）或库函数 encodeGroupArchive / encodeGroupedArchive 生成成组原件。

每个包帧从四个 ASCII 字节 BD01 开始，接 4 字节大端正文长度，正文是 UTF-8 JSON，然后有正文的 32 字节 SHA-256 和 CRLF。支持任意读边界。开头必须是 open version 1。最后有 seal，包含明细条数及按序拼接明细正文后的 SHA-256。损坏长度失去后续边界的依据时停止识别包帧；能定位结束的校验失败保留原件位置。位置以 0 开始，结束不包含在范围内。

用 replay 查看完整库存、分车交接、拒绝原因和原件位置信息。每一份 --archive 以 LABEL=PATH 指定，标签用于定位原件。--policy 指向包含班次、线路和各点容量的 JSON。动作按报送时间排序，同包同刻有多条变更则均进入争用。已有合法包件因一次拒绝不离开当前位置。完全相同的来件不二次登记。同队同号异文时两份均待查。同一 team/batch 下，先按展开后的有序成员内容（包号、时刻、动作及全部动作参数，不含包装方式）归并，不能只凭批号或整文件摘要相同：逐成员内容一致时，逐帧旧原件与成组新原件视为同一批交接，只按标签排序采用一份原件复算（状态 accepted），其余来源标 duplicate 并在 inputs 的 equivalent 中列出互证标签，交接只生效一次；任一方某个成员的包号、时刻或动作参数矛盾时，该组全部来源标 conflicted、不产出交接，并在 result.disputes（别名 result.conflicts）中按成员位置给出各来源的取值与 divergent 标签和说明，ready 为 false。旧资料（无成组帧）的归档、去重与冲突行为保持不变。

用 counter 加 --wave 和 --at 读取已收证据所能重放的时点及可取状态，无法消除未提交的历史资料影响。用 compare 加 --widths 对照多种读宽，evidence 加 --box 回读对应来件字节；同一交接在另一种表示中的成组帧或单帧会作为 role=alternate 的条目一并回读（entries 中每条带 role、source、form 与精确字节 raw，event.alternatives 也保留互证引用）。diff 用 --revised 提供新的原件集合来找变更。issue 把已收齐的快照写新路径；verify 将已签清单与同样合成原件重放核对，摘要用于一致性检查，不承担身份认证。

用 survey 和 --counts 对照某一时点的帐篷、车及原点盘点，输入 JSON 包含 shift、at、counts。每份盘点带 kind（origin、van 或 tent）、id、sealed 和 boxes。未闭合的盘点和未提交的盘点只指出待核处，不把暂缺填报当成已确认丢失。闭合盘点里多处都扫入同一包时显示所有来源。

可在策略中用 teamRules 为每个 requiredTeams 项登记 team 和 actions。角色未被授权的动作保留在拒绝记录中，不能占用库存或造成同刻争用。不配置 teamRules 的既有交件沿用按资料组进行归档的规则。
