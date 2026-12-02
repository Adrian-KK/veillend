# S12 · M2 加杠杆收益市场与三池 keeper

## 1. 市场边界与记号

M2 使用 ERC-7984 收益凭证 cvcUSDC 作抵押，债务和出借资产都是既有 cUSDC，LLTV 为 90%。
cUSDC 在演示中按 1 cUSDC = $1 计价，凭证价格由金库的 cUSDC 赎回率给出。
ETH/USD 约 $1,658 取自任务基线，用作例子的计价换算。M2 复用同一个 OracleAdapter 地址作为市场元数据，ETH/USD 仅供展示和计价换算。M2 的抵押估值使用 cUSDC 赎回率。

| 市场 | 抵押 / 债务 | 池 | LLTV |
| --- | --- | --- | ---: |
| M0 V2 | cWETH / cUSDC | `0xc07b496f7bF06C0E179cd7bD02163756ac9E2636` | 80% |
| M1 V2 | cUSDC / cWETH | `0xa478641aBb087b0fC46fEA2CaCe19d3Cbe965A3B` | 80% |
| M2 | cvcUSDC / cUSDC | 待部署 `M2LeveragePool` | 90% |

部署基线使用 `scripts/ghostgate-state.json` 的 `newPools`，README 与 tour 的早期池地址只作历史说明。
M0/M1 的 `LendingPool`、`ConfidentialToken`、`GhostGate` 和 `OracleAdapter` 原样沿用。

- 两币均为 6 位小数，下文公式中未加单位的数均为基础单位。
- `C` 是用户抵押凭证，`D` 是用户 cUSDC 债务，`L` 是该用户的出借记录。
- `B` 是池实际 cUSDC 余额，`T` 是池总应收本金与已计利息，出借人记录不随借还而变。
- `I` 是每 100 个凭证基础单位可赎回的 cUSDC 基础单位数，取 100 或 101。
- `V(C) = floor(C × I / 100)`，是用户整笔抵押按当前 index 赎回可得的 cUSDC。
- `G` 是用户选的公开档位。开仓时 `G ≥ 2` 的倍率定义为抵押的凭证数量相对初始抵押数量之比。
- `G = 1` 是普通借贷模式，可直接借入 cUSDC 到钱包。可提款的普通借款会影响经济杠杆，1× 标签只表示没有再投资。
- 档位只存在于本次调用，链上没有给账户打永久倍率标签。利息、收益切换和普通借还都会改变当前经济杠杆。

## 2. 用户故事

三个故事使用独立测试夹具，除 C 接续 B。初始 index 为 100，忽略两次相关调用间的利息。
池子的出借人先注入 5.000000 cUSDC，初始 `B = 5, T = 0, L_LP = 5`。
Alice 起始钱包有 1.000000 cUSDC，用户出借记录 `L = 0`。
她存入金库获 1.000000 cvcUSDC，授权池为凭证 operator，调用 `depositCollateral`。
这两步将 Alice 的池状态从 `(C,D,L) = (0,0,0)` 改为 `(1,0,0)`，金库增加 1 cUSDC 储备，池的 `B/T/L_LP` 原值保留。
以下数值是测试中解密的值。表中每个循环行是同笔交易内的逻辑账，外部只能读最终余额。

### 2.1 A · 1× 普通借贷

Alice 给 `leveragedBorrow(1, …)` 的加密借款输入为 0.500000 cUSDC。
池的可借上限 `floor(1 × 90%) = 0.900000`，流动性 5 足额，执行一次普通借款并付到 Alice 钱包。
调用前 `(C,D,L; B,T,L_LP) = (1,0,0; 5,0,5)`。
调用后为 `(1,0.5,0; 4.5,0.5,5)`，无循环再存，金库的凭证供给与储备原值保留。
在 $1,658/ETH 下，抵押 $1 约为 0.0006031363 ETH，债务 $0.50 约为 0.0003015682 ETH，LTV 是 50%。

### 2.2 B · 4× 完整循环

Alice 调用 `leveragedBorrow(4, …)`，公开指定 4 遍。种子 1.000000 凭证共有 10,000 个 100 基础单位的份额批次。
共需增加 `(4−1) × 10,000 = 30,000` 个批次。四遍累计系数是 `17/20, 33/20, 47/20, 60/20`，累计批次为 8,500、16,500、23,500 和 30,000。
指数 100 时，各遍先借累计批次的差值所对应的 cUSDC，随后以 1:1 兑换并追加凭证。
中间债务在追加凭证前已受旧抵押额度约束，表中“借前限额”按该遍开始时的抵押计算。

| 遍 | 借前限额 | 本遍借出 | 本遍追加 | 遍末 C | 遍末 D | 遍末 B | 遍末 T | Alice / LP 出借记录 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | — | — | — | 1.00 | 0.00 | 5.00 | 0.00 | 0 / 5 |
| 1 | 0.900 | 0.85 | 0.85 | 1.85 | 0.85 | 4.15 | 0.85 | 0 / 5 |
| 2 | 1.665 | 0.80 | 0.80 | 2.65 | 1.65 | 3.35 | 1.65 | 0 / 5 |
| 3 | 2.385 | 0.70 | 0.70 | 3.35 | 2.35 | 2.65 | 2.35 | 0 / 5 |
| 4 | 3.015 | 0.65 | 0.65 | 4.00 | 3.00 | 2.00 | 3.00 | 0 / 5 |

调用前 Alice 为 `(1,0,0)`，调用后为 `(4,3,0)`。金库累计收 3 cUSDC 并给池增发 3 凭证，钱包收到零。
$4 抵押约为 0.0024125452 ETH，$3 债务约为 0.0018094089 ETH，权益仍为 $1，LTV 为 75%，健康上限是 $3.60。

### 2.3 C · 从 4× 降到 2×

Alice 调用 `deleverage(2, …)`。当前权益 `E = $4 − $3 = $1`，目标抵押价值 `2E = $2`。
需赎回 `$4−$2 = $2`，两个逆向步骤各赎回 1 凭证并偿还 1 cUSDC。

| 步 | 本步赎回 | 本步偿债 | 步末 C | 步末 D | 步末 B | 步末 T | Alice / LP 出借记录 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | — | — | 4 | 3 | 2 | 3 | 0 / 5 |
| 1 | 1 | 1 | 3 | 2 | 3 | 2 | 0 / 5 |
| 2 | 1 | 1 | 2 | 1 | 4 | 1 | 0 / 5 |

调用前 Alice 为 `(4,3,0)`，调用后为 `(2,1,0)`。金库烧掉 2 凭证并从储备返回 2 cUSDC 到池。
$2 抵押约为 0.0012062726 ETH，$1 债务约为 0.0006031363 ETH，LTV 为 50%。

## 3. Mock 收益金库

### 3.1 兑付、收益与托管

