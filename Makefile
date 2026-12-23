# SpecFusion — 文档同步 + Cloudflare Workers 部署
#
# 常用命令:
#   make sync        — 运行所有 scraper（需先 npm run dev）
#   make import      — 把本地库的变化部分导入线上 D1
#   make deploy      — 部署 Worker + 健康检查
#   make logs        — 查看实时日志

# ─── 配置 ───────────────────────────────────────────
HEALTH_URL  := https://api.specfusion.kingstar.xin/api/health
DB_FILE     ?= $(CURDIR)/data/specfusion.db

# ─── 线上发布（Cloudflare Workers，说明见 worker/README.md）──
.PHONY: deploy import logs health

deploy: ## 部署 Worker 并做健康检查
	cd worker && npm run deploy
	@$(MAKE) health

import: ## 把 data/specfusion.db 的变化部分导入线上 D1
	@test -f $(DB_FILE) || { echo "✗ $(DB_FILE) 不存在，先运行 make sync"; exit 1; }
	cd worker && DB_FILE=$(DB_FILE) npm run import -- --remote

logs: ## 查看实时日志
	cd worker && npx wrangler tail

health: ## 健康检查
	@curl -sf $(HEALTH_URL) && echo || { echo "✗ 服务不可达"; exit 1; }

# ─── 文档同步（需先 npm run dev 启动本地服务）──────
.PHONY: sync sync-feishu sync-wecom sync-dingtalk sync-xiaohongshu sync-taobao sync-douyin sync-wechat-miniprogram sync-wechat-shop sync-pinduoduo sync-youzan sync-wechat-pay sync-alipay sync-jd sync-shein sync-dewu sync-volcengine-ecs sync-volcengine sync-bailian sync-weaver sync-beisen

sync: sync-feishu sync-wecom sync-dingtalk sync-xiaohongshu sync-taobao sync-douyin sync-wechat-miniprogram sync-wechat-shop sync-pinduoduo sync-youzan sync-wechat-pay sync-alipay sync-jd sync-shein sync-dewu sync-volcengine-ecs sync-volcengine sync-bailian sync-weaver sync-beisen ## 同步全部源到 data/specfusion.db

sync-feishu: ## 同步飞书文档
	npm run sync -- --source feishu

sync-wecom: ## 同步企业微信文档
	npm run sync -- --source wecom

sync-dingtalk: ## 同步钉钉文档
	npm run sync -- --source dingtalk

sync-xiaohongshu: ## 同步小红书文档
	npm run sync -- --source xiaohongshu

sync-taobao: ## 同步淘宝开放平台文档
	npm run sync -- --source taobao

sync-douyin: ## 同步抖音电商开放平台文档
	npm run sync -- --source douyin

sync-wechat-miniprogram: ## 同步微信小程序文档
	npm run sync -- --source wechat-miniprogram

sync-wechat-shop: ## 同步微信小店文档
	npm run sync -- --source wechat-shop

sync-pinduoduo: ## 同步拼多多开放平台文档（需先导出 JSON 到 scrapers/data/）
	npm run sync -- --source pinduoduo

sync-youzan: ## 同步有赞开放平台文档
	npm run sync -- --source youzan

sync-wechat-pay: ## 同步微信支付文档
	npm run sync -- --source wechat-pay

sync-alipay: ## 同步支付宝开放平台文档
	npm run sync -- --source alipay

sync-jd: ## 同步京东商家开放平台文档
	npm run sync -- --source jd

sync-shein: ## 同步SHEIN开放平台文档
	npm run sync -- --source shein

sync-dewu: ## 同步得物开放平台文档
	npm run sync -- --source dewu

sync-volcengine-ecs: ## 同步火山引擎云服务器文档
	npm run sync -- --source volcengine-ecs

sync-volcengine: ## 同步火山引擎文档中心
	npm run sync -- --source volcengine

sync-bailian: ## 同步阿里云百炼文档
	npm run sync -- --source bailian

sync-weaver: ## 同步泛微 e-teams 开放平台文档
	npm run sync -- --source weaver

sync-beisen: ## 同步北森 iTalent 开放平台文档
	npm run sync -- --source beisen

# ─── 帮助 ─────────────────────────────────────────
.PHONY: help

help: ## 显示所有命令
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | \
		awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-15s\033[0m %s\n", $$1, $$2}'

.DEFAULT_GOAL := help
