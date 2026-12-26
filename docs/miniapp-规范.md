# 微信小程序开发规范（client-miniapp）

> 适用目录：`client-miniapp/`
> 定位：「短句」的微信渠道客户端。**不新建后端**，与 `client-web`、`client-android` 共用同一个
> NestJS 服务（`api/`）与同一套 `/api/client/*` 接口、同一套 JWT 双令牌。

## 一、技术选型

- **原生小程序（WXML / WXSS / TypeScript）**，不引入 uni-app、Taro 等跨端框架。
  理由：只出微信这一个渠道，跨端框架的收益为零，却会带来运行时依赖与构建链负担。
- **零运行时依赖**：`package.json` 只有 `devDependencies`（`typescript`、`miniprogram-api-typings`），
  业务代码不依赖任何 npm 包；图标用 sharp 预渲染成 PNG（`assets/tabbar/`），不在运行时生成。
- TypeScript 由微信开发者工具内置的 `useCompilerPlugins: ["typescript"]` 转译；
  类型检查在仓库侧单独跑 `npm run type-check`（`tsc --noEmit`），**不要依赖开发者工具报类型错**。
- `tsconfig.json` 用 `module` + `moduleResolution` = **`Node16`/`Node16`** 这一对：
  `moduleResolution: "node"`（即 node10）自 TS 5.x 起弃用、7.0 移除，会在编辑器里持续报错。
  本包没有 `"type": "module"`，.ts 按 CommonJS 解析，相对导入仍可省略扩展名；
  开发者工具实际仍把 TS 编成 CommonJS 产物（模拟器已验证可运行）。
  不要改成 `bundler`（与 `module: CommonJS` 不兼容），也不要图省事用 `ignoreDeprecations` 压警告。

## 二、目录结构

```
client-miniapp/
├─ app.ts / app.json / app.wxss   # 启动、全局路由与 tabBar、全局样式令牌
├─ utils/
│  ├─ env.ts        # 接口基地址（开发/生产）+ 静态资源 origin
│  ├─ request.ts    # wx.request 封装：信封解包 + 令牌注入 + 401 单飞刷新
│  ├─ auth.ts       # 微信/邮箱登录、登出、启动期静默登录（sessionReady）
│  ├─ storage.ts    # 令牌 / 用户缓存 / 难度与作答模式偏好
│  ├─ nav.ts        # 登录跳转、刷题跳转、tab 切换
│  ├─ format.ts     # 资源绝对地址、千分位、耗时格式化
│  └─ feedback.ts   # Toast / 震动 / 错误文案
├─ services/        # 按业务域封装的接口（types.ts 手写后端契约）
├─ pages/
│  ├─ index / practice / growth / leaderboard / profile / login
│  ├─ stages/       # 情景闯关：index（地图）/ scene（剧本）/ script（关卡）/ dialogue（对话）
│  ├─ banks / library / cards / checkin      # 题库 / 语句库 / 句签 / 打卡
│  ├─ boss / ipa / word-root / weekly        # Boss / 音标 / 词根 / 周报
│  └─ notices / feedback / submissions / team / profile-edit / chains(+detail)
├─ scripts/         # check-pages.mjs：页面四件套、事件绑定、WXML 闭合、wx:key、tabBar 图标
└─ assets/tabbar/   # tabBar 图标（sharp 由 SVG 渲染，双色各一套）
```

## 二·补、功能覆盖与已知限制

已接入（26 个页面）：登录、刷题（默写/拼词）、题库（场景/节日）、语句库（收藏/记录/复习）、
成长、排行榜、句签、打卡、每日 Boss、音标、词根、周报、情景闯关（地图/剧本/关卡/对话）、
接龙、小分队、投稿、通知、反馈、资料编辑、注销与数据导出。

**刻意未接入**（附原因，别当成遗漏）：

| 能力                                         | 原因                                                                                                                    |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `PATCH` 系接口（队伍改名、对话翻译开关）     | **已解决**：后端为这两个各加了 POST 别名，小程序走别名、Web/Android 仍走 PATCH。以后新增 PATCH 接口记得同样补 POST 别名 |
| SSE 流式 AI（题目解析 / 场景造句 / 词根 AI） | 需 `enableChunked` 手工拼流，未在真机验证前不接入                                                                       |
| 反馈附图                                     | `wx.uploadFile` 一次只能带一个文件，后端要 5 张；小程序端只收纯文本                                                     |
| 修改密码                                     | 需要邮箱验证码三段式（发码 → 校验 → 改密），小程序内体验割裂，引导到 Web 端                                             |
| 打卡长图海报                                 | 需要 canvas 2D + 相册授权；当前用原生分享卡片替代                                                                       |