新增 `MockYieldVault`，既是金库，也是名为 VeilLend Demo Vault Share、符号 cvcUSDC 的 ERC-7984 token。
它直接使用仓库已安装 ERC-7984 基类的保密余额、operator、mint 和 burn。现有 `ConfidentialToken` 继续负责 cUSDC 的 ERC-20 包装。
凭证的 6 位小数及底层资产地址在部署时核对。金库只接收 cUSDC，用 ERC-7984 handle 处理储备。
构造时固定公开的 `activationTime`，到点自动由 `I = 100` 切到 `I = 101`，一次性产生 1% 演示收益。
任何人都没有调整收益和提走储备的权限。激活后指数保持 101，收益由预注资覆盖。
金库限制加密流通量 `S ≤ SHARE_CAP = 10_000_000`，满额未激活时预留最多 0.100000 cUSDC 收益。

- 存入请求 `A` 时，拟 mint `M = floor(100A/I)`。激活前 1:1，激活后向下取整。
- 先把 `A` 夹到 `ASSET_CAP = 10_100_000` 以内作算术输入。超这个上限的原始请求、`M = 0`、`S+M > SHARE_CAP` 或储备不足均以加密零量处理。
- 每次发行前，用当前实际 cUSDC 余额 `R` 验证 `R + A ≥ ceil(101(S+M)/100)`。实现比较 `R ≥ max(ceil(101(S+M)/100) − A, 0)`，避免整个 `R` 乘加溢出。
- 按门控量拉取 cUSDC，依实际到账重新计算 mint 数。既有 cUSDC 对余额不足返回零，不部分划拨。额度内到账时发行足额凭证，失败时发行零。
- 赎回按实际被 burn 的 `Q` 计算 `floor(Q × I/100)`；钱包余额不足时 burn 返回零。burn 输入超过 `SHARE_CAP` 先掩成零以界定算术。
- 单次支付向下取整，储备中的计价余量仍为兑付缓冲。因为 `ceil((S−Q) × 101/100) + floor(Q × I/100) ≤ ceil(S × 101/100)`，赎回维持全局覆盖。
- `fundYield` 由任意地址自愿用自己的 cUSDC 余额注资，无凭证发行。直接转入金库的 cUSDC 也计入储备。
- 开仓再投资和逆向赎回使用整批凭证。每批 100 基础单位，恰好对应 `I` 个 cUSDC 基础单位，无单步取整损失。

### 3.2 状态与 ABI

以下签名定义预期接口。合约使用 FHE 链配置，改变余额的自定义入口加重入保护。

| 状态 / getter | 类型和含义 |
| --- | --- |
| `asset()` | `IERC7984` immutable，已部署 cUSDC |
| `binder()` | `address` immutable，金库部署者，仅负责首次绑定 |
| `activationTime()` | `uint64` immutable，构造时须晚于部署区块时间 |
| `pool()` | `address`，仅可从零绑定一次 |
| `SHARE_CAP()` / `ASSET_CAP()` | `uint64` constants，10,000,000 / 10,100,000 |
| `shareIndex()` | `public view virtual returns (uint64)`，部署版本只随区块时间从 100 升到 101。`virtual` 供测试替身覆盖跌价分支，这项代码路径覆盖仅在本地执行 |
| `confidentialTotalSupply()` / `confidentialBalanceOf(address)` | ERC-7984 基类加密供给和持仓，供给不授予终端用户解密权限 |

| 函数 | 权限和语义 |
| --- | --- |
| `constructor(address asset_, uint64 activationTime_)` | 固定资产、激活时间和部署者 |
| `bindPool(address pool_) external` | 仅 binder 一次。校验池有代码、池的 vault/debtToken 对应当前金库/资产，且 cUSDC 的 pool→vault operator 已就绪 |
| `fundYield(externalEuint64 assets, bytes calldata inputProof) external returns (euint64 credited)` | 本人付资 |
| `deposit(externalEuint64 assets, bytes calldata inputProof) external returns (euint64 credited, euint64 minted)` | 本人付款、本人收凭证 |
| `redeem(externalEuint64 shares, bytes calldata inputProof) external returns (euint64 burned, euint64 paid)` | 本人烧凭证、本人收 cUSDC |
| `canDepositFromPool(euint64 assets, euint64 shares) external returns (ebool allowed)` | 仅绑定池。计算储备与供给门控，并校验 `assets = floor(shares/100)×I` 及 `shares` 为整批。零值是可接受的占位 |
| `depositFromPool(euint64 assets) external returns (euint64 credited, euint64 minted)` | 仅绑定池。以固定池地址为付款人及接收人，按同一索引及发行规则结算 |
| `redeemForPool(euint64 shares) external returns (euint64 burned, euint64 paid)` | 仅绑定池。从池余额 burn，并付 cUSDC 给池 |
| `requestDiscloseEncryptedAmount(euint64 amount) public override` | 禁止金库 token 发起公共金额解密 |
| `discloseEncryptedAmount(euint64 amount, uint64 cleartextAmount, bytes calldata decryptionProof) public override` | 禁止通过金库 token 公布明文金额 |

- `PoolBound(address indexed pool)`。
- `YieldFunded(address indexed payer, bytes32 credited)`。
- `VaultDeposited(address indexed account, bytes32 credited, bytes32 minted)`。
- `VaultRedeemed(address indexed account, bytes32 burned, bytes32 paid)`。
- `InvalidVaultConfig()`、`OnlyBinder(address caller)`、`PoolAlreadyBound(address pool)`、`InvalidPool(address pool)`、`OnlyPool(address caller)`、`AmountDisclosureDisabled()`。
- 用户付资需先把 vault 设为 cUSDC operator。两种池内调用沿用 ERC-7984 的实际返回量。金库发事件时使用返回 handle，零量走同一路径。
- 用户入口附带证明，由金库导入。池入口的 handle 经临时 ACL 交接。金库只给本人解密其自有余额和自有明细返回值。

### 3.3 池与金库的同笔结算约定

池在发起 `canDepositFromPool` 前用临时 ACL 授权两份候选量给金库。金库只读取自己有权限的储备与供给，然后以交易内临时 ACL 返回一位门控结果。
两次金库调用之间，池只进行自身 FHE 运算。锁住池的重入路径，固定 cUSDC 和 vault，使用无接收方回调的转账，并确保两次调用的 index 相同。
`depositFromPool` 复用存款的门控与 mint 路径。正量通过前置检查时，池的付款能力充足，金库重新读取的储备与份额供给保持一致，因此结果只能是预定的精确金额。
对加密零额，金库仍完成相同的 ERC-7984 pull 与 mint 路径。其实际 cUSDC 转账返回值在函数内可用，并在返回池前显式增加临时 ACL。

账务始终满足：

- 池的凭证实际托管至少覆盖所有仓位的 `C`。直接转入凭证提高托管量，原有用户抵押记录保留。
- 因全局份额 cap 远低于 `uint64` 乘法边界，单仓及待增发计算可安全相加，再由发行校验拒绝超 cap。
- 金库赎回根据实际烧毁量计算。池的逆向上限由该仓 `C` 控制，且金库全局储备覆盖待兑凭证。
- 所有 cUSDC 资产流都基于真实 token 返回值。利息增加 `D/T`，只有实际偿还才把利息带进池的 cUSDC 托管。
- 若固定 token 的行为变得与上述精确成交假设不符，停止部署评审。不能用解密余额或照拟定值记账来弥补。

## 4. 开仓和去杠杆

### 4.1 开仓计算

