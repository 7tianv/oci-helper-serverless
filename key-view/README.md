# 租户管理 · 查看全部密钥

适用于 7tianv/oci-helper-serverless 的 829ac8a，面板版本 20261216.002523。更新包仅包含本次新增的 key-view 目录和修改过的 wrangler.toml。请在原仓库根目录使用。

## 安装

1. 解压并将 key-view 文件夹和 wrangler.toml 一起放入仓库根目录，保留原有 dist、web-dist 和其他文件。若你在此版本后改过 wrangler.toml，请按下面的配置说明合并，保留现有 D1 绑定。
2. 提交到功能分支，核对差异。合入 main 将触发已配置的 Cloudflare 部署。无需新建数据库或录入其他密钥。
3. 部署成功后刷新面板，进入「OCI 配置 → 选中配置 → 租户管理 → 查看全部密钥」。

## 结果说明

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
node --test key-view/inventory.test.mjs
npm install
npx wrangler deploy --dry-run
```

回退时恢复原 wrangler.toml，移除 key-view 目录即可。该功能不增加表，也不改变既有的业务数据。
