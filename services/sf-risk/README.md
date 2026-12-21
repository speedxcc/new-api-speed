# sf-risk

在此目录执行 `docker build -t sf-risk:dev .` 和 `docker run --rm --network none sf-risk:dev node --test`。Guard 和 worker 使用同一镜像，入口为 `node guard.mjs` 和 `node worker.mjs`。ops 下的 Node 工具随镜像运行。

[接口及本地联调](../../deploy/sf-risk/README.md) · [部署、版本组合与回滚](../../deploy/sf-risk/ops/README.md)