## 三、网络层约定

与 Web 端 `client-web/app/composables/useApi.ts` 保持同一语义，便于两端排查同一个问题：

1. 后端成功响应恒为 `{ code: 200, message, data }`，`request<T>()` 直接返回 `data`。
2. 业务错误（`code !== 200`）抛 `ApiError`，携带服务端 `message`。
3. HTTP 401 或信封 `code === 401`：先**单飞**刷新一次令牌并重放原请求；
   刷新失败 → 清会话 + `reLaunch` 到登录页。
4. 请求头带 `X-Timezone-Offset`（后端据此格式化时间）。
5. `HttpMethod` 不含 `PATCH`（`wx.request` 不支持）。

> 契约以 `api/` 的 docs=代码门禁（`docs:gen` 产出的 OpenAPI）为准；
> 接口变更后手动同步 `services/types.ts`。

## 四、登录与会话

- **主路径：微信一键登录** `POST /client/auth/wechat`
  （`wx.login` 的 code → 服务端 `code2Session` → 自建 JWT 双 token）。
- **兜底：邮箱密码登录** `POST /client/auth/login`（给 Web 端注册过的老用户）。
- **启动期静默登录**：`app.onLaunch` 调 `sessionReady()`；本地无令牌且未主动登出时自动微信登录。
- **页面必须先 `await sessionReady()` 再判断 `isLoggedIn()`**：
  页面 `onShow` 可能早于静默登录完成，直接判断会把用户误踢到登录页。
- 主动登出后写 `ss_logged_out` 标记，后续启动不再自动登录。
- 令牌存 `wx.setStorageSync`（键 `ss_*`）。**不做** `wx.getUserProfile` 之类的头像昵称授权，
  昵称/头像走个人中心后续迭代，避免无谓的授权弹窗。

## 五、页面约定

- tabBar 四页：练习 `index` / 成长 `growth` / 排行 `leaderboard` / 我的 `profile`；
  刷题 `practice` 与登录 `login` 为非 tab 页。
- **Tab / 列表页 onShow 不要无条件全量刷新**：用 `utils/freshness.ts` 的
  `isFresh(scope, ttl)` + `markFresh(scope)` 做用户级节流，刷新时传 `silent` 保留旧数据、不弹错；
  答题、收藏、领卡等会改变统计的动作后调 `invalidateFresh()` 主动失效。
  这样从详情/刷题返回不会闪加载、丢滚动位置，也不会重复打接口。
- **tabBar 是自定义停靠式底栏**（`custom-tab-bar/`，`app.json` 里 `tabBar.custom = true`）：
  **对齐 Android App 的 AppTabBar**——通栏贴底、白色背景、方角、顶部一条细线，
  选中项用品牌渐变胶囊滑动指示（白色图标/文字），不再是悬浮毛玻璃圆角胶囊。
  四个 Tab 页必须在 `onShow` 调 `selectTabBar(this, index)`（`utils/tabbar.ts`）回写选中态，
  否则从二级页返回会高亮错位。`.page` 已预留 `164rpx + safe-area` 底部空间，新增 tab 页不要再用固定高度遮挡内容。
- **页面方法必须声明在 `Page<TData, TCustom>` 的 `TCustom` 里**，
  否则 `Page.Options` 的 excess property 检查会报错（类型即文档）。
- WXML 里不要访问可能为 `null` 的对象的深层属性：用零值对象兜底
  （如 `EMPTY_CHECKIN`、`EMPTY_RESULT`），避免渲染层取值告警。
- 滚动一律用页面滚动 / `scroll-view`；不手写 `overflow: auto` 的定高容器。
- **图片一律「固定比例容器 + `mode="aspectFill"`」，不要用 `mode="widthFix"`**：
  实测 `widthFix` 在开发者工具模拟器里不绘制（元素有尺寸但不出图），
  且它依赖图片固有尺寸推算高度，图片慢加载时会把卡片顶得跳动。
