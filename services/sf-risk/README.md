# sf-risk

在此目录执行 `docker build -t sf-risk:dev .` 和 `docker run --rm --network none sf-risk:dev node --test`。唯一服务入口为 `node worker.mjs`。仅消费 Sub2API 原生预拦截记录，检测策略与词表由 Sub2API 管理。ops 下的 Node 工具随镜像运行。

[接口及本地联调](../../deploy/sf-risk/README.md) · [部署、版本组合与回滚](../../deploy/sf-risk/ops/README.md)
