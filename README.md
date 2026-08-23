# dsh-session-topics

DeepSeek Harness Web GUI 侧栏**「待办」**插件(用户 profile 层,不修改 dsh 安装、升级不丢)。

## 这个项目解决什么

在左侧会话列表(工作区/文件夹分组)下方增加一个**只读「待办」分组**,专门收集"待办性质"的会话:

- **新建待办** → 说"再新建一个话题叫做 看下明天的工作,设置成待办",Agent 会**创建一个全新的会话**(标题 = 你起的名字,如「看下明天的工作」)并把它加入「待办」——侧栏点这一行就是打开那个新对话;
- **已有会话** → 会话头部右上角「加入待办 / 移出待办」按钮,或对 Agent 说"把这个会话加入待办";
- 「待办」组只读:不能在其中新建、拖拽、重命名、删除,只做陈列(按最后更新时间倒序,可整组折叠)。

## 功能一览

| 能力 | 位置/方式 |
|---|---|
| 新建待办会话 | Agent 工具 `session_todo_create(title)` — 建新会话 + 设标题 + 持久化 + 入待办 |
| 已有会话加入/移出 | 会话头部按钮(未在待办→「加入待办」;已在→「移出待办」)或工具 `session_topic_set`(sessionId 省略=当前会话) |
| 实时同步 | 无轮询:host 落盘后经 **SSE**(`/topics.v1/events`)推送 `{todos}` 到所有打开的页面,按钮点击与 Agent 变更同样即时 |
| 数据持久化 | `~/.dsh/session-topics.json`(host 端,原子写入;重启/升级不丢) |

## 目录结构

```
session-topics/                插件包(本目录;同时是部署副本,经软链接挂载
                                到 ~/.dsh/profiles/web/session-topics)
  package.json                 name: dsh-session-topics; dsh.client 声明(web)
  lib/index.js                 host: 存储 + /topics.v1 + /topics.v1/events(SSE)
                               + session_todo_create / session_topic_set 工具
  lib/client.js                client: sidebar.workspaces 影子注册 + 待办面板
                               + 会话头部按钮 + 共享 store + EventSource
  README.md                    本文档
```

部署组成(用户层,`dsh` 升级不会覆盖):

- `~/.dsh/profiles/web/cordis.patch.yml` 顶部 insert 一行:
  `- id: session-topics / name: dsh-session-topics`
- `~/.dsh/profiles/web/session-topics -> <工作区>/dsh-session-topics` **符号链接**
  (开发副本即部署副本:改工作区文件 = 改线上代码,无需拷贝);
- `~/.dsh/profiles/node_modules/dsh-session-topics -> ../web/session-topics` 符号链接
  (loader 以 profile 目录为 baseUrl 解析包名,链路跟随上面的链接)。

> ⚠️ 工作区目录被移动/删除时,重新指向或删除前面两个链接之一;否则
> `dsh web` 启动时客户端图组合会因包解析失败而报错。

## 数据格式 (`~/.dsh/session-topics.json`)

```json
{
  "version": 3,
  "todos": { "session-<id>": null }
}
```

- `todos`:键 = 会话 id,出现即表示"在待办";值恒为 `null`(历史版本曾用字符串存子话题名,兼容保留但 UI 不再分组);
- `normalizeStore()` 对 v1(`topics`)/v2(`assignments`)/v3 均自动迁移;
- 写入路径唯一:`saveStore()`(临时文件 + `rename` 原子落盘)→ `broadcastTodos()`。

## 实现原理(为什么不用改 node_modules)

1. **影子槽位**:`sidebar.workspaces` 是 single 槽位,官方标注 `shadows-shipped-ui`;
   Slot 核心允许更低 `priority` 注册"影子"条目(最低 priority 渲染,entry 顶层字段为
   `component`/`store`/`inject`/`locale`/`children`)。插件经 `slots.entries()`
   读取官方条目并**复制其顶层 `store`/`inject`/`locale`**、包装官方组件原样转发 props,
   因此官方 WorkspaceBrowser 的搜索/拖拽/重命名/归档/新建全部保留,只在其下方追加
   「待办」面板;`children` 不重声明(声明一次规则),官方条目的子槽
   (`sidebar.workspaces.directoryFlow`)由插件自带的迷你单槽出口 `MiniOutlet` 渲染。
2. **头部按钮**:官方加性插槽 `conversation.session.header.actions`
   (新增 id `session-topics`,零风险、不覆盖任何官方按钮)。
3. **共享数据**:模块级单例 store(`subscribeTopic`/`pushTopic`)+ React
   `useSyncExternalStore`;「待办」面板与头部按钮订阅同一快照,一次写入全员同帧更新。
4. **实时推送**:host 在 `saveStore` 后向所有 SSE 连接广播 `event: topics`;
   客户端 `EventSource`(`/topics.v1/events`)接收并 `pushTopic`。首次打开只需一次
   GET 快照,**无轮询**。
5. **可点击的新会话**:「待办」面板不过滤 blank 会话(新建待办会话只有
   `session/title` 事件、尚无 `turn/start`,按官方规则会算"空会话"——这里特意保留显示)。

## Agent 工具

| 工具 | 参数 | 行为 |
|---|---|---|
| `session_todo_create` | `title`(1-60 字符) | 创建**新会话**(继承调用者工作目录)→ `sessionTitle.rename` 写标题 → `sessionPersistence.create` 持久化 → 入待办 |
| `session_topic_set` | `sessionId`(省略=当前会话);`topic` `'none'`=移出,其余=加入 | 只处理**已存在**会话;描述中明确"建新会话请用 session_todo_create" |

## 验证方式

开发过程中用无头冒烟脚本跑通过:

- host(`/tmp/dst-host-smoke.mjs` 模式):v1/v2→v3 迁移、REST 加入/移出/非法输入、
  建会话(创建+改名+持久化+入待办)、两种工具、SSE 初始快照与变更广播;
- client(`/tmp/dst-smoke.mjs` 模式):模块装载、`apply` 影子注册(store/inject/locale
  与官方共享同一实例)、包装渲染、头部按钮注册;
- 部署后:两种文件 `node --check` 语法校验 + 与开发副本 `shasum` 一致。

## 升级 / 回滚 / 部署细节

- **改动 client**:直接改 `lib/client.js` 后**刷新页面**即生效(`/plugins/<id>/client.js`
  按 no-cache 实时服务,且部署目录是指向本目录的符号链接,无需拷贝);
- **改动 host**(路由/工具/数据格式):改 `lib/index.js` 后需重启 `dsh web`
  (host 模块启动时加载进进程);
- 升级 dsh:包与配置行在用户层保留;若升级后异常,`cordis.patch.yml` 删除该行即停用;
- 卸载:删除 patch 行 + 两个符号链接;
- 清理数据:删除 `~/.dsh/session-topics.json`。
