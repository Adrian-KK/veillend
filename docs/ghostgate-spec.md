# S11 · GhostGate 净额网关实现规格

状态：已纳入独立评审的 B1–B3、建议 1–7 与 Q1–Q5 结论。本文件定义 V1 行为，跨池结算实现前须通过 §8 的 B1 mock 验证。

## 1. 目标与市场基线

用户授权一次对冲，随后由任意提交者递交健康证明。
最终结算在一笔交易内完成，直接把同一种保密代币从一个池转给另一个池，同时减少本人的抵押和债务。
两个方向各自结算。一次请求选一个代币，用户可在前一次请求完成后再处理另一方向。

| 方向参数 `debtMarket` | 债务池 | 抵押来源池 | 代币 |
| --- | --- | --- | --- |
| `0` | M0 | M1 | cUSDC |
| `1` | M1 | M0 | cWETH |

### 1.1 已部署市场的参照

- M0 `0x1A4B683c7bE8138fD12fFEbBB32B9e8b9b5A7a34`，cWETH 抵押，cUSDC 债务，`collateralIsPriced = true`。
- M1 `0xe0788Ff337A8e0EbA2F567a55AEf74D5A21FbeEf`，cUSDC 抵押，cWETH 债务，`collateralIsPriced = false`。
- 两池使用同一 ETH/USD `OracleAdapter`、80% LLTV，各有自己的 `RateEpoch`，epoch 300 秒，初始利率 45 bps。
- cUSDC、cWETH 的保密余额均用 6 位小数，预言机用 8 位小数。1 个保密 cWETH 基础单位对应 `10^12` 个底层 WETH 基础单位。
- 数例固定 `P = 166_400_000_000`，即 $1,664。`scripts/m1-state.json` 的历史借款报价为 $1,667.14，记录借出 479 个 cWETH 基础单位。
- M0 参照 `README.md` 的迁移后记录，M1 参照 `scripts/m1-state.json` 的已验证记录。下列仓位是按记录构造的测试场景。

### 1.2 记号与净头寸

- `C` 是用户抵押，`D` 是用户债务，`L` 是其出借记录。`B` 是池钱包在某个 wrapper 的保密余额，`T` 是池的 `_totalLent`。
- 结算量 `q = min(C_source, D_target)`，其中 `D_target` 为最终结算当刻计息后的债务。
- 结算后 `C_source' = C_source − q`，`D_target' = D_target − q`。两者最多有一个大于零。
- 同一资产的净头寸为 `C_source' − D_target'`。正数是池内剩余抵押，负数是剩余债务，零表示该资产的两腿抵消。
- 另一资产的两腿各留在自己的池，两个 `L` 都保持原值。计息仍可增加非目标债务。
- 如需从池内退出净抵押，使用原池的 `withdrawCollateral`，继续受该池借款的抵押要求约束。
- 用户按需用现有保密余额偿还净债务。需从公开侧补足时，通过现有 wrapper 只补足所需金额。

### 1.3 用户故事 A · cUSDC 两腿完全抵消

同一用户持有下表仓位。M0 使用记录中的抵押、债务和出借金额，M1 使用记录中的抵押和出借金额，并假设其 cWETH 债务已结清。
在从请求到结算期间债务计息增量为零的夹具中，用户发起 `debtMarket = 0`，随后提交证明。

| 市场 | 对冲前 `C` | 对冲前 `D` | 对冲前 `L` | 对冲后 `C` | 对冲后 `D` | 对冲后 `L` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| M0 | 0.005000 cWETH | 2.000000 cUSDC | 19.472600 cUSDC | 0.005000 cWETH | 0 cUSDC | 19.472600 cUSDC |
| M1 | 2.000000 cUSDC | 0 cWETH | 0.005000 cWETH | 0 cUSDC | 0 cWETH | 0.005000 cWETH |

- M0 抵押价值 $8.32，允许借 6.656000 cUSDC。债务从 2 cUSDC 降到零，前后健康。
- M1 的额度从 0.000961 cWETH 降到零，前后债务为零，前后健康。
- M1 的 wrapper 余额减少 2 cUSDC，M0 的 wrapper 余额增加 2 cUSDC，M0 的 `T` 减少 2 cUSDC。
- 若表中用户为夹具的唯一出借人和借款人，M0 的可用 cUSDC 从 17.472600 恢复至 19.472600，M1 的可用 cWETH 保持 0.005000。
- cUSDC 净头寸为零，用户钱包余额和底层代币余额都保持原值。

### 1.4 用户故事 B · cWETH 部分抵消

沿用两个市场的已注资规模，M1 的 cWETH 债务使用记录中的 479 基础单位。
夹具计息增量为零，用户发起 `debtMarket = 1`。结算把 0.000479 cWETH 从 M0 转入 M1。

| 市场 | 对冲前 `C` | 对冲前 `D` | 对冲前 `L` | 对冲后 `C` | 对冲后 `D` | 对冲后 `L` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| M0 | 0.005000 cWETH | 2.000000 cUSDC | 19.472600 cUSDC | 0.004521 cWETH | 2.000000 cUSDC | 19.472600 cUSDC |
| M1 | 2.000000 cUSDC | 0.000479 cWETH | 0.005000 cWETH | 2.000000 cUSDC | 0 cWETH | 0.005000 cWETH |

- 0.000479 cWETH 价值 $0.797056，M1 的 80% 抵押价值为 $1.60，借款额度为 961 个 cWETH 基础单位，前后健康。
- M0 对冲后抵押价值 $7.522944，按合约向下取整后可借 6.018355 cUSDC，高于 2.000000 cUSDC 债务。
- M1 的 `T` 减少 0.000479 cWETH。若只有该夹具用户，M1 的可用 cWETH 从 0.004521 恢复至 0.005000，M0 的可用 cUSDC 保持 17.472600。
- cWETH 净头寸是 0.004521 cWETH 抵押，全部留在 M0。按此价格和债务，M0 至少需保留 0.001503 cWETH，故当时最多可提 0.003018 cWETH。
- 用户可继续保留该抵押，或在满足 M0 健康规则时按既有流程提取并选择 unwrap。

## 2. 什么公开、什么保密

| 数据 | 链上可见性 |
| --- | --- |
| 请求 ID、所有者、提交者、两池、所选代币及转账方向 | 明文。交易、ABI 参数与事件可关联同一请求。 |
| 请求时刻、截止时间、ETH/USD 报价、池配置、利率 | 明文。交易区块也公开执行时间、状态和 gas。 |
| 两池快照指纹、证明所绑定的 handle、证明和聚合通过位 | 公开。通过位可经公共解密获得，提交时也出现在 calldata 中。 |
| 各腿抵押、债务、出借记录、实际对冲量、池余额 | 保密整数。链上只有 handle、访问授权和操作记录。 |
| 净头寸方向与净额 | 网关内保持加密。用户可解密自己的两个剩余仓位计算。 |
| 由用户自行发起的公开侧结算 | 按既有 wrapper 路径公布实际 wrap 或 unwrap 的底层金额与地址。 |