`leveragedBorrow` 始终操作调用者仓位。1× 输入是普通借款的加密请求值，走和 `borrow(msg.sender, …)` 相同的计息、限额、划拨和记账。
2×/3×/4× 的公开 calldata 固定用零 handle 和空 proof，资金来自先已押入池的全部 `C`。
公开档位越界、输入形状错误、nonce 不符或过期直接回滚。1× 必须提交非零输入 handle 和证明，密文可表示零。期限允许 `block.timestamp == deadline`。
加密债务须在计息后为零，且种子须为整批并至少 4 批。4 批是进入检查的下限，逐圈健康仍有独立约束。
普通借贷仍接受任意基础单位。用户可先还清普通债务，再用整批凭证开杠杆。

| 档位 G | 初始本金参与比例 | 最终凭证因子 | 增量凭证因子 | 逻辑循环数 | 累计批次取整 |
| ---: | ---: | ---: | ---: | ---: | --- |
| 1 | 100% | 1 | 0 | 0 | 无 |
| 2 | 100% | 2 | 1 | 2 | `floor(j × 1 × b/2)` |
| 3 | 100% | 3 | 2 | 3 | `floor(j × 2 × b/3)` |
| 4 | 100% | 4 | 3 | 4 | `floor(k_j × b/20)`，`k=[17,33,47,60]` |

`b = floor(C/100)`。用公开档位选择上表的整数乘数、除数及循环次数。各前缀都向下取整，`p_0 = 0`，最后的 `p_G = (G−1)b` 恰为整数。
4× 的借款分配向前移，让第四遍开始时已有足够的抵押。若四遍等分，故事 B 的末遍只能用 3.25 凭证支撑 3 cUSDC 债务，超过 2.925 cUSDC 额度。
每圈先计借款 `a_j = (p_j−p_{j−1})I`，借后账面债务 `p_j I`，再计入 `(p_j−p_{j−1})100` 凭证抵押。
每圈验证借后、加押前健康，直接使用整批等价式 `10p_j ≤ 9(b+p_{j−1})`，并归约所有圈的加密结果。
圈内剩余现金 `B−p_j I`。累计借款单调，因此只须验证最后一圈总资产 `A=p_G I ≤ B`。
累计待 mint `M=p_G × 100`。额外检查 `A ≤ MAX_DEBT`、`A ≤ MAX_TOTAL_DEBT−T` 与金库门控。

按每圈固定顺序做账的等价 FHE 路径：

1. 先从同一 `b` 计算各圈前缀、借后债务与上一圈追加后抵押。各圈健康位独立，避免将上一圈 token 的输出作为下一圈计算输入。
2. 用单个组合位 `go` 对 `A` 做 `FHE.select(go, A, 0)`。各圈金额如用于内部验证，可用同一位选择原值或零；公开事件只发总量。
3. 把掩码后的 `A` 交给金库。金库从池转 cUSDC 一次并给池 mint 一次。每一圈的拟转账及抵押归属都已在加密区内计算，中间托管余额仅为会计值。
4. 使用金库的实际 `credited/minted`，增加 `D/T` 和 `C`。同笔交易内索引、份额供给及资产能力保持一致，预检通过时两腿精确成交。
5. 任何加密条件失败时所有圈归零，杠杆本金、抵押、现金都无增减，计息和 nonce 可更新。任何 EVM 回滚撤销整笔，包括 token 操作和计息。禁止部分建仓或停在任意中间倍率。

演示应把四遍描述为经济等价的聚合结算。各遍的托管余额是会计拟值，链上只有最终的一次划拨和一次 mint。
4× 档须在 S12a 首个里程碑通过 §7.1 的真实 FHEVM 单笔关卡，失败时按该节重新验收原子结算或修订公开档位。

公开的 1–4 档位集合让循环数、明文除数、最大 HCU 路径和逐圈健康条件能编译并穷举验证。
任意倍率会引入可变精度和次数。加密任意倍率还需要秘密除数或秘密执行路径，超出固定电路方案。

### 4.2 去杠杆计算

`deleverage(target, …)` 的目标限定为 1、2 或 3，按当前金额算实际目标，能处理利息、收益激活和普通借还造成的变化。
先预览并计息得到 `D`，读取 `V=V(C)`，以加密截断减法定义权益 `E=max(V−D,0)`。
所需赎回的资产值 `X=max(V−target×E,0)`，赎回批次数 `z=ceil(X/I)`，向上取整令剩余敞口至多为目标。
若 `D ≥ V`、`X = 0` 或 `100z > C`，全程零量；权益不足时可通过普通 repay 先修复。留不出整批的边界用户可直接还款。
`Q=100z`、`R=zI`、`r=min(D,R)`。候选 `C'=C−Q`、`D'=D−r`，须通过健康测试和目标测试。
目标 1 要求 `D'=0`，目标 2/3 要求 `target × D' ≤ (target−1) × V(C')`。
先验证范围，再对可能越界的候选用加密安全减法或掩码，禁止回绕值进入提交。

- 逻辑步数 `n=4−target`，第 j 步累计赎回 `q_j=floor(jz/n)` 批；第 j 步先释放并销毁差量凭证，赎回 `(q_j−q_{j−1})I`，再偿还尚欠债务，差额结算给本人。
- 用 `r_j=min(D,q_j I)` 记累计偿还。第 j 步末逻辑债务为 `D−r_j`、抵押为 `C−100q_j`、池流动性为 `B+r_j`。
- 权益大于零时，在有债的每一步同步减去等值资产和债务，LTV 不升。允许原仓不健康，或步骤间先减抵押时暂时不健康，提交必须健康。没有外部可插入的中间状态。
- 预检后用一个 select 将 `Q` 掩为零或目标量。一次 `redeemForPool`，按实际 `burned/paid` 记账并减少 `T`，把实际 `max(paid−D,0)` 用保密转账付给 owner。
- 逆向步骤也归约为整笔成功或经济零量。重复使用已消费 nonce 回滚。使用新 nonce 重复请求已达目标的仓位，有利息为零时只会得到零。

## 5. 健康、计息与清算

### 5.1 健康规则

统一谓词 `H(C,D,I): 1000D ≤ 9IC`，等号健康。普通可借上限 `floor(9IC/1000)`。
`G` 不参与 LLTV，杠杆通过改变资产/债务进入谓词。在 `I=100` 的整批新仓中，2/3/4× 的 LTV 分别是 50%、66⅔%、75%。
提款最低凭证 `ceil(1000D/(9I))`；健康头寸可提其超额部分，不健康头寸抵押提款量为零。
`I` 只由金库公开 index 决定。ETH 从 $1,658 跌至 $829 或任何其他正价格时，故事 B 的 `C=4/D=3` 仍为 75%；没有 ETH 清算触发价。
仅在本地用金库替身按理论可变赎回价 `p` 覆盖跌价分支，4× 仓的临界价是 `3/(0.90×4) = $0.833333…` 每份凭证；测试 index 83 时额度 $2.988，仓位不健康，84 时额度 $3.024，仍健康。
演示金库的 index 只涨。Sepolia 必须完成一次利息触发的清算（见 §10 第 6 步）。本地验收中，`I=100`、`C=4` 的 `D=3.600000` 仍健康，`D≥3.600001` 即不健康。
在 45 bps/300s、无中间计息的夹具，从 $3 债务出发，13,334 秒时利息为 `3,000,000 × 45 × 13,334 / 3,000,000 = 600,030` 基础单位，超过上限。
M2-07 取 13,350 秒，使债务为 $3.600750。

