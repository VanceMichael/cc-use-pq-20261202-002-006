# 委托食品批次台账

品牌方、代工厂和门店可以分别记录办理事实，按产品批次查到当时的委托版本、标签与出货去向。数据保存在本地 SQLite 库。本服务使用约定的办理规则、人工查验资料与合成样本，可用于联调业务流程。

## 启动

使用 Node.js 22.13 或更高版本。首次准备开发环境时按锁文件安装工具依赖。已准备的环境可直接运行：

```sh
npm run build
npm start
```

服务绑定 `127.0.0.1`，端口由 `PORT` 指定，默认 8080。数据库路径由 `COMMISSIONED_DB` 指定，默认 `var/lots.sqlite`。应将数据库及其旁文件放在服务账户私有的目录中。

通过 `COMMISSIONED_STAFF_FILE` 提供本地 JSON 数组，每条记录包含唯一的 `id`、机构编号 `org`、`role` 和至少 24 个字符的随机 `secret`，凭据由部署方生成并保管。岗位有 `registry`（登记台）、`brand`（委托方）、`plant`（生产方）、`lab`（厂内质量组）、`warehouse`（厂内库房或门店）、`regulator`（属地收件台）。属地账号的机构编号是县编号，其他岗位使用其企业或门店编号。未提供人员文件时，只开放健康检查和已有放行批次的公开追溯。

## 办理方式

所有写入走 `POST /commands/<名称>`，正文为 JSON，每条请求须带本岗位生成的 `request` 编号。重发同内容返回原回执。带 `version` 的写入基于读回的当前 `revision`。除工作日日历和报表日期外，时间字段用带毫秒的 UTC ISO 时间。查件接口以 `GET /desk/` 开头。岗位接口都需带 `Authorization: Bearer …`。

| 工作 | 写入命令和关键业务字段 | 回查 |
| --- | --- | --- |
| 登记主体与许可 | `register-party` 用 `party,type,name,address,contact,county`；`grant-permit` 用 `party,permit,categories,validFrom,validUntil`；`revoke-permit` 登记取消生效时间 `effectiveAt`；`update-contact` 变更主体地址与联系方式。 | `party/<编号>`、`compliance` |
| 委托和变更 | `propose-agreement` 指定 `agreement,plant,terms`。条款含 `product,category,brandPermit,plantPermit,validFrom,validUntil,maxUnits,metrics`。每个检验项有 `name,unit,minimum,maximum`。受托方用 `sign-agreement` 签署具体版本及 `fingerprint`。`amend-agreement` 提交新条款，`end-agreement` 终止新批次登记。 | `agreement/<编号>`、`capacity/<签署版本>`、`relationship/<签署版本>` |
| 分别申报 | `file-report` 用 `agreementVersion,sentAt,document`，退回重报加当前 `version`；属地用 `decide-report` 登记受理或退回，`set-calendar` 给 `offsetMinutes,working,holidays`。没有配置时使用北京时间和周一至周五。首次送报后保留当次计算的截止日。 | `filings`、`county-history/<委托编号>` |
| 标签核准 | `create-artwork` 指明 `artwork,agreementVersion,brand,plant,customerContact`，两个主体对象填写 `heading,name,address`。双方用 `approve-artwork` 确认同一个指纹，可用 `retire-artwork` 停用。 | `artwork/<编号>` |
| 生产和查验 | `open-lot` 登记 `lot,agreement,agreementVersion,artwork,produced,producedAt,sources`。每个来源有 `supplier,supplierLot,material,quantityGrams`。检验用 `record-inspection`，包含 `inspection,report,collectedAt,readings`，读数采用委托规定的整数单位。实贴清点用 `check-packaging`，含 `proof,printRun,artworkFingerprint,printed,applied,retained,destroyed,witnessedAt,statement`。 | `lot/<编号>`、`sources/<供方>?lot=<来源批次>`、`work` |
| 偏差整改 | 生产方或质量组用 `report-deviation` 登记 `lot,deviation,category,observedAt,observation`。生产方以 `submit-remedy` 交 `performedAt,document,summary`。品牌方在 `review-remedy` 核对材料编号，选择 `accept` 或 `return`。整改后的放行使用相应的新检验和清点。 | `deviation/<编号>`、`deviations` |
| 放行 | 委托方用 `release-lot` 核对 `lot,inspection,inspectionFingerprint,packagingProof`，也可用 `reject-lot` 记录拒绝理由。 | `lot/<编号>`、`lot-history/<编号>?after=…&limit=…` |
| 分拨与收件 | 委托方维护 `add-receiver` 与 `suspend-receiver`（门店或配送中心）；库房用 `dispatch` 指定 `dispatch,docket,receiver,lines`，每行带 `lot,qty,version`。收货方用 `sign-dispatch` 记录 `code,signedAt` 以及每行的 `lot,received,refused`。未签收且无实物处置的发货单可通过 `cancel-dispatch` 撤销。 | `dispatch/<编号>`、`receivers`、`work` |
| 配送中心转发与拒收改送 | 品牌方用 `authorize-route` 核定某配送中心可送的门店接收方清单，途中可用带 `version` 的 `revise-route` 收窄或恢复；中心用 `forward-stock` 凭 `center,receiver,docket,lines` 转发，只能动用自己确实签收且仍掌握的在库数量，拒收改送可在改行附 `returnRef`。门店用 `sign-forwarding` 按封车快照核对本段，并可在 `site` 据实登记实际收货地点。部分拒收须先由门店或中心用 `confirm-return` 登记实物退回，中心才能重新安排；撤单后旧单才送达时，门店用 `record-late-statement` 只登记拒收/未收到事实，不产生保管转移。短缺段用 `resolve-shortage` 核定 `loss` 或在责任保管人处 `located`，不能用下段到货抵消。 | `forwarding/<编号>`、`routes`、`lot-chain/<批号>`、`work` |
| 隔离与召回 | 用 `hold-stock` 与 `lift-hold` 管理厂内隔离。委托方用 `raise-recall` 指定 `recall,scope,reason`。范围按 `lot`、`artwork` 或 `source`，用 `ref` 指批号或标签号；以来源召回时另填 `supplier`。厂内以 `confirm-containment` 清点未出货实物，配送中心用 `confirm-center-containment` 清点本中心仍在库、未发出的份额；出货件用 `file-recovery` 按首段发货单（`dispatch`）或转发单（`forwarding`）、位置和处置凭据记录实物，处置按保管人责任量只能算一次。核对全部数量后用 `close-recall` 结案。 | `recall/<编号>`、`recalls`、`activity?from=…&until=…` |