- 视觉令牌写在 `app.wxss` 的 `page {}` 里的 CSS 变量（`--brand` / `--ink` / `--line` /
  `--violet` / `--coral` / `--mint` …）。设计方向**对齐 Android App**（`docs/android-app-规范.md` §三）：
  浅底 `#F5F7FB` + 顶部极淡品牌色雾、纯白卡（`--radius-lg: 48rpx`）+ 双层轻阴影 + 细描边；
  按钮 32rpx 圆角（非胶囊）、分段控件为浅灰槽 + 白色滑动胶囊；页面根节点可加 `.aurora` 光斑，
  但不要堆超过 2 个。

### 动效（app.wxss 里的 `ss-*` 令牌）

小程序不能引第三方动画库，全部用 CSS keyframes 手写，工具类在 `app.wxss` 末尾：

| 类            | 用途                                        |
| ------------- | ------------------------------------------- |
| `anim-up`     | 入场：淡入 + 上移 28rpx（页面区块默认用它） |
| `anim-fade`   | 只淡入（不需要位移的次要区块）              |
| `anim-pop`    | 强调：带一点回弹的缩放（徽章、角标、主卡）  |
| `anim-left`   | 从右侧滑入（横向列表、排行行）              |
| `float-slow`  | 4~5 秒循环悬浮（装饰图标，不要给大卡片用）  |
| `d1` ~ `d8`   | 错峰延迟 60~480ms，**必须与 `anim-*` 同用** |
| `press-hover` | 按压反馈（`hover-class`），缩放 0.965       |

**两条硬规则**（都踩过）：

1. **同一节点不要既挂 `anim-*` 又挂带 `transform` / `opacity` 的 `hover-class`**。
   动画用了 `animation-fill-mode: both`，结束后最后一帧仍生效，会把 hover 的 transform 盖掉——
   表现为"点了没反应"。两个都要就**包一层**：外层 `anim-up`，内层挂 `hover-class`
   （见 `pages/index/index.wxml` 的两个 `.entry`）。
2. 列表错峰只给首屏可见项加延迟，`wx:for` 里用 `style="animation-delay: {{index < 8 ? index * 45 : 0}}ms"`，
   否则第 30 项要等 1 秒多才出现，翻页时会觉得卡。

### 刷题卡（3D 翻转）

- 两面用 **grid 叠在同一格**（`.flip-inner { display: grid }` + `.face { grid-area: 1 / 1 }`），
  容器高度自动取两面较高者，不要用 `position: absolute` + 固定高度（背面内容会被裁）。
- 翻转态加 `pointer-events: none` 到正面，避免隐藏面仍可点击。
- 作答模式：`input`（默写）/ `assemble`（拼词）。**切模式按产品约定重抽一张**；
  `words` 为空时自动退回 `input`，避免「无词可点」卡死。
- 判分完全由后端裁决，前端**不做** normalize 放宽。

### 情景闯关（pages/stages/*）

- 三层结构：**场景 → 剧本 → 关卡**，对应 `GET /client/stages`、`/stages/scenes/:id`、`/stages/scripts/:id`。
- 关卡解锁由后端判定（每剧本首关默认解锁、关内顺序解锁）；前端只用 `unlocked` 决定是否可点。
- 对话页路由参数只有 `id`（= `stage_story.id`）：
  - 进入调 `POST /client/stages/:id/dialogue`（有 active 会话则续聊，`restart=true` 重开一局）；
  - **固定选项玩法（无输入框、游玩时不调用 AI）**：每关 6~12 轮，每轮 NPC 说 1~2 句，
    前端用 `currentRound.options` 渲染 5 个选项（顺序由服务端按会话打乱），点选调
    `POST /:id/dialogue/answer { optionId }`；
  - 选对推进下一轮（返回 `view.messages` 追加玩家回答与下轮 NPC 台词）；最后一轮选对即通关；
  - 选错原地重选并累计 `wrongCount`，累计 `maxWrong`（3）次判 `status=failed`，需重新开始；
  - 翻译开关走 `POST /:id/dialogue/translation`（`wx.request` 不支持 PATCH）；服务端按作答时是否开着翻译记 `translationUsed`（关翻译通关有 +50% 加成）。
- 选项用 `wrongOptionId` 标红错选、`wrongTip` 给出「已错 X/3」提示；结束面板区分通关 / 闯关失败 / 放弃三种文案。
- 消息只保留 `contentEn` 主文本，中文按 `showTranslation` 显隐；不复述情绪/动作旁白。

