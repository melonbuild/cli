# MelonBuild CLI

获取 Figma 设计稿的结构化 AST，并将设计中的图片下载到本地，供 AI 编程工具、Skill 或自定义工作流使用。

- 使用 Figma 账号登录。
- 获取完整 AST 或设计摘要，输出为紧凑 JSON。
- 快速生成高还原度的结构化静态 HTML。
- 下载图片，并将 AST 中的图片引用改为本地路径。
- 独立重试图片下载，复用已下载的资源。

网站：[melonbuild.com](https://www.melonbuild.com)

## 安装

需要 Node.js **22.15.0 或更高版本**。

```sh
npm i -g @melonbuild/cli
melonbuild --help
```

登录和设计稿转换需要连接 MelonBuild 在线服务；已有 AST 时，图片下载可在本地单独执行。

配合 AI 编程工具使用时，可再安装 MelonBuild Skill：`npm init @melonbuild`。

## Windows / PowerShell

PowerShell 中可使用以下单行命令，路径包含空格时用双引号包裹：

```powershell
melonbuild login
melonbuild node-ast "https://www.figma.com/design/FILEKEY?node-id=12-34" --output ".\design\ast.json" --image-dir ".\public\images"
melonbuild whoami
```

下文多行示例中的 `\` 是 Bash 续行符，PowerShell 中请改为单行执行。若 PowerShell 的脚本策略阻止运行 `melonbuild`，可改用 `melonbuild.cmd`。

Windows 凭据使用用户配置目录的系统权限；Unix 的 `0700` / `0600` 权限检查不适用于 Windows。

## 登录

```sh
melonbuild login
melonbuild whoami
```

登录时会打开浏览器。核对页面与终端中的登录码，使用 Figma 账号完成登录并确认。已经登录 MelonBuild 网站时，可直接确认 CLI 登录。

无法自动打开浏览器时：

```sh
melonbuild login --no-browser
```

按终端提示手动打开链接。退出当前设备：

```sh
melonbuild logout
```

账户页的「命令行登录设备」默认显示本机名称。登录时可指定一个容易辨认的名称：

```sh
melonbuild login --device-name "办公电脑"
```

个人 Pro 最多保留 3 个有效 CLI 登录。名额满时，可在账户页退出一台设备。同一设备重新登录同一账号会更新原有登录。

如需撤销该账号全部设备上的 CLI 登录凭据：

```sh
melonbuild logout --all
```

怀疑旧凭据泄漏时，可先重新登录，再执行此命令。它会使该账号所有 CLI 凭据失效，不退出网站登录。

## 获取设计 AST

在 Figma 中选中目标画板或节点，复制包含 `node-id` 的链接：

```sh
melonbuild node-ast \
  'https://www.figma.com/design/FILEKEY?node-id=12-34' \
  --output ./design/ast.json
```

也可以分别传入文件 Key 和节点 ID：

```sh
melonbuild node-ast FILEKEY 12:34 --output ./design/ast.json
```

输出固定为紧凑 JSON。目标可以是画板、分区、页面或组件；每次指定一个目标，其内部可以包含多个页面。暂不支持整文件根节点和逗号分隔的多个目标。

不传 `--output` 时，JSON 正文写入标准输出，进度和提示写入标准错误，便于脚本调用。

### 实验性语义增强

```sh
melonbuild node-ast FILEKEY 12:34 --semantic-enhancement -o semantic.ast.json
```

默认关闭。仅用于 exact AST，`node-ast` 默认就是 exact，无需再传 `--reuse`。启用后，服务端获取带节点 ID 和复用元数据的 exact AST，精简后发给 OpenRouter 决策模型，整个增强只使用 AST 数据，不发送截图。结果写在 AST 顶层的 `semantics`（`version: 2`），输出保留完整的 exact AST。

`semantics.annotations` 把 Figma 节点 ID 映射到 UI 组件，例如 `"12:34": "table"`。模板内的节点只判断一次，ID 指向模板里的节点，结果对这个模板的所有实例生效；模板根节点的标注会同时写到每个实例的 ID 上。

所有启用的组件类型都可参加复核。第一轮分数处于门槛附近、两个判断接近，或同类节点嵌套时会触发复核。下拉选择框、选项卡和标签更易误判，满足候选条件就复核。候选条件为第一轮概率达到 60%，或者概率达到 40% 且与另一类别相差不超过 15 个百分点。选项卡复核也能带上包含内容区的直接父级。模型可以选择「都不符合」，也可以确认一个完整组件，复核确认组件的概率至少 80% 才写入 `annotations`。所选节点还须占这部分概率的至少 70%。同题有首轮超过 95% 的候选时，直接采纳模型选中的层。第二轮同时复核嵌套关系，达到 80% 后，合理的同类嵌套保留两个组件；重复包装只在内层已通过普通组件复核时移除外层。并排组件各自判断。

每个候选的复核上下文包含直接父级和从候选自身向下最多五层的子节点。

`semantics.reviews` 记录每道复核题的候选、模型选择 `choice` 和确认结果 `selected`，`semantics.layerSelections` 记录已确认的选层，`semantics.nestingReviews` 记录同类组件之间的嵌套关系。`semantics.reviewDurationMs` 是复核阶段的并发耗时，`semantics.requests` 包含每个请求的题数、token 和耗时。`semantics.topPredictions` 列出第一轮概率最高的最多 10 种组件类型，每种类型只保留最高分的首选节点。

设计较小时只发一次请求。较大的设计按画板或子树拆成多个请求同时发出，每个请求保留相关子树的完整层级。单个节点的完整子树仍超过模型上限时，返回 `SEMANTIC_CONTEXT_TOO_LARGE`，请改选较小的节点。有节点未被判断时，`truncated` 为 `true`，`unevaluatedIds` 列出这些节点。

`semantics.requests` 记录每个模型请求的类型（`nodes` 逐节点判断，`overview` 拆分后的上层节点带完整子树单独判断，`review` 复核和选层）、题数、估算 token（`estimatedTokens`）、实际输入 token（`inputTokens`）和耗时（`durationMs`）。`modelDurationMs` 是等待模型的总时长，同时发出的请求只计最慢的一个。时间以毫秒计，包含网络往返。

## 下载图片到本地

添加 `--image-dir`，指定图片保存目录：

```sh
melonbuild node-ast FILEKEY 12:34 \
  --output ./design/ast.json \
  --image-dir ./public/images
```

CLI 下载 AST 中引用的图片，并将引用改成相对于 AST 输出文件的本地路径。文件按 Figma 图层命名（如 `icon-close-x-3f2a9c1b.svg`），内容完全相同的图片只保存一份；Figma 偶尔导出标签不完整的 SVG，下载时会自动补全，避免浏览器无法显示。图片目录与 AST 输出目录可分别指定；不传 `--output` 时，路径相对于当前工作目录。

不指定图片目录时，AST 保留原始图片链接。

图片是独立资源，AST 只包含链接或文件路径。下载清单的每条成功记录包含 `mediaType`、`bytes`；SVG 还包含 `containsEmbeddedImages`，标识其是否包含 data URI 图片。这些信息在复用已下载文件时也会更新，无需重新生成 AST。

供 AI 工具读取时，先读取 AST 和下载清单；需要检查外观时，通过图像工具或浏览器渲染图片。避免把图片文件、SVG 全文或 base64 作为文本读入模型上下文。SVG 即使显示尺寸很小，也可能包含很大的嵌入图片。CLI 保留原始资源字节，不会把资源内容展开到 AST 或清单中。

### 重试图片下载

下载图片时会保留一份原始 AST。例如指定 `--output ./design/ast.json`，会生成：

| 文件 | 用途 |
| --- | --- |
| `ast.json` | 使用本地图片路径的结果 |
| `ast.json.remote.json` | 保留原始图片链接，供重试使用 |
| `ast.json.remote.json.assets.json` | 下载记录与失败详情 |

部分图片下载失败时，可使用原始 AST 重试：

```sh
melonbuild download-images ./design/ast.json.remote.json \
  --image-dir ./public/images \
  --output ./design/ast.json \
  --overwrite
```

此命令无需登录，只读取本地文件并下载其中的图片，不重新生成 AST，也不消耗生成次数。已成功下载且校验通过的图片会被复用。失败的图片保留原始链接。

PNG 下载后会做无损压缩（oxipng）：格式不变、逐像素一致，在后台线程里与下载同时进行。

原始图片链接过期后，需要重新获取 AST。CLI 不会因图片下载失败而自动重新生成。

## 准备设计资料

```sh
melonbuild prepare 'https://www.figma.com/design/FILEKEY?node-id=0-1'
melonbuild prepare 'https://www.figma.com/design/FILEKEY?node-id=0-1' \
  --frames 1:608,1:3380 --image-dir ./public/images
```

画布链接默认返回低清总览、帧目录、画布文字和连线。单帧链接直接准备该帧。指定 `--frames` 时只批量渲染缺失的选中帧，同时下载范围内的素材。整稿用 `--all`，优先从高清画布图本地裁帧。

标准输出是 JSON。用 `ast` 查询选中范围的结构与样式，用 `sourceAst` 查询整份设计，用 `frames[].preview` 看帧图，`imageMap` 指向节点和本地素材的索引。部分取数失败时，输出保留已完成的资料并列出 `failed`，命令返回非零退出码。

从同一个项目目录再次运行会复用本地 AST、总览、帧图和已验证的素材。默认缓存放在系统缓存目录，可用 `--dir` 指定。项目需要直接引用素材时，传入项目里的 `--image-dir`；省略时素材也保存在缓存中。设计更新或素材链接过期时用 `--force-refresh`。

## 设计稿图

先看懂画面，再用 AST 取精确值：

```sh
melonbuild preview ./design/ast.json.remote.json --dir .preview
```

省略节点 ID 时，保存整张画布的总览图 `overview.png`，并在本地裁出各帧截图（`1:215` → `1-215.png`）。`--width` 可调整预览宽度，默认 400px。

显式传入节点 ID 可以只渲染指定节点，支持画板、普通图层和组件实例内部的节点。含分号的 ID 请加引号，可以和普通 ID 一起传入。

```bash
melonbuild preview ./design/ast.json.remote.json 1:215 'I1:215;2:34;3:56' --dir .preview
```

实例内部节点 `I1:215;2:34;3:56` 保存为 `I1-215_2-34_3-56.png`。节点在 AST 中没有宽度时，按原尺寸的 50% 请求 Figma 渲染。节点较多时自动分批。需要登录，不消耗生成次数。

## 生成静态 HTML

```sh
melonbuild node-html \
  'https://www.figma.com/design/FILEKEY?node-id=12-34' \
  --output ./site/index.html --image-dir ./site/images
```

快速生成高还原度的结构化静态 HTML：样式内联，单个文件，直接用浏览器打开。加 `--image-dir` 时图片下载到本地并改成相对路径；不加时保留 Figma 临时图片链接，链接过期后图片无法显示。与网站在线预览共用生成次数和结果缓存，缓存命中不扣次数。免费账号按这份设计的 AST 体积计限，与 `node-ast` 一致：试用期间每次不超过 100 KB，试用用完后不超过 30 KB 的设计仍可免费生成。

页面用到的字体会在终端列出；本机未安装时浏览器会用相近字体显示。

## 获取设计摘要

```sh
melonbuild node-summary \
  'https://www.figma.com/design/FILEKEY?node-id=12-34' \
  --output ./design/summary.json
```

摘要用于浏览设计结构，不限次数，不占试用额度；需要详细节点、样式和图片信息时，使用 `node-ast`。

## 常用选项

| 选项 | 说明 |
| --- | --- |
| `-o, --output <file>` | 保存结果（JSON 或 HTML）到指定文件 |
| `--image-dir <dir>` | 下载图片到指定本地目录 |
| `--overwrite` | 允许覆盖已有输出文件 |
| `--force-refresh` | 获取最新设计，跳过有效结果缓存 |
| `--reuse <mode>` | 复用模式：`exact`、`none`、`params`、`slots`、`components`，默认 `exact` |
| `-q, --quiet` | 不逐张打印图片下载进度，只输出汇总（适合脚本和 AI 工具调用） |
| `--image-scale <1-4\|auto>` | 含照片的整组图片按 PNG 渲染的倍率，默认 `auto`：按图片所在屏幕的倍率自动选，2x/3x 稿取 1，1x 稿取 2 |
| `--reuse-meta` | 保留复用关系信息 |
| `--with-ids` | 在参数化复用模式中保留全部节点 ID |
| `--no-styles` | 不输出样式块 |
| `--json` | 以 JSON 输出账号信息或错误详情 |
| `--help` | 查看完整帮助 |

## 免费额度

每个账号与网站共用累计 **10 次**免费生成机会，不按月重置。

**前 10 次每次可获取不超过 100 KB（100,000 字节）的完整 AST。** 用完后，仍可免费获取不超过 **30 KB（30,000 字节）** 的完整 AST。大小按完整 AST 的紧凑 JSON UTF-8 字节数计算，包含图片链接，不包含图片文件。目标可以包含多个页面，始终需符合单次处理的体量限制。

- 前 10 次试用期间，成功生成新结果扣一次；有效结果缓存命中不扣。
- 试用用完后，获取不超过 30 KB 的 AST 不再扣次；超过上限会提示订阅。
- 生成失败、超时或 AST 超过当前阶段的大小限制不扣。
- 图片下载失败不撤销已成功生成的次数；独立补下载不再扣次。

运行 `whoami` 可查看账号和剩余次数。会员权限以账号状态为准；额度不足时，CLI 会显示原因和订阅入口。

## 脚本与 Skill 集成

JSON 正文输出到 stdout，进度、额度提示和错误输出到 stderr。账号查询支持：

```sh
melonbuild whoami --json
```

| 退出码 | 含义 |
| --- | --- |
| `0` | 成功 |
| `1` | 参数、网络或其他错误 |
| `2` | 需要登录或重新连接 Figma |
| `3` | 免费次数或 AST 大小超限 |
| `4` | AST 已保存，部分图片下载失败 |
| `130` | 操作已取消 |

遇到限流时，按提示的可重试时间再次执行。节点数、Figma 原始输入数据、接口结果和 AST 文件的限制会分别说明；错误包含当前上限，能测量时也包含已读取量。处理提前停止时，“至少”表示尚未读完整个目标。免费账号触发限制时提供订阅入口，会员触发服务器技术保护时提示缩小范围。

## 配置

登录信息默认保存在以下位置：

| 系统 | 位置 |
| --- | --- |
| Linux / macOS | `$XDG_CONFIG_HOME/melonbuild`，默认 `~/.config/melonbuild` |
| Windows | `%LOCALAPPDATA%/melonbuild` |

可使用 `MELONBUILD_CONFIG_DIR` 自定义配置目录，或用 `MELONBUILD_API_URL` 指定 HTTPS 服务地址。不同服务地址的登录凭据相互独立。Unix 系统会检查凭据归属和权限：配置目录为 `0700`，凭据文件为 `0600`，不接受符号链接。

## 开发

需要 pnpm：

```sh
git clone https://github.com/melonbuild/cli.git
cd cli
corepack pnpm install --frozen-lockfile
corepack pnpm run build
corepack pnpm test
```

测试使用模拟接口和临时文件，无需 Figma 账号。CI 覆盖 Windows / macOS / Linux 和 Node.js 22.15 / 24；包含带中文、空格的路径和本地图片下载。Windows 上的 Unix 权限测试会跳过；文件符号链接测试需要系统允许创建符号链接，目录 junction 检查会单独执行。

## 发布 npm 包

包维护者在 npm 的 `@melonbuild/cli` 设置中添加 [Trusted Publisher](https://docs.npmjs.com/trusted-publishers/)，选择 GitHub Actions，填写账号 `melonbuild`、仓库 `cli`、工作流 `ci.yml`，环境留空。开启 `npm publish` 权限并用 2FA 保存设置。CI 使用 GitHub 的短期 OIDC 凭据。

将版本号提交到 `main` 后，推送与 `package.json` 匹配的版本标签，例如 `git tag v0.1.6 && git push origin v0.1.6`。兼容性测试全部通过后，CI 自动发布。

## 许可证

[MIT](LICENSE)。PNG 压缩使用的 oxipng（WebAssembly 版本来自 @jsquash/oxipng）的许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