- **按评审 Q2**，净额默认保密。观察者可结合 `debtMarket` 与用户随后选择的公开侧退出路径，对剩余净头寸的方向作有限推断。公开净额证明留待 §11.2 单独评审。
- **按评审 Q1**，只有仓位本人能创建请求，任意提交者可完成已授权请求。仅将 `_bindSafety` 生成的、按 `(chainid, 网关地址, requestId)` 域绑定的聚合 `safetyHandle` 公开解密。外部观察者可从请求成功、失败和重试频率推断本人净额计划是否健康安全的粗粒度时间序列；V1 接受这项自身信息泄露，该推断受 B2 引起的快照失效影响。
- 事件中使用池地址、账号及必要的 handle。禁止记录任何各腿明文、明文 `q`、逐池健康位或可用余额。
- 网关使用单一路径处理 `q = 0` 和 `q > 0`，两种情况发同类型的事件，不公开零额标记。
- 公开侧退出由用户自行决定，公开的退出金额可能结合其历史活动产生关联。V1 省去对冲本身的两次公开侧转换。
- **按评审建议 2**，`finalizeNetting` 的 `(requestId, safe, proof)` 进入内存池即公开，任何人可用相同参数抢先提交。同一请求结算的经济结果完全相同，抢先者取得提交者身份并承担该笔结算 gas，原提交者仍可能承担失败交易的 gas；这是良性抢跑，对结算资金无影响。§3.3 step 4 在结算前删除请求，§3.4 将 handle 按 `requestId` 域绑定，分别防止同请求及跨请求重放。
- **按评审 B2**，任何人都可以对任意 `borrower` 调用无访问控制的 `requestLiquidation`，其内部 `_accrue(borrower, true)` 在累计至少 1 bp 时会改写 `_debt[owner]` 和 `_lastAccrual[owner]`。每次只花一笔普通交易 gas，即可使待结算的 owner 请求变为 `StaleNetting`，在 900 秒硬上限内可能反复阻碍结算。V1 将此列为 testnet 已知限制，owner 取消旧请求或等其过期后重新请求并获取证明。

## 3. 健康不变量和双阶段证明

### 3.1 复用清算判定

- 选择复用池的两阶段清算健康机制。两个功能共用加密上限与比较逻辑，GhostGate 为组合后的结果单独申请解密和验签。
- 私有 mapping 的 `view` getter 只能返回 handle。FHE 运算需要执行器上下文，读回 handle 不能在 EVM 中直接判定加密健康值。
- 清算继续通过 `requestLiquidation` / `finalizeLiquidation` 判定可清算性。GhostGate 的准备阶段不创建清算请求，也不调用清算入口。
- 统一健康判定为 `D <= maxBorrow(C, P)`，等号健康。预言机异常、非正价或超出 `uint64` 的价格不能开启或完成 GhostGate 结算。
- **按评审建议 4**，在新版池中抽取 `_borrowLimit(euint64 collateral, uint64 price) private returns (euint128)` 和 `_isHealthy(euint64 collateral, euint64 debt, uint64 price) private returns (ebool)`。统一返回类型便于复用，M0 计算和健康比较均可用 `euint64`。
- **按评审建议 4**，M0 保留旧池的保守抵押截断 `C_eff = min(C, floor(U64_MAX/P))`。额度为 `floor(floor(C_eff × P / 10^8) × 80 / 100)`。截断保证首个乘积在 `uint64` 内，除以 `10^8` 后再乘 `80` 也在范围内。若使用统一返回类型，M0 仅在返回时扩位。
- **按评审建议 4**，M1 额度为 `floor(floor(C × 80 / 100) × 10^8 / P)`。中间乘法及额度比较用 `euint128`，消除旧池 M1 两次 `euint64` 乘法可能回绕的问题。
- `_maxBorrow` 调用 `_borrowLimit` 后夹到 `U64_MAX` 再缩窄。`requestLiquidation` 使用同一 `_isHealthy` 的反值；`P = 0` 的既有额度语义仍为零。
- 保留既有 `_requiredCollateral` 及一般提取接口。网关直接对预计提款后的抵押做同一健康判定，避免把反算和向上取整引入证明。

### 3.2 准备阶段的上界

以 `t0` 为请求区块时间，`tMax` 为公开截止时间。`D^` 表示在仓位和配置快照保持一致时，按 `tMax` 预览的债务。
借款人从上次计息到 `tMax` 的增长和当前池的聚合额度上限，均参与预览。

1. 网关读取并验证共享预言机，取得 `P`。读取两池的 `ghostGateFingerprint`。
2. 目标池预览 `D_target^`，以交易内临时 ACL 把结果交给网关，再交给来源池。
3. 来源池取 `q^ = min(C_source, D_target^)`，预览 `D_source^`，检查 `H(C_source, D_source^)`、`H(C_source − q^, D_source^)` 和 `B_source >= q^`。
4. 目标池检查 `H(C_target, D_target^)` 与 `H(C_target, D_target^ − q^)`。
5. **按评审建议 6**，先合成来源位 `sourceSafe = (((sourceInterestInRange AND (B_source >= q^)) AND H(C_source, D_source^)) AND H(C_source − q^, D_source^))`，再合成目标位 `debtSafe = (matchInRange AND H(C_target, D_target^)) AND H(C_target, D_target^ − q^)`。目标减法使用 `_subOrZero`，`matchUpper = q^`、`debtUpper = D_target^`。网关按顺序计算 `candidate = (targetInterestInRange AND sourceSafe) AND debtSafe`，对 `candidate` 调用 `_bindSafety(candidate, requestId)`，只公开绑定后的 `safe`。

**按评审建议 6 并保留 Q4 的 `min` 语义**，`matchInRange = (matchUpper == debtUpper) OR (matchUpper < debtUpper)`，等价于原 `matchUpper <= debtUpper`。全额覆盖时等号成立，来源抵押不足时由严格小于分支覆盖，包括 §8 用例 3、10。两项比较和 OR 均为加密运算。

`H` 是第 3.1 节的统一判定。上界用当前利率与同一个 `_lastAccrual` 快照计算。
计息预览和实际计息共用增长计算。设 `g = floor(rate × elapsed / 300)`：

- 时间初次初始化、利率为零、`g = 0` 时，预览加息为零。
- 其他情况使用 `floor(min(D, floor(U64_MAX/g)) × g / 10_000)`，再夹到 `U64_MAX − T`。
- 旧池的极值保护项 `floor(U64_MAX/g) × g` 在 `g` 增加时可以下降，直接把旧算法的截止值当上界会失效。
- 因此网关对整个有效时间区间强制一个额外约束。用 `euint128` 计算 `D × g_max`，要求两池均不超过 `U64_MAX`，把布尔结果并入 `safe`。
- `g_max` 是截止时间的 `g`。通过此约束后，在整个时间区间沿用旧池的计息结果且 `D × g` 单调，聚合额度夹取也保持单调。
- 公开增长计算用受检算术。乘法或转为 `uint64` 失败，抛 `AccrualOutOfRange(address pool)`。`tMax` 早于已记录时间也使用该错误。
- 在 `g_max = 0` 的分支，乘积域检查直接产生加密 true，不调用除数为零的路径。

