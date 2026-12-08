# 在留导航：单个容器跑 npm start 的服务器。运行时依赖只有两个（pg、pg-boss，负责人 2026-12-08 决定，版本固定在 package.json），
# 按 package-lock.json 用 npm ci --omit=dev 装（不装开发用的包，锁文件对不上就失败）。没设 DATABASE_URL 时用 Node 自带的 SQLite（库在 /data），
# 设了就用 PostgreSQL（README“数据库”）。同一个镜像也跑单独的定时任务进程：command 换成 ["node", "src/jobs.js"]（compose.yaml 的 worker，
# PostgreSQL 时是常驻的 pg-boss 工作者，见 src/queue.js）。
# 版本固定到具体的 tag（升级 Node 时改这一行，并跑一遍 npm test、npm run e2e）。node:sqlite 要 22.13 以上才不用开实验开关。
# NODE_OPTIONS 只关掉 node:sqlite 的“实验性功能”提示（ExperimentalWarning），别的警告照常打印：例如 pg 对 sslmode 写法的安全提示（SECURITY WARNING）
# 要能在日志里看到（原来是 --no-warnings，全部关掉）。
FROM node:22.23.5-bookworm-slim

ENV NODE_ENV=production \
    PORT=8787 \
    DB_FILE=/data/zairyu.db \
    BACKUP_DIR=/backups \
    NODE_OPTIONS=--disable-warning=ExperimentalWarning

WORKDIR /app
# 只放运行要用的文件（.dockerignore 另外挡住库文件、.env、测试结果等）
COPY package.json package-lock.json ./
# 只装运行时依赖、严格按锁文件；装完清掉 npm 的缓存（运行时根目录只读，用不到）
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY src ./src
COPY web ./web
COPY data ./data
COPY tools/backup.js tools/db-migrate.js tools/migrate-sqlite-to-pg.js ./tools/

# 库和备份放在卷上；根目录可以只读（compose.yaml 里 read_only: true，/tmp 另挂 tmpfs）
RUN mkdir -p /data /backups && chown node:node /data /backups && chmod 700 /data /backups
VOLUME ["/data", "/backups"]

# 镜像自带的非 root 用户（uid 1000）
USER node
EXPOSE 8787

# 存活检查：进程还能回答就算健康（不碰数据库）；就绪检查 /api/ready 给反向代理或部署脚本用。定时任务进程没有 HTTP，compose.yaml 里给它关掉这一项
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

# 直接跑 node（不经过 npm），docker stop 的 SIGTERM 直接到服务器，服务器做完手上的请求再退出
CMD ["node", "src/server.js"]
