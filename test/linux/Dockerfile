FROM node:24-bookworm-slim
# Override these to use faster mirrors.
ARG APT_MIRROR=deb.debian.org
ARG NPM_REGISTRY=https://registry.npmjs.org
RUN sed -i "s/deb.debian.org/$APT_MIRROR/" /etc/apt/sources.list.d/debian.sources && apt-get update -qq && apt-get install -y -qq bubblewrap ca-certificates git procps >/dev/null
RUN npm install --global --silent --registry "$NPM_REGISTRY" @openai/codex@0.180.0
COPY . /src
# Root, because some kernels do not let other users create the sandbox inside a container.
ENV HOME=/root CODEX_BG_E2E_CONTAINER=1
WORKDIR /work
CMD ["node", "/src/test/linux/e2e.mjs"]