消费者可用 `GET /trace/lot/<编号>` 查已放行批次当时的标签信息与召回提示。生产、检验、分拨、申报资料通过各岗位的独立入口办理。分拨活动报表按 UTC 日和传入的左闭右开区间统计，拒收与未收到数量分别计入，转发段（`forwarded`、门店签收/拒收/短缺、退回）单列，不与首段数量相加。召回期间无论新旧放行记录，命中的批次均停止分拨与后续转发。结案保留该批次的召回提示和已确认的处置历史。

### 多段运输的保管口径

实物沿“工厂/品牌 → 配送中心 → 门店”逐段签收办理，每一段的保管事实独立登记、按净流量累计，同一实物在任意时刻只归一个保管人负责：

- 在途段归发货方；签收量转接收方；拒收量在实物退回前仍归发货方，`confirm-return` 后才回到中心在库；短缺量保留为该段的待查责任。
- 中心转发只扣减本中心在库（首段签收入库，减去在途/已签收转发，加回实物退回与核定找回），不新增工厂产量，因此追溯里首段数量不会被算成两份。
- 门店经 `GET /desk/lot-chain/<批号>` 或 `recall` 回查时，只能看到自己作为发货方或接收方的运输段，看不到其他门店的收货记录；品牌方、工厂和各中心可按原厂批次看到各门店实收、待确认（在途/待查）、已退和新去向。
- 途中若授权、地址或实际收货地点变化，旧转发单保留封车快照，门店仍可在实际地点登记真实签收或拒收；被撤回的改送只能补登不转移保管的事实陈述，未经确认的改送不会让两方都认为拿到同一份货。
- 召回在下段已发出、签收未回时到达：从最近可证明的保管人追货，停掉尚未发出的份额；门店处置、中心隔离、工厂清点与短缺核销分别记账，`close-recall` 按保管人责任量核对，处置结案的实物只能算一次。晚到签收、重复回执和被撤回的改送都不会冲掉已经确立的保管事实。

## 验证

`npm test` 使用临时数据库，覆盖双方确认、地方工作日、标签变更、整改后复检、分拨互斥、签收差异、中心转发授权与在库约束、拒收退回改送、短缺待查核定、撤回迟来陈述和召回逐段结案。`npm run accept` 在构建后走独立 HTTP 实例，执行委托、检验放行、门店签收、中心转发与拒收改送、召回和服务重开。测试凭据在进程内临时生成。