### 5.2 计息与算术域

- `MAX_DEBT = 1_000_000_000`、`MAX_TOTAL_DEBT = MAX_LIQUIDITY_RECORD = 1_000_000_000_000`。前者为单人债务，后两者分别为池总应收、单人出借记录的演示上限。
- `MAX_RATE_BPS = 100`，M2 使用 `min(rateEpoch.currentRate(),100)`。正常设置 45 bps，计息使用交互时的现行利率覆盖整段时间。M2 下式采用单步取整与加密余数结转。既有 `LendingPool._accrue` 先将 `rate × elapsed / 300` 取整，再将 `debt × growthBps / 10000` 取整，且没有余数结转。M2 禁止复用该两步取整代码（包括 `_growthBps` 与 `_interestIncrease`）。
- `ACCRUAL_PERIOD = 300`、`ACCRUAL_DENOM = 3_000_000`，`MAX_ELAPSED = 365 days`。长期未更新时最多计 365 天后推进时钟，属于演示限额行为。
- 对已初始化债务，`N = D × (rate × min(now−last, MAX_ELAPSED)) + remainder`，`interest = floor(N/ACCRUAL_DENOM)`，`remainder'=N−interest×ACCRUAL_DENOM`。
- 限制实际加息为 `min(interest, MAX_DEBT−D, MAX_TOTAL_DEBT−T)`。触碰债务上限的超额整数利息舍弃。保留余数供下次累计，清偿到零时清空。
- 首次触达以该区块时间初始化，初始余数为加密零。同块的重复计息无整数增长；带余数避免频繁小额交易截掉利息。
- 以 `euint64` 计算已知上限的乘积。最宽的乘积小于 `1e9 × 100 × 31_536_000 + 3e6 < 2^64`，各公开乘数先在 Solidity 中相乘。
- 对输入及不安全的差值先掩码；`1000D`、`9IC`、圈前缀和赎回分子都在 64 位范围。读取无上限的 token 托管 handle 只作比较、min 或实际转账。
- 位置上限通过凭证总供给及真实托管量保证。普通流动性存款用加密剩余记录空间夹取实际存入量，提款与本金利息分别记账。

### 5.3 两阶段清算

- `requestLiquidation` 可由任何人调用。以当前时间预览债务，只发布 `!H`，不写 borrower 仓位或利息时钟。空仓以初始化后的加密零参与计算。
- 请求保存 borrower nonce、`T` handle、有效 rate、`I`、120 秒期限与唯一 proof handle。按池、链和递增请求序号绑定结果，两个 128 位公开散列半段分别与其加密常量比较，平衡归约到同一 `ebool`。
- `finalizeLiquidation` 复核请求存在、borrower、一致的 nonce/`T`/rate/`I`、以及有效期。按请求 handle 调 `FHE.checkSignatures`，证明为 false 则回滚。任何快照改变需新请求。
- 健康谓词接收预览后的 `D`，而 §5.2 将新增利息夹在 `MAX_TOTAL_DEBT−T` 内。其他 borrower 增加 `T` 时，即使目标 borrower 的 nonce、rate 与 `I` 保持一致，也可能压低下一次预览的 `D`，让原先为 true 的不健康证明失效。为保证证明期间可计入的利息仍使用同一池级剩余空间，快照绑定 `T` handle。多借款人池中，其他用户的借款、还款或计息只要更新 `T` handle，就会使 finalize 失配并需重建请求，活跃时可能频繁发生。
- 同一快照边界内，单用户应计利息随时间不降。finalize 先消费请求，再计息到结算区块并拉取实际偿还额。成功交易后推进 borrower nonce，使其余旧请求失效。
- close factor 50%，上限 `floor(D/2)`；bonus 5%。另把偿还上限夹到 `floor(C × I × 20 / 2100)`，确保按含 bonus 的金额可以足额交付凭证。
- `repaid` 是液化者实际转入 cUSDC，`seized=ceil(repaid × 2100/(20I))`。零偿还给零凭证。以实际金额减 `D/T/C`，池 `B` 增 `repaid`。
- 抵押不足以覆盖清算奖励时的残余债务，以及不足一基础单位的 close-factor 尾数保留待还。S12 未引入坏账注销。
- 任意人可在过期后通过 `pruneLiquidation` 清除请求明细。重复 finalize、跨请求 proof 和过期 proof 都必须失败。

请求明细以 borrower 非零作为存在标记。proof handle 与已存在请求碰撞时抛 `InvalidLiquidationRequest`，不覆盖旧请求。
期限允许 `block.timestamp == expiresAt`。超过期限的 finalize 抛 `StaleLiquidation`，提前清理抛 `LiquidationNotExpired`。
销毁请求与经济结算同属一个事务。底层回滚后原请求恢复，可在期限内重新提交。
两份并发请求可引用同一仓位，首次 finalize 更改 nonce 后，其余请求须重建。修改别人的仓位需要满足清算的证明及 cUSDC 付款条件。

## 6. 池接口与权限

新增 `M2LeveragePool`，沿用 `LendingPool` 现有普通借贷 ABI 和 keeper 需要的清算 ABI。
独立池让双 cUSDC 资产、90% LLTV、金库 index 和净托管路径集中审计。M0/M1 无需重部署；M2 没有 `ghostGate()` 和净额入口。

| 状态 | 类型 |
| --- | --- |
| `vault`、`collateralToken`、`debtToken` | immutable `MockYieldVault`、`IERC7984`、`IERC7984`，collateralToken 与 vault 同地址 |
| `priceFeed` | immutable `IPriceFeed`，仅用于展示和元数据。M2 的健康、计息、借款限额、提款、去杠杆及清算计算均禁止读取或使用 ETH 报价 |
| `rateEpoch` | immutable `IRateEpoch`，提供当前计息利率 |
| `lltv`、`CLOSE_FACTOR`、`LIQUIDATION_BONUS` | public constant `uint64`，90/50/5，百分数 |
| `MAX_DEBT`、`MAX_TOTAL_DEBT`、`MAX_LIQUIDITY_RECORD`、`MAX_RATE_BPS` | public constant `uint64`，见 §5.2 |
| `ACCRUAL_PERIOD`、`ACCRUAL_DENOM`、`MAX_ELAPSED`、`LIQUIDATION_TTL` | public constant `uint64`，300 / 3,000,000 / 365 days / 120 |
| `_collateral`、`_debt`、`_liquidity`、`_interestRemainder` | private `mapping(address => euint64)` |
| `_lastAccrual`、`positionNonce` | private `mapping(address => uint64)`、public `mapping(address => uint256)` |
| `_totalLent` | private `euint64`，构造时初始化 |
| `_liquidationSequence` | private `uint256`，每次有效请求加一 |
| `_liquidationRequests` | private `mapping(bytes32 => LiquidationRequest)`，键为 proof handle |
| `LiquidationRequest` | `address borrower; uint256 nonce; bytes32 totalLentHandle; uint64 rateBps; uint64 shareIndex; uint64 expiresAt` |