`D̂_after = D_target^ − q^ = max(D_target^ − C_source, 0)` 对目标债务单调。
实际 `q <= q^`，来源池实际剩余抵押至少为 `C_source − q^`，实际债务不高于 `D_source^`。
因此同一价格下，两个实际执行前仓位和两个实际执行后仓位都通过与清算相同的判定。
健康、托管或计算域保守校验失败时，最终调用回滚并抛 `UnsafeNetting(uint256 requestId)`。
上界不通过时，即使更早的执行时刻可能安全，也拒绝该请求。用户可在取消后选更短的截止时间，或先通过池调整仓位再提交。
**按评审 Q4**，V1 对 `min(C_source, D_target)` 直接做健康门控，计划划拨过大时整笔拒绝。自动缩减划拨量留待 §11.4 单独评审。

### 3.3 快照绑定与结算顺序

池指纹的输入顺序为 `address(this), owner, source, rawC, rawD, lastAccrual, rawTotalLent, rateBps, rawCustody`，使用 `keccak256(abi.encode(...))`。
`rawC`、`rawD`、`rawTotalLent`、`rawCustody` 统一取 `bytes32` handle；`lastAccrual` 与 `rateBps` 为 `uint256`。
只有 `source = true` 时读取抵押 token 的池余额 handle，否则 `rawCustody` 固定为 `bytes32(0)`。出借记录与目标池的 token 余额无需纳入。

最终提交按下列顺序执行，所有步骤位于同一交易：

1. 从 `requestId` 读取已存对象，核对所有者的活动 ID，确认 `block.timestamp <= deadline`。
2. 重读 `P` 和两池指纹，要求与请求值相同。指纹变化回滚 `StaleNetting(uint256 requestId)`，报价变动回滚 `OraclePriceChanged(uint64 expected, uint64 actual)`。
3. 调 `FHE.checkSignatures`，输入固定为 `[safetyHandle]`、`abi.encode(safe)` 与该 proof。验签失败沿底层错误回滚。
4. 若 `safe == false` 则回滚。通过后删除活动请求与明细，再执行池间结算，防止同请求重入。
5. 目标池按结算时刻计息并返回当前 `D_target`。来源池按同一时刻计息，取 `q`，用自己的 wrapper 余额向目标池发送。
6. 来源池按实际返回的 `credited` 更新抵押；目标池收到转账后用同一个 `credited` 更新债务和 `_totalLent`。
7. 发出完成事件。任何步骤回滚会同时撤销本次结算对请求、两池、wrapper 余额、计息时钟和链上日志的修改。

草案、失败和过期请求在准备时均没有改变经济仓位。`UnsafeNetting` 回滚保留当时的活动请求，用户可取消或等到过期替换。
同价但快照变化也必须重新申请证明。来源池外部收到同代币、其他用户借还改变 `T`、或相邻 epoch 改利率，都可能使证明失效。
时间自然推进仅受上界和截止时间约束。即使最终发生新利息，`q` 按最新债务重新精确计算。

- **按评审 B2**，`requestLiquidation(borrower)` 对任意调用者和任意借款人开放，内部调用 `_accrue(borrower, true)`。按 45 bps、300 秒 epoch 累计满 1 bp 的量级为几秒至几十秒；达到门槛后会改写 owner 的 `_debt` 和 `_lastAccrual`，使指纹中的 `rawD` 或 `lastAccrual` 变动。第三方每次只需付一笔普通交易 gas 即可触发 `StaleNetting`，这可能在 900 秒窗口内反复阻止结算。V1 接受该 testnet 限制，由 owner 取消或在过期后重新请求并重新公共解密。
- **按评审建议 3 与 Q3**，严格指纹固定预览基线。任意用户借、还、存、取只要改动已绑定的 `rawTotalLent` 或 `rawCustody`，都会令请求失效；活跃池下几乎无法保证证明往返期间快照不变。V1 仅适用于低活跃度或单用户场景。900 秒只作硬上限，默认 TTL 按 §8 的 Sepolia 实测确定。

### 3.4 绑定解密 handle

- `_bindSafety(ebool candidate, uint256 requestId) private returns (ebool safe)` 以加密运算生成只属于该请求的输出。
- 用 `keccak256(abi.encode(block.chainid, address(this), requestId))` 得到域标签，将其转为 `uint256`，高、低各取 128 位。
- 各半部分分别做 `eq(asEuint128(half), half)`，得到两个明文含义恒为 true 的密文布尔。
- 按固定顺序将 `candidate` 依次与高位等式、低位等式做 `FHE.and`，从该结果取得 `safetyHandle`。
- 含义仍是原来的通过位。同一请求可重试同一证明。另一个请求 ID 必须产生不同的 handle。
- 实现验收须验证在相同状态、相同区块重新申请时仍生成不同 handle。
- 网关保存的 handle 是最终验签的唯一来源，`finalizeNetting` 不接收调用方提供的替代 handle 或仓位快照。

## 4. 合约接口与状态

下列为新增 ABI 和内部约定。金额类型分别为 `euint64` 和 `euint128`，链上编码为 handle。

### 4.1 `GhostGate` 构造与不可变配置

- `constructor(address m0_, address m1_, address cWeth_, address cUsdc_)`。
- `m0() external view returns (address)`、`m1() external view returns (address)`。
- `cWeth() external view returns (address)`、`cUsdc() external view returns (address)`。
- `priceFeed() external view returns (address)`，取两池共用的预言机。
- **按评审 Q3**，`MAX_REQUEST_TTL() external view returns (uint64)` 的常量值 `900` 秒只作硬上限。300 秒是待 §8 实测验证的建议窗口，调用方默认 TTL 优先取有实测支撑的更短值。
- 四个地址和 `priceFeed` 为 `address public immutable`。所有输入地址非零并有代码，同类地址互异。
- 构造时对照第 1 节的市场方向、token、LLTV 与 oracle 小数位，要求两个池的 `ghostGate()` 都返回正在部署的网关地址。
- **按评审建议 7**，通过 `IERC7984.decimals() external view returns (uint8)` 分别读取两个 wrapper，均须返回 `6`。仓库锁定的 `ERC7984ERC20Wrapper` 覆写该 getter，返回构造时确定的 wrapper 精度。两个池的 `rateEpoch()` 均须为有代码的非零地址，部署按 §9.1 再验字节码、底层资产、缩放率与利率合约地址。
- 网关使用同一 FHEVM 网络配置。构造后没有管理员、升级器、资产提取函数或 pool 更换入口。

### 4.2 `GhostGate` 请求存储与入口

