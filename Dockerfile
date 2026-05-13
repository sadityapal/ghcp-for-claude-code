FROM oven/bun:1.3.11-alpine AS builder
WORKDIR /app

COPY ./package.json ./bun.lock ./
RUN bun install --frozen-lockfile

COPY . .
RUN bun run build

FROM oven/bun:1.3.11-alpine AS runner
WORKDIR /app

COPY ./package.json ./bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts --no-cache

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/pages ./pages

EXPOSE 4141

# -----------------------------------------------------------------------------
# Build & run instructions
# -----------------------------------------------------------------------------
# Build the image (tag freely; v2-lint-fix is the convention we use):
#
#   docker build -t copilot-api-patched:v2-lint-fix .
#
# Run a container, persisting GitHub Copilot auth tokens between restarts.
# Pick the volume path for your OS:
#
#   Linux / macOS:
#     docker run -d --name copilot-api -p 4141:4141 \
#       -v "$HOME/.local/share/copilot-api:/root/.local/share/copilot-api" \
#       copilot-api-patched:v2-lint-fix
#
#   Windows PowerShell:
#     docker run -d --name copilot-api -p 4141:4141 `
#       -v "${env:USERPROFILE}\.local\share\copilot-api:/root/.local/share/copilot-api" `
#       copilot-api-patched:v2-lint-fix
#
#   Windows Git Bash / WSL:
#     docker run -d --name copilot-api -p 4141:4141 \
#       -v "$USERPROFILE/.local/share/copilot-api:/root/.local/share/copilot-api" \
#       copilot-api-patched:v2-lint-fix
#
# Flags:
#   -d                              run detached
#   --name copilot-api              container name
#   -p 4141:4141                    host:container port
#   -v <host>:/root/.local/share/copilot-api
#                                   persists Copilot auth tokens; without this
#                                   you re-authenticate on every container
#                                   recreation
#
# Common follow-ups:
#   docker logs --tail 50 -f copilot-api    # tail logs
#   docker stop copilot-api                  # stop (keeps state)
#   docker start copilot-api                 # restart
#   docker rm -f copilot-api                 # remove (volume persists)
#
# Point Claude Code at http://localhost:4141 via ANTHROPIC_BASE_URL.
# -----------------------------------------------------------------------------

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --spider -q http://localhost:4141/ || exit 1

COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
ENTRYPOINT ["/entrypoint.sh"]