- `constructor(address vault_, address priceFeed_, address rateEpoch_)`。从金库读取 debtToken；检验依赖代码、token 的 6 位小数、报价元数据的 8 位小数，以及 300 秒的 epoch 周期。用池本身给 vault 设置 cUSDC operator，有效期 `type(uint48).max`。
- `collateralOf(address account) external view returns (euint64)`、`debtOf(address account) external view returns (euint64)`。
- `liquidityOf(address account) external view returns (euint64)`、`totalLent() external view returns (euint64)`。
- `depositCollateral(address to, externalEuint64 encryptedAmount, bytes calldata inputProof) external returns (euint64 credited)`。M2 要求 `to == msg.sender`，避免第三方改变全仓杠杆的种子和 nonce。
- `withdrawCollateral(address to, externalEuint64 encryptedAmount, bytes calldata inputProof) external returns (euint64 actual)`。仅提 caller 自有抵押，取请求、健康超额与实际托管的最小值。
- `borrow(address to, externalEuint64 encryptedAmount, bytes calldata inputProof) external returns (euint64 actual)`。caller 负债，取请求、健康余量、债务上限剩余及 `B` 的最小值。
- `repay(address from, externalEuint64 encryptedAmount, bytes calldata inputProof) external returns (euint64 actual)`。要求 `from==msg.sender`，最多还当前债务。
- `depositLiquidity(address to, externalEuint64 encryptedAmount, bytes calldata inputProof) external`。付款人为 caller，按收款人出借记录上限夹取。
- `withdrawLiquidity(address to, externalEuint64 encryptedAmount, bytes calldata inputProof) external returns (euint64 actual)`。取请求、caller 的 `L` 和 `B` 最小值。
- `leveragedBorrow(uint8 leverage, externalEuint64 encryptedAmount, bytes calldata inputProof, uint256 expectedNonce, uint64 deadline) external returns (euint64 borrowed, euint64 addedCollateral)`。
- `deleverage(uint8 target, uint256 expectedNonce, uint64 deadline) external returns (euint64 burned, euint64 repaid, euint64 surplus)`。
- `requestLiquidation(address borrower) external returns (bytes32 requestId)`。
- `finalizeLiquidation(address borrower, bytes32 requestId, bool unhealthy, bytes calldata decryptionProof, externalEuint64 repayAmount, bytes calldata repayProof) external returns (euint64 repaid, euint64 seized)`。
- `pruneLiquidation(bytes32 requestId) external`。

`depositCollateral` 推进受益人 positionNonce，其余普通仓位变更推进 caller 的 nonce，清算推进 borrower 的 nonce。
出借操作、健康预览和清理不推进仓位 nonce。每次成功完成杠杆/去杠杆交易消费 nonce，包括加密零量结果。
用户必须事先授权实际 pull 的合约为 ERC-7984 operator。所有收款地址和 borrower 非零。
抵押和提款入口对持仓人开放，keeper 只能以本人身份执行用户动作，不能指定别人的杠杆仓位。keeper 可以按普通权限检查和清算任何 borrower。
所有自定义写入口防重入；实际 pull/send 量用于余额和仓位入账。承接人给出的公开 token 授权仍按 ERC-7984 规则约束。
对尚未初始化的零输入来源，执行 token 的正常零额路径；账户无余额或额度不足时不得产生非零货币变化。
存押/提款/借款/自还/杠杆/去杠杆在同一个区块时间先计息后记账。自还、逆向及清算后若债务归零，选择加密零作为新余数。
首次交互无债时初始化仓位和时钟。外部读取空仓允许得零 handle，健康预览使用临时加密零。出借操作独立于仓位及 accrual。
池的杠杆、去杠杆结果在生成时授 owner 持久 ACL，便于用户凭聚合事件解密自己成功执行或零量的结果。
写入仓位的 handle 与内部 aggregate 分开授权。清算事件的偿还和没收 handle 只给直接划拨方使用，不能继承 borrower 仓位 ACL。

### 6.1 事件和错误

| 事件 | 字段 |
| --- | --- |
| `CollateralDeposited` | `address indexed to, bytes32 amount` |
| `CollateralWithdrawn` | `address indexed from, address indexed to, bytes32 amount` |
| `Borrowed` | `address indexed borrower, address indexed to, bytes32 amount` |
| `Repaid` | `address indexed from, bytes32 amount` |
| `LiquidityDeposited` | `address indexed to, bytes32 amount` |
| `LiquidityWithdrawn` | `address indexed from, address indexed to, bytes32 amount` |
| `LeverageBorrowed` | `address indexed owner, uint8 leverage, uint256 nonce, bytes32 borrowed, bytes32 addedCollateral` |
| `Deleveraged` | `address indexed owner, uint8 target, uint256 nonce, bytes32 burned, bytes32 repaid, bytes32 surplus` |
| `LiquidationRequested` | `address indexed borrower, bytes32 requestId` |
| `LiquidationFinalized` | `address indexed borrower, address indexed liquidator, bytes32 requestId, bytes32 repaid, bytes32 seized` |
| `LiquidationPruned` | `bytes32 indexed requestId` |

1× 路径同时发 `Borrowed` 和 `LeverageBorrowed`，`addedCollateral` 为加密零。2–4× 只发池的聚合杠杆事件；底层 token 仍会发划拨事件。
`InvalidPoolConfig()`、`ZeroAddress()`、`InvalidLeverage(uint8 leverage)`、`InvalidDeleverageTarget(uint8 target)`、`InvalidLeverageInput()`、`StalePositionNonce(uint256 expected, uint256 actual)`、`DeadlineExpired(uint64 deadline)` 分别拒绝公开配置、参数和过期调用。
`UnauthorizedCollateralDeposit(address payer,address owner)`、`UnauthorizedRepayment(address payer,address borrower)` 处理非本人存押及还款。
`InvalidLiquidationRequest(bytes32 requestId)`、`StaleLiquidation(bytes32 requestId)`、`LiquidationNotExpired(bytes32 requestId)`、`NotLiquidatable(address borrower)` 处理请求不存在或不匹配、快照、过期与签名后的公开健康判定。
底层证明、ACL、operator 和重入检查沿用各依赖的原始错误。

## 7. 隐私与 FHE 验收

- 公开项包括地址、池、调用类型、倍率、逻辑步数、nonce、时间、公开利率/index/上限、交易成败和 gas，以及可关联的加密 handle、ACL 元数据和事件。
- 只有提交清算请求后的单一不健康位开放公共解密。公共健康结果及用户自行公开的 wrap/unwrap 可供观察者推断信息。
- 各圈金额、池余额、仓位、供给、金库划拨量和是否落入经济零量都保持加密。成功或零量的同档调用使用相同类型的 token 操作与事件。
- 其他用户抢先执行自己的 4× 开仓并耗尽池流动性 `B` 或金库 `SHARE_CAP` 时，后续 4× 可因 `A ≤ B` 或 `S+M ≤ SHARE_CAP` 未通过而按 §4.1 第 5 步静默归零。用户仍支付 gas 并消费 nonce，零量路径净转出 cUSDC 为零，资金不会被夺走。用户可解密 `LeverageBorrowed.borrowed` 与 `addedCollateral`，两者为零即可确认本次未开仓，具体失败条件保持加密。
- 仓位明细仅给 owner 用户解密权限，合同保留执行所需 ACL；ERC-7984 交易双方可解密自己参与的 token 划拨，出借人可解密自己的 `L`，清算人可解密自己付出/收到的金额，不授出借款人仓位。
- 总资产、总应收和内部门控不给管理员、keeper 或第三方持久用户 ACL。已有 cUSDC 的钱包持有人仍可按原接口主动公开其有权访问的金额。