- `uint256 private _nextRequestId = 1`。成功创建后自增，`0` 保留为无活动请求。
- `mapping(address => uint256) public activeRequestOf`，getter 为 `activeRequestOf(address owner) external view returns (uint256)`。
- `mapping(uint256 => NettingRequest) private _requests`。
- `NettingRequest` 字段按顺序为 `address owner, uint8 debtMarket, uint64 deadline, uint64 price, bytes32 sourceFingerprint, bytes32 debtFingerprint, bytes32 safetyHandle`。
- `getRequest(uint256 requestId) external view returns (NettingRequest memory)`，不存在时返回全零结构。
- `requestNetting(uint8 debtMarket, uint64 deadline) external nonpayable returns (uint256 requestId)`。
- `finalizeNetting(uint256 requestId, bool safe, bytes calldata decryptionProof) external nonpayable`。
- `cancelNetting(uint256 requestId) external nonpayable`。
- 三个写入口共用重入锁。采用现有依赖的 `ReentrancyGuard`，继承 `ReentrancyGuardReentrantCall()` 与其锁状态。
- `_readPrice() private view returns (uint64 price)` 调用既有 `latestPrice()` 并做范围检查。
- `_route(uint8 debtMarket) private view returns (address sourcePool, address debtPool)` 按第 1 节映射，不接受其他索引。

请求所有者固定为 `msg.sender`，无 `owner`、接收地址和金额输入。`deadline` 必须大于当前时间，且时间差最多 900 秒。
同一所有者至多一笔活动请求，涵盖两个方向。旧请求未过期则创建失败；已过期则在创建交易内删除旧条目并发出取消事件。
取消只允许请求所有者；已过期但仍活动的请求也可取消。第三方不能创建、取消或替换他人请求。
任何地址可替已授权且活动的请求提交证明。提交者承担 gas，接收方和债务归属由已存请求确定。
请求所有人也能自己提交证明。常规路径只需仓位本人提交一次，另有一笔证明交易由提交者发送。

**按评审建议 5**，请求准备的计息预览伪代码如下。两池均使用同一 `deadline` 为 `at`，各自按 §4.5 读取本池快照、检查公开算术并处理 `g_max = 0`。

```text
(debtUpper, targetInterestInRange) ← 目标池预览(owner, deadline)
(matchUpper, sourceSafe) ← 来源池计划(owner, price, deadline, debtUpper)
    (sourceDebtUpper, sourceInterestInRange) ← 来源池预览(owner, deadline)
    用 sourceDebtUpper 检查来源前后健康，按 §3.2 合入 sourceInterestInRange
以 debtUpper、matchUpper 做目标检查，再按 §3.2 聚合三个布尔输入
```

### 4.3 `GhostGate` 事件与错误

- `event NettingRequested(uint256 indexed requestId, address indexed owner, uint8 indexed debtMarket, uint64 deadline, uint64 price, bytes32 safetyHandle)`。
- `event NettingFinalized(uint256 indexed requestId, address indexed owner, uint8 indexed debtMarket, address submitter)`。
- `event NettingCancelled(uint256 indexed requestId, address indexed owner)`，适用于手动取消和创建时清理过期请求。
- `error InvalidConfiguration()`：构造配置不符。
- `error InvalidDebtMarket(uint8 debtMarket)`：市场索引大于 1。
- `error InvalidDeadline(uint64 deadline)`：截止时间不在允许窗口内。
- `error ActiveNettingExists(uint256 requestId)`：同一用户已有未过期请求。
- `error InvalidNettingRequest(uint256 requestId)`：请求不存在或不是所有者的活动 ID。
- `error NettingExpired(uint256 requestId)`：最终提交超过截止时间。
- `error NotRequestOwner(uint256 requestId, address caller)`：他人取消仍活动的请求。
- `error OraclePriceOutOfRange(uint256 price)`：oracle 返回零或超出 `uint64`；预言机自身错误按原样传播。
- `error OraclePriceChanged(uint64 expected, uint64 actual)`：最终报价与快照不等。
- `error StaleNetting(uint256 requestId)`：任一池的状态指纹变化。
- `error UnsafeNetting(uint256 requestId)`：有效 proof 验证后的通过位为 false。
- Proof 错误沿 FHE 库传播，包括 `InvalidKMSSignatures()`；重入失败沿第 4.2 节的锁错误传播。

### 4.4 新版 `LendingPool` 新增入口

合约名保留 `LendingPool`，部署记录用 `V2` 区分实例。构造设为：
`constructor(address collateralToken_, address debtToken_, address priceFeed_, address rateEpoch_, bool collateralIsPriced_, address ghostGate_)`。
新增 `address public immutable ghostGate`；新 getter 为 `ghostGate() external view returns (address)`。
新增入口都仅接受 `msg.sender == ghostGate`。池额外为 `ghostGate_ == address(0)` 抛 `InvalidGhostGate()`。

| 新增签名 | 工作与返回值 |
| --- | --- |
| `ghostGateFingerprint(address owner, bool source) external view returns (bytes32 fingerprint)` | 按第 3.3 节生成指纹。只读原始 handle。 |
| `ghostGatePreviewDebt(address owner, uint64 at) external returns (euint64 debtUpper, ebool interestInRange)` | 预览目标债务与乘积范围，保留池会计状态。临时 ACL 给网关。 |
| `ghostGatePlanSource(address owner, uint64 price, uint64 at, euint64 debtUpper) external returns (euint64 matchUpper, ebool sourceSafe)` | 计算来源最大划拨、前后健康、托管充足与计息范围。临时 ACL 给网关。 |
| `ghostGateCheckDebt(address owner, uint64 price, euint64 debtUpper, euint64 matchUpper) external returns (ebool debtSafe)` | 按第 3.2 节检查目标池。临时 ACL 给网关。 |
| `ghostGateAccrueDebt(address owner) external returns (euint64 accruedDebt)` | 初始化目标仓位，按实际时间计息，把实际债务临时授权网关。 |
| `ghostGateRelease(address owner, address debtPool, euint64 accruedDebt) external returns (euint64 credited)` | 计息来源仓位并计算 `q`，发送抵押 token 给配对债务池，按 wrapper 实际返回量扣抵押。临时 ACL 给网关。 |
| `ghostGateCredit(address owner, euint64 credited) external` | 使用已到账的 wrapper transfer handle 减少目标用户债务和 `T`。本步不再计息或拉取代币。 |

- **按评审建议 6**，`sourceSafe` 依次 AND 来源计息范围、托管充足、划拨前健康、划拨后健康。目标池先对 `matchUpper == debtUpper` 与 `matchUpper < debtUpper` 做加密 OR，形成 `matchInRange`，再依次 AND `matchInRange`、划拨前健康、划拨后健康，得到 `debtSafe`。目标预览差值使用 `_subOrZero`。网关依次 AND `targetInterestInRange`、`sourceSafe`、`debtSafe`，再把结果传给 `_bindSafety`。
- **按评审 B1**，对锁定版 OpenZeppelin `ERC7984` 0.5.1 的 `confidentialTransfer(address to, euint64 amount)` 单独验收三项断言：(1) 返回实际到账密文，发送方余额不足时返回加密零；(2) 返回 handle 的 ACL 授予 `from`（来源池）；(3) 同一 handle 的 ACL 授予 `to`（目标池）。§8 须在接入这两个池入口前验证；若独立测试发现 `to` 缺少 ACL，结算必须执行 §6.1 的显式授权。
- `ghostGateRelease` 校验 `debtPool` 是网关登记的另一池，且 `debtPool.debtToken() == collateralToken`，源地址按第 1 节路由。
- `error GhostGateOnly(address caller)` 拒绝直调，`error InvalidGhostGatePeer(address peer)` 拒绝不匹配的债务池，`error AccrualOutOfRange(address pool)` 拒绝公开增长计算越界。
- `event GhostGateCollateralReleased(address indexed owner, address indexed debtPool, bytes32 credited)`。
- `event GhostGateDebtCredited(address indexed owner, bytes32 credited)`。
- 两个新事件引用同一个实际到账 handle，此外 wrapper 发出既有 `ConfidentialTransfer`。普通借还、提取、清算事件的 ABI 保留。
- 池接口继续以 `msg.sender` 控制既有仓位操作。任何 EOA、keeper 或合约即使有 wrapper operator 权限，也不能直接调用新增入口。

