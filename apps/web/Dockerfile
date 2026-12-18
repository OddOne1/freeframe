# Built from the REPO ROOT as context, like Dockerfile.prod (see the long
# note there): apps/web/package.json depends on
# `file:../../packages/design-tokens`, which is outside an apps/web context.
# The image mirrors the repo layout so that relative path resolves.
FROM node:20-alpine

RUN corepack enable && corepack prepare pnpm@10 --activate

WORKDIR /repo/apps/web

# The linked package must exist before install.
COPY packages/design-tokens /repo/packages/design-tokens
COPY apps/web/package.json apps/web/pnpm-lock.yaml ./

# Install dependencies
RUN pnpm install --frozen-lockfile

# Copy the rest of the app (root .dockerignore keeps host node_modules out)
COPY apps/web/ ./

# Expose port
EXPOSE 3000

# Start in dev mode
CMD ["pnpm", "dev"]