| 已知约束 | 实现规则 |
| --- | --- |
| 无 ct÷ct | 所有分母都是明文常数，或由公开档位/index 固定。如健康可直接乘法比较。 |
| 空 handle 初始化 | 对每个 mapping、金库供给、token custody 读值检查 `FHE.isInitialized`；读到空时先建加密零。Getter 可原样返回零 handle，客户端显示未初始化。 |
| 密文分支用 select | 借款头寸、范围、舍入与权限内余额都使用加密比较、min 或 select；公开档位/期限/operator 才走 Solidity 分支。 |
| 异步解密分两阶段 | 仅清算发布 health handle，随后验证与请求及快照绑定的证明。本人读数用 user-decrypt。 |
| ACL 管理 | 保存的 handle 调 `allowThis`，用户位置调 `allow(handle,owner)`；授权后 token 返回值按实际量结算；跨合约输入及中间返回只用 `allowTransient`。 |

倍率作为明文直接选公式，select 链负责密文条件和零量门控。需要多个夹取时以并行 min 的平衡树组合。
每圈使用同一 seed 的独立前缀，逐圈谓词并行计算，健康位在最多两层 AND 内归约，避免把 select 后的 token 输出串联四次。
逆向按同一 `z` 并行求前缀，只对终态做健康门控。将 `I`、档位、索引等固定乘数在明文域合并。
禁止为 M2 健康式照搬 ETH/USD 的宽位链。这里除 proof 域标记外，金额运算使用有上界的 64 位值。
### 7.1 S12a 首个里程碑：真实 FHEVM 单笔关卡

在编写完整测试套件与部署脚本前，先用最小实现和夹具在真实 FHEVM devnet 或 Sepolia 测三类路径：4× 开仓、去杠杆（分别测 4→2 与 4→1）、`finalizeLiquidation`。每次测量覆盖从计息、预检、ACL 交接到 ERC-7984 内部算子和实际回执记账的完整调用。finalize 使用真实公共解密证明，分别记录 finalize 单笔与前置健康请求。
逐笔记录网络、区块、代码版本、交易回执、最长依赖链的深度 HCU、交易总 HCU 和 `gasUsed`，并记录测量网络执行的深度、总 HCU 及该区块 gas 上限。正量、零量和启用计息的关键分支都须覆盖。每个最深变体必须成功结算，并以实测数据证明低于各项上限且具备明确余量，才能进入完整测试及部署脚本阶段。devnet 过关后，Sepolia 仍须按 §9 复测并据其实际区块上限定预算。

预警量级来自 S11b：Sepolia 的 `finalizeNetting` 实测约 3.15M gas，约为 mock 的 4.8 倍。M2 的 4× 开仓叠加逐圈谓词、金库门控、pull、mint 和记账，预期远高于 3.15M gas，存在逼近 Sepolia 的 30M 区块 gas 规划基线的可能。4.8 倍仅描述 S11b 的偏差。关卡以实际区块上限和 M2 收据定量。

任何变体触及深度、总 HCU 或 gas 限制（包括 `HCUTransactionDepthLimitExceeded`）即暂停过关。先等价重排依赖、平衡归约、合并公开标量并去掉已证明冗余的验证。可在同一 EVM 交易内分两阶段执行金库结算及池记账，两阶段共享同一 index 与锁，按实际返回量提交，任何阶段失败均整笔回滚。该拆分本身不重置交易预算，须用同一关卡重测。
若保留原子性的重排仍无法让 4× 路径过关，提交明确的 3× 上限降级供评审。批准后才同步修订公开档位、去杠杆演示、测试及文档，改测该版本的最高档开仓、到目标 2/1 的去杠杆和 finalize。拒绝 4× 请求须明确回滚，禁止调用时静默降档。若降级未获批准或重测仍超限，停止进入下一里程碑。禁止把同一次开仓、去杠杆或 finalize 的结算拆到多笔交易。当次结算须保留逐圈健康要求、真实金额记账和资产守恒。

## 8. Keeper 三池

`keeper/keeper.ts` 当前一次绑定一个 pool 和 RateEpoch；`keeper/index.ts` 读取单组环境变量。
保留单池 `createKeeper`，将 pool 类型收窄为结构化清算 ABI（`getAddress`、runner、interface、request/finalize）。
入口构造多个市场实例，新增公开市场 ID `m0|m1|m2`。多池配置按以下命名读取：

| 配置 | 含义 |
| --- | --- |
| `M{0,1,2}_POOL_ADDRESS` / `M{0,1,2}_RATE_EPOCH_ADDRESS` | 三池各自的合约地址 |
| `M{0,1,2}_BORROWERS` | 每池独立逗号分隔名单，校验及按 checksum 地址去重。空名单不发健康请求 |
| `M{0,1,2}_REPAY_AMOUNT` / `M{0,1,2}_NEXT_RATE_BPS` | 每池独立整数配置，默认 1,000,000,000 基础单位、45 bps |
| `RPC_URL` / `PRIVATE_KEY` / `POLL_INTERVAL_MS` | 共用 provider、签名人与周期。周期默认 60,000 ms |

- 有任何多池变量时需完整三组 pool/epoch。单池旧变量模式继续支持；两类配置同时出现时报配置冲突。
- 启动校验地址有代码，三池池地址与 RateEpoch 地址各自唯一，pool 的 rateEpoch 与配置匹配，M2 next rate 不超过 100 bps。
- 多池模式逐个执行 M0→M1→M2，避免共享签名人 nonce 冲突。一个池/owner 的错误入汇总，不阻断其它池。
- 多池入口按 market ID 选择 GhostGate 探测：`m0`、`m1` 调用各池的 `ghostGate()`，`m2` 在调用前显式跳过探测。M2 的分流禁止依赖 `getGhostGate` 的 `CALL_EXCEPTION` / `0x` 兜底。固定同一区块读取 `activeRequestOf(owner)`、`getRequest(id)` 和区块时间。
- ID 非零且 deadline ≥ 区块时间时，跳过该 owner 在 M0 和 M1 的健康及清算；过期即恢复。启用 finalize 时在提交前再检查一次。读取失败时本轮跳过该 owner 并报告失败。
- M2 无净额作用域。无论同 owner 在 M0/M1 是否有活动请求，M2 都照常扫描；不调用 M2 的 GhostGate getter。
- 每轮每池读取 `epochOf(chainTime)` 和 `currentEpoch()`，有落后则最多关一 epoch。普通模式要求共享签名人同时是三个 RateEpoch 的 `keeper()`，因为 `closeEpoch` 要求 `msg.sender == keeper`。失败保留该池错误，下轮重试。
- `--check-only` 保留广播健康请求、等待确认、公解健康位的语义，跳过 finalize 与 epoch close。实际 FHE 健康位需要上链生成并授权，不能靠 getter 得到。空名单是无广播的连通性检查。
- 每池输出 `market, pool, rateEpoch, liquidations, epoch`，健康记录区分 active-netting、healthy、unhealthy、error。仅输出确认的 M2 结算和密文回执标识，从不把配置的请求量打印成实际还款额。
- `--once` 完成三池后聚合退出码。check-only 任一非跳过的 borrower 不是 healthy 或出现池级错误，退出非零。持续模式打印错误后继续。凭据和 RPC 保持脱敏。