### 注销账号（pages/account-delete/*）

注销**不可逆**，所以这一页有两条硬约束，改它之前先读：

1. **必须二次身份校验**，光有 accessToken 不够（那可能只是捡到的手机）：
   - 邮箱账号 → `POST /client/auth/deletion-code` 发码到**本人**邮箱，
     再带 `emailCode` 调 `DELETE /client/auth/me`；
   - 微信账号 → `wx.login` 取 code 当 `wechatCode` 传，服务端反查 openid 比对。
   - 发码端点**故意不复用公开的 `email-code`**：那个口子能给别人发验证码。
2. **原因是可选的**，不选也能注销（`reasonType` 落 `unspecified`）——
   不能拿问卷卡住用户的法定权利，但选了会匿名留存供产品分析。

服务端把注销记录写进 `client_account_deletion`，**表里没有 userId / 邮箱**：
注销即与身份脱钩，所以后台只能看趋势，不能追溯到具体账号。

## 六、开发与联调

1. `cd api && npm run start:dev`（`:3000`）。
2. 微信开发者工具「导入项目」选择 `client-miniapp/`，填入自己的 AppID。
3. 「详情 → 本地设置」勾选**不校验合法域名、web-view 域名、TLS 版本以及 HTTPS 证书**。
4. 真机预览：把 `utils/env.ts` 的 `DEV_BASE_URL` 或 Storage 里的 `ss_api_base`
   改成电脑局域网 IP（如 `http://192.168.1.8:3000/api`），手机与电脑同一网段。
5. 微信登录需后端 `.env` 配置 `WECHAT_MINIAPP_APPID` / `WECHAT_MINIAPP_SECRET`；
   未配置时该接口返回不可用，前端会退回邮箱登录。

### 可选的自动化截图验证（本机才跑，不进 CI）

开发者工具自带 CLI，配合 `miniprogram-automator` 可以不开人工点、直接进页面截图，
用来抓「样式没生效 / 图片不显示 / 页面空白」这类只有渲染后才暴露的问题：

```bash
# 1) 开发者工具：设置 → 安全设置 → 服务端口 开启（一次性）
# 2) 以自动化模式打开工程（touristappid 即可，无需真实 AppID）
cli.bat auto --project <client-miniapp 绝对路径> --auto-port 9421 --port <IDE 端口>
# 3) 本机临时装驱动（不要写进项目依赖）
npm i miniprogram-automator
```

```js
const automator = require('miniprogram-automator');
const mp = await automator.connect({ wsEndpoint: 'ws://127.0.0.1:9421' });
const page = await mp.reLaunch('/pages/index/index');
await page.waitFor(1500);
await mp.screenshot({ path: 'shots/index.png' }); // 逐页跑一遍再人工看
```

注意：`miniprogram-automator` 只是本机验证工具，**不要加进任何 package.json**
（`npm i` 在临时目录里会向上找到仓库根并写入根依赖，触发 `guard:deps` 失败）。
建议放在 `.workbuddy/` 这类已被忽略的目录，并在里面先 `npm init -y` 再安装。

## 七、发布前检查

- `npm run type-check` 通过；`npm run check` 通过（页面四件套 / 事件绑定 / WXML 闭合 / `wx:key` / tabBar 图标）；
  根仓库 `npx eslint client-miniapp` 无告警。
- 生产域名替换 `utils/env.ts` 的 `PROD_BASE_URL`，并在微信公众平台
  「开发管理 → 服务器域名」把它加入 **request 合法域名**（必须 HTTPS + 已备案）。
- **后端 `UPLOAD_ALLOWED_REFERERS` 必须包含 `servicewechat.com`**：
  小程序加载图片时 Referer 固定为 `https://servicewechat.com/<appid>/<ver>/page-frame.html`，
  漏配会让所有 `<image>` / `getImageInfo` 直接 **403**（真机同样如此，不是模拟器问题）。
- 后端 `CORS_ORIGIN` 加入小程序来源（小程序请求无 Origin，但 `web-view`/调试场景需要）。
- 小程序后台配置隐私协议（收集的学习数据、微信 openid 用途），与
  `client-web` 的隐私政策口径保持一致。
- 包体积：当前主包为纯代码 + 8 张 tabBar 图标，远低于 2MB；
  后续加「情景闯关」对话等模块时再考虑分包。