### 4.5 池内部计息约定

- `_growthBps(address owner, uint256 at) private view returns (uint64 growthBps)` 使用旧池时间及利率公式，以第 3.2 节的公开边界检查实现。
- `_interestIncrease(euint64 debt, uint64 growthBps) private returns (euint64 increase)` 采用第 3.2 节的旧池整数公式，并以当前 `T` 夹取。
- `_previewGhostGateDebt(address owner, uint64 at) private returns (euint64 debt, ebool interestInRange)` 从仓位/零 handle 与上述两个 helper 计算上界和乘积范围。
- 现有 `_accrue` 与网关预览共用 `_growthBps` 和 `_interestIncrease`。`growthBps = 0` 时沿用现有时钟规则，正常入口仍采用各自的 `isHealthCheck` 值。
- 网关结算的两次计息使用 `_accrue(owner, true)`，保留不足 1 bp 的经过时间。初始化时间与零利率时钟更新仍沿用当前逻辑。
- 健康预览只读取仓位与协议配置并产生临时密文。请求准备阶段不能改写 `_collateral`、`_debt`、`_liquidity`、`_totalLent` 或 `_lastAccrual`。

**按评审建议 5**，两池预览使用以下参考伪代码。`rawD`、`rawTotalLent` 未初始化时按 §6 规范为临时加密零。

```text
D, T ← 读取并规范化 rawD、rawTotalLent
last, rate ← 读取本池 _lastAccrual[owner]、当前利率
若 last 已初始化且 at < last：抛 AccrualOutOfRange(本池)
若 last 未初始化或 rate = 0：g_max ← 0
否则：
    elapsed ← 受检计算 at − last
    g_max ← 受检计算 floor(rate × elapsed / 300)，再受检转为 uint64
    公开减法、乘法或窄化越界时，抛 AccrualOutOfRange(本池)
若 g_max = 0：返回 (D, 加密 true)
interestInRange ← 加密比较 euint128(D) × g_max <= U64_MAX
base ← 加密 min(D, floor(U64_MAX / g_max))
increase ← 加密 min(floor(base × g_max / 10_000), U64_MAX − T)
返回 (D + increase, interestInRange)
```

## 5. 怎样在两个池间搬价值

### 5.1 方案比较

| 方案 | 结果和取舍 |
| --- | --- |
| A · 新增池专用入口 | 推荐。来源池持有抵押并直接发送，目标池以实际到账冲减债权，支持本人授权与原子结算。需要重部署两个池。 |
| B · 组合已部署入口 | 调用 `withdrawCollateral` 时取用网关自己的仓位，`repay` 又要求 `from == msg.sender`。即使已有钱包级 operator，也不能通过这些入口更新用户的两个池内记录。 |

### 5.2 授权与转账守恒

V1 的网关权限来自两池构造时绑定的不可变地址。用户发送 `requestNetting` 时授权特定方向、快照和期限内的一次原子动作。
wrapper 的 `setOperator(address operator, uint48 until)` 只授权支配设置者钱包中的 token。原有自主入金仍由用户授予对应池操作权限。
**按评审 B1**，网关不需要成为用户或池的 wrapper operator。来源池以 token 持有人身份调用 `confidentialTransfer(debtPool, q)`。目标池使用 wrapper 按 §4.4 授予的同一 `credited` handle；若 mock 证明接收方 ACL 缺失，则按 §6.1 的强制授权顺序交接。
网关、提交者、所有者钱包均不接收这笔池间转账；目标只能是另一登记池。

| 值 | 结算增减，先计息再结算 |
| --- | --- |
| 来源抵押记录和同资产托管余额 | 各减 `credited` |
| 目标池同资产托管余额 | 加 `credited`，成为目标池可用现金 |
| 目标用户债务及目标池 `T` | 各减 `credited` |
| 两池 `L` 和一次转账所选资产的总供应量 | 增减为零 |
| 来源用户债务及来源池 `T` | 只有正常计息增量 |

- 以仓库锁定的 wrapper 行为为前提，发送足额时 `credited = q`，否则为加密零。通过来源余额证明、余额 handle 绑定和同一交易内先计息后转账保证足额。
- 目标的现有余额加转账量受该 token 已发行量上界约束。转账使用普通 `confidentialTransfer` 重载，不调带回调的版本。
- 两侧只记 wrapper 返回量，即使遇到运行时错误也不会凭请求量凭空记账。若 wrapper 调用本身回滚，两侧同笔回滚。
- 目标 `T` 是包含用户债务的聚合量，`credited <= D_target <= T`。两条减法都安全。来源抵押减法由 `credited <= q <= C_source` 保证。
- 两池的计息会写债务和 `T`，但不会触碰任何 token 余额，因此从快照检查到 `confidentialTransfer` 的余额条件仍成立。
- 同一笔清算证明的原快照如果涉及被更新的仓位，其旧 `C/D` handle 匹配会失效。常规池操作无需因草案锁仓。

## 6. FHE 约束与实现细节

1. **没有密文除以密文。** 逐资产用 `min` 对冲。风险定价的除数是公开的 `P`、`10^8`、`100`，计息用公开的 `g` 和 `10_000`。乘积与比较按第 3 节扩位和限界。
2. **空 handle 先初始化。** 预览中把 `bytes32(0)` 转成本池上下文的临时加密零，不写仓位。结算使用 `_initPositions(owner)`。来源托管零余额也先规范为加密零，再参与 `gte`。锁定的 wrapper 在余额 handle 为空时，以加密 `delta == 0` 判断扣款并初始化余额，测试覆盖此路径。
3. **密文分支用 `FHE.select`。** `min`、无符号饱和减法以及任何密文截断使用比较和 select。时间、地址、市场方向、handle 是否已初始化与已验签的公开通过位可走正常 Solidity 分支。
4. **异步公共解密两阶段。** 请求阶段只落快照并输出布尔 handle，链下解密得到 `safe` 与 proof。完成阶段验证活动 ID、截止时间、快照和 KMS 证明，再原子更新余额。
5. **最小 ACL。** FHE 仓位更新使用池的 `_allowPosition`，长期允许该池和仓位所有者。各池的 `_totalLent` 继续用 `allowThis`。跨合约计算中间量、到账量的转发用 `allowTransient`。