### 8.1 回执与运行状态

- 以本市场池地址筛选回执日志，再以本市场 ABI 解析 `LiquidationRequested`。把 proof 使用的 input scope 设置为本池地址和 keeper 地址。
- 借款人状态记录定义为 `borrower, unhealthy, skipped?, requestId?, requestTx?, finalizeTx?, repaidHandle?, seizedHandle?, error?`。
- `unhealthy` 未知时为 null。跳过和失败分开记录。成功的 M2 finalize 从事件取 handle；对 M0/M1 同样读取实际事件字段。
- 普通模式下，健康正常或因活动净额跳过属于正常结果。启用了执行时若有池级或 borrower 错误，单轮整体退出非零。
- 三池普通模式启动时校验三个 RateEpoch 的 `keeper()` 均等于配置签名人。任一不符时拒绝启动普通模式，三池共享签名人配置只能运行 `--check-only`。
- M0/M1 偿还分别以 cUSDC/cWETH 基础单位配置。执行前需准备各自的真实演示余额和各池 operator 授权。

## 9. 编号测试计划

每个 case 使用独立夹具，除特别标明外使用 index 100、零新增利息、初始 `C=1,D=0,L=0,B=5,T=0,L_LP=5`。
完整测试在 §7.1 的真实 FHEVM 关卡通过后开始。先通过真实 ERC-7984 operator 与 input proof 路径构造仓位，读取事件中的 handles，用相应 owner 签名解密。
池总应收、内部托管与余数仅用本地测试夹具读取明文，Sepolia 不为验收扩充 ACL。下表金额单位是整 token，尾数用基础单位标明。

| ID | 初态与调用 | 断言 |
| --- | --- | --- |
| M2-01 | 同初态两个夹具，分别普通 borrow 0.5 与 1× 入口借 0.5 | 都得 `C/D/L=1/0.5/0, B/T=4.5/0.5`，钱包加 0.5，凭证供给不变。 |
| M2-02 | 分别以 2、3、4 开仓 | 解密 `C/D=2/1,3/2,4/3`，`B=4,3,2`，`T=1,2,3`，LP 记录保持 5，钱包余额不增。4× 对照 §2 四个前缀。 |
| M2-03 | 初始 C=1.000100，3×；另测 I=101 时 C=1 的 4× | 第一组批次前缀 6667、13334、20002，终态 `C/D=3.000300/2.000200`；第二组 `4/3.03`，池 B=1.97。 |
| M2-04 | 公开档位 0、5、255；另以 B=2 运行 4× | 越界回滚 `InvalidLeverage`，nonce 不动；4× 资金不足时全部零量，`C/D/B=1/0/2`，禁止静默降档。 |
| M2-05 | C=0.000400，尝试 3×；另用 C=0.000399 尝试 4× | 3× 第三圈借后可能到 8 批而借前抵押 9 批，逐圈均通过，得 `0.001200/0.000800`；非整批种子动作归零，C/D 原值保留。 |
| M2-06 | `C/D=4/3,B=2`，ETH 从 1658 跌到 829，再用测试金库替身令 index 84→83，证明后偿还 1 | ETH 下跌后不健康位 false；index 84 时 false、83 时 true。结算前 C/D 为 4/3，结算后 `C/D/B=2.734939/2/3`，没收 1.265061。替身的下跌接口仅存在于本地测试。 |
| M2-07 | index 100，初态 `4/3`、45 bps，时间推进 13,350 秒并请求；同时间 finalize 请求还 1 | 请求位 true，偿还 1，没收 1.05，`C/D=2.95/2.600750`，`B=3`；仓位、总应收与 token 实际迁移量一致。 |
| M2-08 | 初态 `C=4,D=3.600000`、零新增息。再从 fixture 调到 `D=3.600001` | 第一笔健康位 false，第二笔 true；对第一笔 finalize 回滚。 |
| M2-09 | 初态 `4/3,B=2`，去杠杆到 2；夹具再测试不健康的 `4/3.7` 到 2 | 前者 `C/D/B/T=2/1/4/1`；后者赎回 3.4，`C/D=0.6/0.3`，允许从不健康开始，提交健康。 |
| M2-10 | 初态 `C=4,D=3.000001`，去杠杆到 1；另测 `C=4,D=4` | 前者 burn 3.000100，D=0，C=0.999900，钱包收 99 基础单位；后者经济零量，C/D 仍为 4/4。 |
| M2-11 | 同一 nonce 重送 4×；另对已达 2× 的 `2/1` 用新 nonce 再降到 2 | 旧 nonce 回滚，保持 `4/3`；新 nonce 的去杠杆返回全零，保持 `2/1`。两个并发同 nonce 仅一笔通过。 |
| M2-12 | 陌生人调用 pool-only 金库入口、替别人存押或 repay、无 operator pull、尝试导入其他 owner 的证明 | 各交易回滚；原 owner `C/D=1/0`，金库供给与资产相等于调用前。无关地址不能解密 C/D 或金库各腿。 |
| M2-13 | 从 `C/D=4/3.7` 发两个清算请求 A/B 后重放 proof、改 nonce/利率快照、由另一 borrower 更新 `T`、跨激活时刻、等过期；正常夹具先 finalize 还 1.85 再重放 | 跨 proof 及失效请求均回滚；正常清算后 `C/D=2.057500/1.850000`，重放无二次清算，过期可清理。 |
| M2-14 | 金库先资助 0.1，Alice 存 1，时间跨 activation 后 redeem 1；再测 seed 资金不足和供应量达上限 | 第一组 mint 1、到期付 1.01；第二组本金余额不足、收益储备覆盖不足及超 cap 的存入请求均返回零，原储备及份额保持。 |
| M2-15 | 同 owner 在 M0/M1 有活动净额请求，M2 另有该 owner 的 `4/3` 及一个健康 borrower | 两旧池跳过 owner，M2 发健康请求且解密健康 false；三池 RateEpoch 分开读取。到 deadline 下一秒恢复旧池扫描。 |
| M2-16 | 三池配置，每池含一个独立 borrower，故意使其中一池失败；分别普通和 check-only 运行 | 其余两池继续，健康位与各仓解密值一致；check-only 只有健康请求交易，没有 finalize 或 epoch close；普通模式只关闭落后的 epoch。 |
| M2-17 | 组合最大合法参数、空 handle、未注资、余额不足和激活后 4×/逆向，再给 finalize 分别尝试余额不足及达 close factor | 空仓逻辑为零且不会创建债务，边界值无回绕，余额不足清算 `repaid/seized=0/0`；用例的批准全额债务减量≤50%，核对 5% bonus。验证交易深度、总 HCU。 |
| M2-18 | 对借款欠款 3 cUSDC 分别进行单次计息和在同一恒定利率区间内多次短间隔预览；另以 1 单位债务连续 accrual 形成余数 | 健康请求不重置 accrual 时钟；相同最终时间的预览一致，普通交互保留分数余数；还清后余数清零。 |
| M2-19 | 整批种子 C=0.000400、4×，资金和金库储备都充分 | 批次前缀为 3、6、9、12，末圈借后债务 12 批高于借前抵押 13 批的 90%。四圈都归零，终态 C/D/T/B 不变。 |
| M2-20 | C=1、D=0、B=5，金库总供给 8、储备 8.1，尝试 4× | 拟增发 3 会超过总 cap。pool→vault 转账与 mint 均为加密零，终态 `C/D/B/T=1/0/5/0`，金库维持 `S=8,R=8.1`。 |

