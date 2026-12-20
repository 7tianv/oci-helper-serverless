# 租户管理 · 身份域管理与 API 签名密钥

在「OCI 配置 → 选中配置 → 租户管理」中打开「身份域管理」或「查看全部密钥」。两个入口均为只读，沿用面板的登录校验和当前 OCI 配置。无需新增数据库表或重新录入密钥。

## 身份域管理

- 首先分页读取根区间和子区间中的身份域。子区间列表使用 `compartmentIdInSubtree: true` 和 `accessLevel: ANY`。如 OCI 拒绝查询全部区间，则尝试仅查询可见区间并保留警告。区间可见性与域内用户、密钥的读取权限相互独立。
- 每次并行加载两个域的详情。点开域可以查看类型、区间、状态、域 OCID、主区域、许可类型和创建时间。支持搜索用户、当前邮箱、用户组或密钥指纹。没有密钥的用户也会显示。
- 按 OCI 返回的 `type: DEFAULT` 识别默认域。小型默认域优先使用 IAM 用户、组成员关系和逐用户密钥接口。其他域通过各自的 Identity Domains 接口分页读取，必要时按用户 OCID 补查密钥。域地址仅取自 OCI。
- 计数只涵盖当前账号可见的数据。查询未完成时显示「未知」或「至少」，实际空结果显示 0。用户组、MFA 或邮箱缺失时会说明未返回或未知。MFA 注册状态和登录时是否强制验证是不同信息。当前邮箱不能证明注册时使用的邮箱。此功能不读取历史审计日志。
- `GET /api/cfgs/:id/iam/domains` 返回域列表和范围警告。`GET /api/cfgs/:id/iam/domains/:domainId?compartment=区间OCID` 在该租户内重新确认域的归属后，返回用户、密钥元数据、用户和密钥各自的读取状态和警告。面板关闭时会取消尚未完成的前端请求并清空详情。

## 查看全部密钥

- 只读接口 GET /api/cfgs/:id/iam/api-keys 使用原登录校验，按配置读取当前租户。未登录返回 401。响应禁止缓存。
- 不返回公钥正文、私钥、口令和 OCI 原始错误。只有用户 OCID 和指纹均相符时才标记「当前配置使用」。
- 查询可见的 IAM 用户和身份域，按用户及指纹去重。部分请求失败会保留其余结果并提示，权限隐藏的资源不一定能被发现。数量仅代表当前可见范围。身份域未提供状态时显示「状态未提供」。
- 账户较多时优先批量读取默认域以减少请求。大型租户仍可能受 Worker 子请求数或 OCI 限流影响。
- 「查看全部密钥」只查 API 签名密钥。「清 Key」是原版已有的删除操作，检查密钥时不要点击它。

## 构建和验证

仓库只发布编译后的文件。构建脚本读取原始产物，将带有只读路由和 Vue 组件的副本写入 .wrangler/key-view。原产物不变。若上游更新导致文件名或接入位置变化，脚本会中止，需先核对并更新 build.mjs。

wrangler.toml 的 main 改为 ".wrangler/key-view/worker.mjs"，assets.directory 改为 ".wrangler/key-view/web"。增加以下独立配置段。

```toml
[build]
command = "node key-view/build.mjs"
watch_dir = ["key-view", "dist", "web-dist"]
```

仓库根目录下用 Node.js 22 或更新版本运行。测试使用模拟数据，不连接真实 OCI。

```sh
node key-view/build.mjs
node --test key-view/*.test.mjs
npm install
npx wrangler deploy --dry-run
```

提交至 main 后会触发现有 Cloudflare 构建。需要回退身份域管理时可撤销本次提交，保留此前的密钥查看功能和原有部署配置。