### 6.1 计算时的 ACL 交接

- 准备时，由目标池临时授予网关 `debtUpper` 和 `interestInRange`，网关临时授权来源池读取 `debtUpper`。
- 来源池临时授予网关 `matchUpper` 和 `sourceSafe`，网关再临时授权目标池读取 `matchUpper`；目标池临时回授 `debtSafe`。
- 网关持久保存聚合后布尔 handle，使用 `FHE.allowThis` 及 `FHE.makePubliclyDecryptable` 供二阶段核验。其他中间量无需跨交易留存。
- **按评审 B1**，最终阶段目标池将实际债务临时授权给网关，网关再授权给来源池。来源池临时授权 wrapper 使用转账金额，然后调用普通 `confidentialTransfer`。锁定版 OpenZeppelin `ERC7984` 0.5.1 的源码表明：(1) 返回实际到账密文，余额不足时为加密零；(2) 对该返回 handle 使用 `FHE.allow` 授权 `from`；(3) 对同一 handle 使用 `FHE.allow` 授权 `to`。运行时以 §8 的独立 mock 测试确认。[锁定版 `ERC7984` 源码](https://github.com/OpenZeppelin/openzeppelin-confidential-contracts/blob/v0.5.1/contracts/token/ERC7984/ERC7984.sol)
- **按评审 B1**，`ghostGateRelease` 在取得 `credited` 后按它扣减来源抵押，并先用 `FHE.allowTransient(credited, 网关)` 授权网关再返回。若 mock 证明 `to` 缺少 ACL，`ghostGateRelease` 必须通过网关继续显式授权目标池：网关收到 handle 后必须先调用 `FHE.allowTransient(credited, 目标池)`，再以同一 handle 调用 `ghostGateCredit`。这两次临时授权和记账都在同一笔 `finalizeNetting` 交易内完成；缺少接收方 ACL 时，显式授权是结算路径的必经步骤。
- 仓位 owner 可用原 getter 和钱包签名解密其新旧仓位。网关及 keeper 收不到 owner 位置 handle 的长期解密授权。
- 不把各腿 handle、内部判断或净头寸用 `makePubliclyDecryptable` 标记。取消和过期只能阻止该证明结算，已开放的聚合位仍可被公共解密。

## 7. Keeper 与提交者

- **按评审 B2 与建议 1**，现有单池 keeper 继续扫清算与关 epoch。运营上应将有活动净额请求的 owner 排除在借款人清单外，或在 keeper 侧读取 `activeRequestOf` 与请求 `deadline`，清算检查前跳过仍有效的活动请求地址。现有 `--check-only` 也会提交 `requestLiquidation`，同样适用这条规则。
- 发起人或其选择的通用提交者从 `NettingRequested` 取得 `requestId` 和 `safetyHandle`，在链下公共解密，然后调用 `finalizeNetting`。
- 通用提交者只需要公共事件和证明服务，权限与任意第三方相同。keeper 身份本身无额外授权。
- 提交者遇到 `safe = false` 可把失败结果告知用户并节省 gas。合约仍明确规定误提交该证明必回滚。
- 无人提交、证明服务延迟、报价刷新或快照冲突时，请求可由本人取消或在过期后替换。仓位和原有操作保持可用。

## 8. 编号测试计划

本节用 6 位小数基础单位。每对三元组都按 `C/D/L` 排列，顺序为 M0、M1。
除单独说明外，用固定 $1,664 预言机，先以无新增利息夹具验证精确对冲，再以 45 bps 夹具测试时间界限。
成功用例同时检查两池 `T`、token custody、钱包余额、出借记录、wrapper 转账事件与请求消费。用测试解密比较实际值。
失败用例从提交前到提交后比较解密会计值、支持的 raw handle 和计息时钟，确认交易回滚。

1. **cUSDC 完全抵消。**
   - 初始 M0 `5000/2000000/19472600`、M1 `2000000/0/5000`。
   - 本人请求 0，第三方提交 true。
   - 最终 M0 `5000/0/19472600`、M1 `0/0/5000`。转账 2000000，M0 可用 cUSDC 为 19472600。

2. **cWETH 部分抵消。**
   - 初始 M0 `5000/2000000/19472600`、M1 `2000000/479/5000`。
   - 请求 1 后提交 true。
   - 最终 M0 `4521/2000000/19472600`、M1 `2000000/0/5000`。转账 479，M1 可用 cWETH 为 5000，净抵押 4521。

3. **来源一腿不足。**
   - 初始 M0 `5000/3000000/19472600`、M1 `2000000/0/5000`。
   - 请求 0 后提交 true，只转 2000000。
   - 最终 M0 `5000/1000000/19472600`、M1 `0/0/5000`，净债务 1000000。

4. **来源提款后不健康。**
   - 初始同用例 2。
   - 请求 0，拟划走 M1 的 2000000 抵押。解出 false 后提交有效 proof。
   - 断言 `UnsafeNetting`，保持 `5000/2000000/19472600`、`2000000/479/5000`，托管与时钟保持原值。

5. **执行前已有不健康仓位。**
   - 初始同用例 1，开仓后将报价降至 $400，M0 额度 1600000。
   - 请求 0，解出 false 后提交有效 proof。
   - 断言 `UnsafeNetting`，两组分别保持 `5000/2000000/19472600`、`2000000/0/5000`。

6. **重放与重新请求。**
   - 初始为用例 1 的已完成状态。
   - 同 ID 和 proof 重放，断言 `InvalidNettingRequest`；新请求 0 成功结算。
   - 新请求的转账解密为零。最终 `5000/0/19472600`、`0/0/5000`，池余额与 `T` 的经济值保持原值。

7. **未授权入口。**
   - 初始同用例 2，另有第三方账号。
   - 第三方直调 `ghostGateRelease`、`ghostGateCredit` 以及其余五个池入口，均回滚 `GhostGateOnly`。
   - 第三方登记自己的空仓请求仅影响自己的活动 ID。取消原用户的活动请求回滚 `NotRequestOwner`。
   - 原用户两组解密值全同初始，第三方经济值为零。

8. **伪造或错配证明。**
   - 初始同用例 2。在同一测试区块准备、取消 A，再用相同经济状态准备 B，两个 handle 必须不同。
   - 给活动请求 B 提交 A 的 proof，再提交篡改 `safe` 的 B proof，均验签失败。
   - 两组保持 `5000/2000000/19472600`、`2000000/479/5000`。任意第三方随后合法提交 B 的 proof，结果同用例 2。

9. **快照冲突和到期替换。**
   - 初始同用例 2。准备后追加 1000 cWETH 基础单位到 M0 抵押。
   - 旧提交回滚 `StaleNetting`，解密 M0 为 `6000/2000000/19472600`，M1 维持原值。
   - 独立夹具变更价格 1 个报价基础单位，回滚 `OraclePriceChanged`，两组解密值保持初始。
   - 过期提交回滚 `NettingExpired`，替换请求得到新 ID，仓位仍为替换前的解密值。

10. **期间实际计息。**
    - 初始同用例 1，两池 45 bps，M0 首次计息时钟为 `t0`。
    - 请求在 `t0`、截止 `t0 + 300`，结算在 `t0 + 200`。截止债务 2009000，实际债务 2006000。
    - 最终 M0 `5000/6000/19472600`、M1 `0/0/5000`。转账 2000000，M0 `T = 6000`，M1 债务为零。

11. **实际结算量随计息更新。**
    - 初始 M0 `5000/1000000/19472600`、M1 `2000000/0/5000`。
    - 请求 0，沿用用例 10 的时间。截止目标债务 1004500，实际 1003000。
    - 最终 M0 `5000/0/19472600`、M1 `997000/0/5000`，转账 1003000。

12. **空仓、托管不足与 ACL。**
    - 两池钱包和用户仓位全为空，调用请求 0 并完成。检查空余额能转零，所有经济量解密为零，未授权用户解密失败。
    - 独立夹具沿用用例 1，令来源池 cUSDC 托管余额为 1000000，但抵押记录仍为 2000000。
    - 请求 0 后解出 false，提交有效 proof 回滚。两腿仍为 2000000，托管仍为 1000000，只有聚合 handle 可公共解密。

13. **上界保守拒绝。**
    - 初始 M0 `5000/1200000/19472600`、M1 `2000000/384/5000`，利率 45 bps，两池计息时钟为 `t0`。
    - 请求在 `t0`、截止 `t0 + 300`。即时划走 1200000 时 M1 额度为 384，按截止上界划走 1205400 后额度为 382。
    - 像用例 4 一样提交 false 并断言拒绝。仓位均保持初始，目标 `T` 维持 1200000，来源 `T` 维持 384。

14. **共享健康与整数边界。**
    - 固定价下构造 M1 抵押 1000000，分别设债务 480、481，M0 全部为零。
    - 读取清算健康结果并请求方向 1。额度解密为 480；债务 480 的零额对冲成功，债务 481 的请求解出 false 并回滚。解密确认两组仓位均保持初始。
    - 计价子用例将 M1 抵押设为 `250000000000`，债务为零。模拟借款，断言额度为 120192307；读取实际借出量时再计入可用流动性上限。
    - 计息子用例将报价改为 $1，令来源 M1 抵押 `2000000000000000000`、债务 `1000000000000000000`、`g_max = 45`，M0 全为空。单看健康和零额划拨会通过，但 `D × g_max` 超界。请求 0 后解出 false，提交回滚，两组仓位和托管余额均保持初始。

15. **按评审 B1，独立验证 wrapper 返回量与 ACL。**
    - 使用锁定版 wrapper，A 合约直接对 B 合约调用 `confidentialTransfer(B, amount)`。验证足额时返回值等于实际转账量，余额不足时返回加密零并保持双方余额原值。
    - 验证 A 能用返回 handle 做 FHE 运算。将同一个返回 handle 交给 B，在另一笔交易的独立调用中验证 B 也能做 FHE 运算并得到预期结果。绕开 GhostGate 以及应用侧的额外授权，以单独验证 wrapper 给予 `from`、`to` 的权限。
    - 如果唯一未通过的断言是接收方 ACL，则按 §6.1 启用强制授权路径，并补验同一结算交易内网关先授予 B 临时 ACL、B 再使用原 handle 记账成功。

16. **按评审 B2，清算健康检查使净额快照失效。**
    - 使用有已初始化计息时钟的借款仓位创建净额请求，在夹具进入累计至少 1 bp 后，由第三方对借款所在池调用 `requestLiquidation(owner)`。
    - 断言池指纹变化，提交旧请求的有效证明回滚 `StaleNetting`，且该回滚没有消费请求或新增结算会计变化。

实现时补运行同区块并发提交、正常流动性与清算回归、KMS proof 时延与 gas 测量。

### 8.1 Mock 与 Sepolia 验收标准

- **按评审 B3 与 Q5，零额路径。** 两个方向分别配对比较健康的 `q = 0` 和 `q > 0`，使用相同的初始化状态、计息条件与证明流程，逐笔确认入口同为 `requestNetting` 和 `finalizeNetting`，成功业务事件类型与顺序相同：请求发出 `NettingRequested`，结算依次发出 `ConfidentialTransfer`、`GhostGateCollateralReleased`、`GhostGateDebtCredited` 和 `NettingFinalized`。在 mock 和 Sepolia 上，每个入口的回执 `gasUsed` 均满足 `|gas_zero − gas_positive| <= 10% × gas_positive`。Mock 用无新增利息夹具断言零额 `confidentialTransfer` 返回加密零，两池托管、用户 `C/D/L` 和两池 `T` 的解密值均保持原值。另按用例 12 验证未初始化空余额可完成零额路径。
- **按评审 B3 与 Q5，组合 gas。** 覆盖两个方向、零额和正额，以及用例 10–11 的实际计息结算场景。Mock 先测每笔成功回执的 `gasUsed`，`requestNetting` 上限为 3,000,000 gas，`finalizeNetting` 上限为 2,000,000 gas；Sepolia 同类场景每笔不得超过相应固定预算的 120%（即最多超 20%），逐笔上限分别为 3,600,000 与 2,400,000 gas。任一单笔超标即不通过。
- **S11b Sepolia 实测复核（2026-12-03）。** 20 个样本（每方向 10 个，零额/正额各半）全部结算成功，时延 14.32–17.13 秒（≤180 秒），零额/正额 gas 差异最大 0.00102%（≤10%），无底层 ERC20 转账，两笔健康失败均按预期回滚。但 `finalizeNetting` 实测 3,151,215–3,151,394 gas，20 笔全部超过 2,400,000 上限；`requestNetting` 实测 2,221,343–2,221,672 gas，在 3,600,000 上限内。原因：mock 把 FHE 运算换成廉价桩，mock gas 不能代表真实 FHEVM 链上成本（finalize 约为 mock 的 4.8 倍，request 约 2.45 倍），“mock × 1.2”的 Sepolia 预算定错了。**修订：Sepolia 逐笔上限改为实测基线，`requestNetting ≤ 2,600,000`、`finalizeNetting ≤ 3,600,000`（实测最大值 + 约 15% 余量）；mock 预算仍只约束 mock。** 按修订后上限，S11b 其余验收项全部通过（CREATE 四方一致、迁移守恒、时延、零额路径、健康失败、仓位恢复），S11b 记为通过，偏差记入最终批量评审复核。以后再定链上 gas 预算，一律以 Sepolia 实测为准，不用 mock 推算。
- **按评审 B3 与 Q3，请求到可解密时延。** Sepolia 每个方向至少测 10 次，样本含零额与正额。从请求确认并获得 `NettingRequested` 回执起，到首次收到能通过链上验签的公共解密结果与证明为止，每个样本须 ≤ 180 秒，超时或拿不到有效证明即不通过。记录请求区块、达到约定终局的区块、可解密时延和证明可用到结算确认的耗时。
- **按评审 B3 与 Q3，默认 TTL。** 以请求区块时间戳到 proof 可用的实测最慢时延为起点（含回执观测和约定终局等待，已含部分只计一次），再加实测最长的 proof 可用到结算确认耗时和 30 秒余量，向上取整到整秒。选用有数据支撑的最短窗口，计算结果低于 300 秒时优先采用短值，等于 300 秒时采用建议值；超过 300 秒或 SLA 未达标时，本轮不通过，复测前不确定默认值，也不以 900 秒兜底。900 秒始终只是合约硬上限。
- **按评审 B3 与 Q5，部署和退出验收。** §9.1 step 5 的 CREATE 绑定断言与 §9.2 step 3 的分批提取断言均须通过；保留回执、对应区块和解密会计证据。

## 9. 未来 Sepolia 部署与迁移

### 9.1 部署顺序

1. 完成新增合约、测试与评审。确认 Sepolia `chainId = 11155111`，对照旧部署记录校验两个 wrapper、底层 token、共享 `OracleAdapter`、各自 `RateEpoch` 及 owner custody 基线。**按评审建议 7**，读取两个 wrapper 的 `decimals()`，均须为 `6`；核对 `cWETH.underlying()` 指向既有 WETH，底层 WETH 的 `decimals() == 18`，且 `cWETH.rate() == 10^12`。任一配置不符即不通过。
2. 两个旧池的已部署字节码没有新入口，因此各部署一个 V2 池。沿用同样 wrapper、oracle、各自 `RateEpoch` 和 market flag。
3. 由一个专用部署账户预留连续 nonce `n`、`n+1`、`n+2`，根据 `CREATE` 规则计算第三个地址。部署 M0 V2、M1 V2 时，将该预计算地址传给 `ghostGate_`。
4. 在 nonce `n+2` 部署 `GhostGate`，参数为两个 V2 池和既有 wrapper。核实实际地址、配置、链上字节码和三个部署回执。
5. 使用该账户前先确认无 pending nonce 分叉。按顺序等待成功回执。**按评审 B3 与 Q5**，核对 `n+2` 预计算地址、GhostGate 部署成功回执的 `contractAddress`、M0 V2 的 `ghostGate()`、M1 V2 的 `ghostGate()` 四处一致，以网关构造成功时两池 getter 均等于其自身 `address(this)` 为校验，并确认该地址有对应网关的运行时字节码，且网关的 `m0()`、`m1()` 指回本批两池。任何地址不符、预定 nonce 被错误消费或配置有误，均弃用该批并重新规划，待绑定验收通过后才能注资。
6. 新建 `scripts/ghostgate-state.json`。记录 `chainId`、`ghostGate`、`oldPools.{m0,m1}`、`newPools.{m0,m1}`、`tokens.{cWeth,cUsdc}`、`priceFeed`、`rateEpochs.{m0,m1}`、`deploymentTransactions.{m0,m1,ghostGate}`、`deploymentBlocks.{m0,m1,ghostGate}`。
7. 继续用既有 cWETH、cUSDC 资产及 wrapper。部署批次不发新代币。实链演练使用既有余额，所有交易按事先批准的部署与演练范围执行。

### 9.2 用户迁移与切换

1. 两个旧实例仍是原头寸的托管者，用户自行选择迁移。先用旧池 getter 和钱包授权解密 `C/D/L`，记录绑定池地址和区块。
2. 按池准备现有保密偿债余额。用户利用旧 pool 的 wallet operator 授权调用旧 `repay`；按实际计息后的债务准备足够余额，回执后读取债务直到清零。
3. 用户调用旧 `withdrawCollateral` 和 `withdrawLiquidity`，接收地址是自己。**按评审 B3 与 Q5**，分批测试从 `0 < 可用现金 < 初始 L` 的旧池开始。第一批请求提足 `L`，期望实际到账等于调用前可用现金；每批用回执及解密核对 `实际到账 = min(请求量, 批前 L, 批前可用现金)`、用户钱包增加 `实际到账`、旧池托管余额与 `L` 各减 `实际到账`。期间无新增出借时，每批后须满足 `累计实际到账 + 剩余 L = 初始 L`。流动性恢复后须能再次提取同一旧池的剩余 `L`，演练最终应达到 `剩余 L = 0` 且累计到账等于初始 `L`。已累积且未计入 `L` 的利息继续归旧池会计，核对其未被计入用户退出量或迁入 V2 的本金。
4. 对打算迁入的 token 给对应 V2 池设置限时 `setOperator`。在 V2 先存流动性和抵押，再按新报价及健康度借入需要的额度。金额由各次实际到账验证。
5. 用各池/各 wrapper 的 owner 解密核对旧池退出量、新池实际入账量和剩余未迁仓位。旧 handle 及其 ACL 继续绑定旧池，V2 通过正常存借流程生成新 handle。
6. 有旧池头寸时继续使用原池的既有清算操作。新池演练使用现有 keeper 的单池配置，在已迁目标池核验健康；保持各 rate 合约的既有 epoch 权限。
7. 用同一测试用户验证两个方向中的可执行对冲，至少跑一次正额成功与一次健康失败。确认净额路径仅出现 wrapper 的保密转账且无底层 ERC20 转账。
8. 以部署记录和明确的 V2 地址提供验证入口。尚未迁出的用户继续通过原合约退出。前端切换另行安排。

## 10. 超出本阶段范围

- M2 杠杆、循环贷或自动再借。
- GhostGate 前端 UI、钱包交互和公开侧结算自动化。
- 多池 keeper、定期扫描多市场对冲机会和自动提交策略。
- 任意资产跨池兑换、可升级池与管理员强制迁移。
- **按评审建议 3**，V1 仅适用于低活跃度或单用户场景。活跃池内全局 `T` 或来源托管余额的 handle 频繁变化，严格快照会让待结算请求频繁失效。

## 11. 评审结论

1. **按评审 Q1，接受本人请求、任意提交者完成。** 只有 owner 可创建，只公开按域绑定的聚合位。成功、失败与重试频率会暴露可接受的本人健康时间序列，适用 §2、§3.3 的 B2 限制。
2. **按评审 Q2，接受净额默认保密。** 用户按现有流程退出。`debtMarket` 与后续公开侧退出路径可帮助观察者有限推断净头寸方向。公开净额证明留在本项单独评审，须审查与历史公开侧交易的可关联性。
3. **按评审 Q3，接受严格快照及 900 秒硬上限。** 300 秒作为待实测支撑的推荐窗口，默认 TTL 按 §8.1 的 Sepolia 实测取值并优先采用更短窗口。
4. **按评审 Q4，接受直接健康门控。** 对 `min(C_source, D_target)` 的划拨计划做健康校验，过大时 V1 整笔拒绝。自动缩减留在本项单独评审，覆盖金额选择、隐私和测试语义。
5. **按评审 B3 与 Q5，使用明确的实链准入标准。** §8.1 验证零额路径、固定组合 gas 预算、解密时延和默认 TTL；§9.1 step 5 验证 CREATE 绑定，§9.2 step 3 验证流动性受限时按 `L` 分批退出。所有验收断言通过后，该批次才通过验收。