M2-05 的数值逐圈为累计 2、5、8 批，对应借前抵押 4、6、9 批。检查等价式的三组左右值 20≤36、50≤54、80≤81。
清算的签名走当前 mock 的公共解密证明流程；成功路径核对事件所有地址、requestId 和用户解密结果。
分别在 mock 做 index 切换、金额为零与为正的多组 gas/HCU 比较。测试通过后仍须独立在 Sepolia 验收。
Sepolia 在同档位中测至少三组零量和正量，记录收据、区块、合约代码版本以及 min/max gas。查验同档位是否存在可重复的金额相关 gas 或日志差异。
Sepolia 必须独立验收金库 ERC-7984 `_mint` / `_burn` 的实际量与 ACL，包括 `depositFromPool` / `redeemForPool` 的跨合约授权。S11b 在 Sepolia 验证的是 `confidentialTransfer`，金库验收须单独保留回执与授权检查结果。
以真实 Sepolia 数据设置交易预算，包含 4×、去杠杆、健康与 finalize 的独立上限和缓冲。复核 §7.1 规定的两条去杠杆变体和单笔限额。Mock gas 仅用于本地诊断。

### 9.1 ACL 与回执核对

用 `fhevm.userDecryptEuint` 对本人钱包、出借记录、抵押和债务做交叉核对。以另一个 signer 重复同一读取，必须拒绝。
用 `fhevm.publicDecrypt` 读取单一健康位，返回的 proof 必须只能用于对应请求。对杠杆和 vault 的金额 handle 尝试公共解密应失败。
最终抵押的可解密主体是 borrower。底层 mint 的转账主体是 pool；其返回数据须满足本次调用的 owner ACL 约定，同时池 aggregate 继续只授合同权限。
金库独立验收须用 Sepolia 回执及获授权主体的解密结果核对正量和零量的 `credited/minted`、`burned/paid`。检查池和金库在同笔交易内可使用相应临时授权 handle，借款人可解密自身结果，非参与地址无权解密。总供给、储备和池总应收沿用内部 ACL。
通过事件、余额变化和 `T` 方程验证每个结算。一次 4× 开仓只产生一次 pool→vault cUSDC 转账和一次凭证 mint；逆向只 burn 一次并产生一次 vault→pool 转账。

## 10. 未来 Sepolia 部署顺序

1. 等规格批准、§7.1 关卡及完整测试通过，核对 chainId 11155111、已部署 cUSDC 和共享 oracle `0x50344D5f5530E38403858f71E33dd64C7356a629`。部署前读取现网 M0/M1 RateEpoch 的 `keeper()`，确认两者等于计划作为 M2 RateEpoch keeper 的部署账户和三池签名人。任一不一致时，三池共用单签名人的配置只允许 `--check-only`。
2. 用将运行 M2 keeper 的部署账户新建 M2 专用 `RateEpoch(45)`，因为当前构造函数将部署者绑定为 keeper。周期 300 秒。
3. 部署 `MockYieldVault(cUSDC, activationTime)`，默认激活时间选部署窗口后至少 24 小时。用现有 deployer cUSDC 余额注资 0.100000。
4. 部署 `M2LeveragePool(vault, sharedOracle, m2RateEpoch)`，验证 cUSDC operator 后由 vault binder 调用一次 `bindPool`。
5. 从现有 deployer 余额注入 0.250000 cUSDC 池流动性，另存入 0.050000 cUSDC 铸凭证作为其演示仓种子；先检查余额能覆盖总额及 Sepolia ETH gas。
6. 仅对自有演示账户执行部署后 smoke，按实际预算验证 4×、4→2 与 4→1，执行 §9 金库 mint/burn 的独立验收，并按已核对的权限运行 keeper。必须在 Sepolia 完成至少一次利息触发的清算（参照 M2-07）：用同一金库 index 证明仓位起初健康，累息后请求并验证不健康位，再实际 finalize，核对 `repaid/seized` 和仓位变更。按链上 rate、index 和区块时间计算这次实测的预期金额。凭证跌价仅作本地代码路径覆盖。已有余额不足则暂停部署验收，由评审确定缩小夹具规模或安排测试资金。
7. 成功后写 `scripts/m2-state.json`，字段为 `chainId,vault,shareToken,debtToken,pool,rateEpoch,priceFeed,activationTime,keeper,deployer,deploymentBlock,transactions,gasSamples`。
8. `transactions` 按 `deployRateEpoch, deployVault, deployPool, bindPool, fundYield, seedLiquidity, smoke` 保存 status、txHash、blockNumber、gasUsed。记录公开部署元数据；用户仓位明文和凭据不写入。
9. 将三池 keeper 配置指向 V2 M0、V2 M1 及新 M2，按第 1 步的 keeper 核对结果选择普通模式或 `--check-only`。保留 M0/M1/GhostGate 的地址、状态和注资。演示经费与凭证只来自已授权 deployer，部署流程不向真实用户发币。

部署链限说明（2026-12-03 实测）：M2 池部署实测 gas 28,023,667，金库部署 21,788,033。Sepolia 区块 gas 上限约 200M，因此部署成功；区块上限约 30M 的网络无法按原样部署这两个合约，须先拆分或瘦身合约再部署。

本规格交付仅包含文档。部署与链上验收是实现完成后的独立阶段。

## 11. 排除范围与评审决策

- GhostGate 接入 M2 留待后续规格。M2 前端由 Claude 在独立步骤实现。
- 真正收益来源永远排除。演示沿用预注资的一次性收益。
- 任意倍数、动态杠杆路由、生产级坏账处理及 LP 收益分配均排除。
- 评审接受四遍加密逻辑账与一次聚合 token 结算。演示按 §4.1 说明每遍的会计拟值与实际链上划拨。
- 评审接受本地跌价覆盖、Sepolia 利息触发清算及 ETH 展示报价，按 §5.1、§6 与 §10 验收。
- 保留 1% 一次性收益、10 cvcUSDC 份额供给上限和演示注资。按 §5.3 保留 `T` 快照，因为总应收硬上限约束预览债务。多借款人频繁重试是本规格接受的取舍。若后续要移除 `T`，须先证明总应收变化时健康证明仍适用于结算，或重新设计当场健康门控。
- S12a 待测真实 FHEVM 的深度、总 HCU、gas 余量，必要时提交 3× 降级评审。Sepolia 验收还须确认金库实际量与 ACL、利息触发清算和三池 keeper 身份。
