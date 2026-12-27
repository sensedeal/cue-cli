# Cue CLI

**[English](README.md) · [中文](README.zh-CN.md)**

在终端使用 [Cue](https://cuecue.cn) 进行数据快查、深度调研和内容解析。

## 安装与升级

需要 Node.js 20.12 或更高版本。安装和升级使用同一条命令。

```sh
npm install --global @cueai/cue-cli@latest
cue --version
```

Cue CLI 随包安装 Reader Bridge，无需单独安装。

本地文件解析完成后，若 `cue reader --task <ID> --no-wait --json` 返回 `result.availability: "local"`，请在原设备上用同一账号运行 `cue reader --task <ID>` 取回正文。无需再次上传文件。

拿到解析结果后，请及时保存正文或下载文件。若 `result.availability` 为 `expired`，续查原任务无法恢复正文。请先查看已保存的副本，重新提交原网址或文件可能再次消耗积分。

通过统一 MCP 使用 Reader 时，先用 `cue_task` 续查原任务。网址和解析格式都参与重放匹配。`replayed: true` 表示返回已有任务，其中的结算金额属于原任务。结果过期或返回 `reader_result_unavailable` 时，先检查已保存的副本。只有确实需要重新解析时，才把同一输入上一次 MCP 终态结果的 `after_task_id` 传给 `cue_reader`。这会新建任务，可能再次扣费。

如果 `cue --help` 列出了 `update`，交互式命令每天检查一次稳定版。发现新版时，会在返回结果后询问是否更新全局 npm 安装，直接回车即可跳过。用 `cue update` 立即检查，`cue update --json` 只查询每日检查结果，不安装。仅在 `check_status=ok` 时判断是否有更新。`failed` 表示未取得有效版本，`checked=false` 表示复用了缓存。普通 JSON 命令不会弹出更新提示。

## 登录

运行 `cue login`，按终端提示扫描二维码或打开链接，完成设备授权。发起新的数据快查、深度调研或内容解析任务时，如果需要设备授权，CLI 也会自动发起登录。

桌面连接器可用 `cue login --wait` 输出设备授权链接，并在同一进程等待用户确认。`cue login status --json` 仅读取本地凭据状态，不打开浏览器或访问网络。已配置不代表服务端验证通过。`cue login logout` 撤销当前配置的设备凭据并清除待完成的登录，保留独立 API Key。

连接器可以使用单独的 `CUE_HOME`，避免解绑时影响终端登录。登录、查状态、执行任务和解绑必须使用同一配置目录。设备凭据保存在系统凭据库中，执行任务的进程也需要有读取权限。

如果宿主限制删除锁目录，连接器维护者可使用内置 SQLite 的 Node.js 22.13 或更高版本，指定全新的专用绝对路径 `CUE_HOME` 并设置 `CUE_STATE_STORE=sqlite`。所有命令使用同一组配置，有待恢复任务时不要切换存储。设备凭据仍保存在系统凭据库。

脚本可以通过环境变量 `CUE_API_KEY` 为数据快查、深度调研、内容解析、任务续查和余额查询提供已有的 Cue API Key。该变量优先于本机登录。请勿把密钥写入脚本或提交到仓库。

使用 API Key 新上传本地文件需要兼容的 Omni Reader Bridge。如果当前 Bridge 不支持，请升级 Cue CLI。查询 Key 列表需要设备授权。请在未设置 `CUE_API_KEY` 的终端中运行 `cue login`，用原账号授权。如果登录时沿用了旧版配置中的普通 Key，运行 `cue login keys` 即可发起设备授权并查看 Key 列表。

运行 `cue reader ~/Downloads/年报.pdf` 会直接上传这份文件并解析，脚本加上 `--json` 即可。工作区只约束 Agent 自主查找文件的范围。你可以指定工作区外的文件，系统和宿主的访问权限仍然生效。

公开 HTTPS 链接默认返回正文。用 `cue reader --help` 核对网址是否支持 `--detail`。网址的 `grounded` 和 `layout` 结果包以 JSON 字符串保存在 `result.text`，解码后读取 `content.text` 和 `grounding.value`。本地文件默认返回 Markdown。需要定位原文时，首次提交就指定 `--detail grounded`，支持版面解析的 PDF 可选 `--detail layout`。本地解析请保持命令运行。只要持续收到解析状态，哪怕进度百分比不变，Reader 也会继续等待。中断后如已取得任务编号，用 `cue reader --task <ID>` 续查。普通正文与本地文件从 `--json` 输出中取 `result.text`，积分信息单独保留。

## 常用场景

### 直接提问

先运行 `cue --help`。如果帮助中列出了直接提问用法，且服务已开放自动路由，可以只给问题。

```sh
cue "宁德时代最近一期营收和同比增速是多少？" --json
```

直接提问、数据快查和深度调研新建任务时，`--json` 会请求结构化内容。优先读取 `result.document`。旧任务或结构化文档校验失败时，读取原有的 `result.answer` 或 `result.report`。文档与正文来自同一次回答或报告。表格列键可能随回答变化，请根据每张表的列定义读取数据，并核对单位和来源链接。续查只读取原任务结果。断线后重复原命令会沿用首次请求，切换 `--json` 只改变本次显示方式。

查看 `resolved_kind`。数据快查返回 `search`。深度调研返回 `research`。默认直接执行，可能消耗积分。Agent 应在提交问题前确认有权使用积分。遇到 `auto_route_disabled` 时，请自行选择下面的显式命令。客户端不会替你换模式重新提交。

### 指定任务

- **数据快查** · `cue search "最近一周有哪些 A 股公司发布了业绩预告？"`，直接查询数据和来源，不启动深度调研。
- **深度调研** · `cue research "比较近两年中国储能行业的公开报告"`，直接生成带来源的报告。用 `cue research --help` 查看当前版本支持的选项。指定搭子时加 `--buddy "投顾早报"`，名称须完整准确。希望先澄清范围时加 `--clarify`。两项不能同时使用，仅适用于显式深度调研。
- **内容解析** · `cue reader https://cuecue.cn` 解析网页，`cue reader ./notes.pdf` 解析本地文件。CLI 安装时会一并安装 Omni Reader Bridge，供本地文件解析使用。

每次调研只执行一次。定时早报可在 Cue 站内或外部 Agent 中设置。已有计划请回到创建它的地方暂停、恢复或查看历史。外部 Agent 每次触发时调用一次普通调研即可。

## 续查任务

任务已受理后，如果查询进度失败，请保留任务编号。使用 `--json` 时，错误响应可能带有 `id` 和 `kind`，自动分流的问题还会带上已确认的 `resolved_kind`。恢复原账号的访问后，按任务类型选一条命令续查。重复提交原问题可能产生新的付费任务。

```sh
cue search --task "$ID" --json
cue research --task "$ID" --json
cue reader --task "$ID" --json
```

用 `cue credit usage --task "$ID" --json` 核对原任务扣费。暂时查不到金额时，不能认定为零扣费。

CLI、统一 MCP 的 `cue_task` 与 API 的 `GET /api/v1/cue/tasks/{id}/billing` 查询同一笔账。以 `settled` 时的 `credits_charged` 为最终金额。运行中的 `credits_charged_so_far` 是已扣小计，结算时不要再相加。部分历史任务缺少整轮记录，即使任务已完成，账单也可能持续显示 `pending` 或 `unavailable`。请保留任务编号用于核对，不要为查账重新提交。

## 命令帮助

```sh
cue --help
cue login --help
cue login status --json
cue login keys --help
cue search --help
cue research --help
cue reader --help
cue credit --help
cue credit usage --help
```

## 场景技能

基于 Cue 的通用心技能在 [huhoo/cue-awesome](https://github.com/huhoo/cue-awesome)：88 枚独立技能，覆盖 A 股披露分析、年报分析、公司研究、尽调清单、合同条款、长文翻译等。每个数字挂逐字来源锚，每枚自带机检门禁——无来源的稿子会被拒收。

```sh
# 单装一枚
npx skills add huhoo/cue-awesome --skill cn-annual-report-analyst
# 或列出全部
npx skills add huhoo/cue-awesome
```
