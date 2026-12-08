#!/usr/bin/env bash
set -euo pipefail

NPM_PACKAGE="${SATURN_NPM_PACKAGE:-@saturn-universe/cli}"
NPM_VERSION="${SATURN_VERSION:-latest}"
NPM_REGISTRY=""
IMAGE_REGISTRY="${SATURN_DOCKER_REGISTRY:-ghcr.io/saturn-universe/saturn}"
IMAGE_TAG="${SATURN_DOCKER_TAG:-latest}"
DOCKER_MODE="pull"
INSTALL_CLI=1
INSTALL_DOCKER=1

usage() {
  cat <<'EOF'
Saturn installer

Usage: ./install.sh [options]

Options:
  --version VERSION       npm version or dist-tag (default: latest)
  --npm-package NAME      npm package name (default: @saturn-universe/cli)
  --registry URL          npm registry URL
  --docker-registry NAME  Registry prefix for sandbox images (default: ghcr.io/saturn-universe/saturn)
  --docker-tag TAG        Sandbox image tag (default: latest)
  --docker-build          Build images from this checkout instead of pulling
  --no-cli                Skip npm CLI installation
  --no-docker             Skip Docker image installation
  -h, --help              Show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version|--npm-package|--registry|--docker-registry|--docker-tag)
      if [ "$#" -lt 2 ] || [[ "$2" == --* ]]; then
        echo "Missing value for $1" >&2
        exit 2
      fi
      ;;
  esac
  case "$1" in
    --version) NPM_VERSION="$2"; shift 2 ;;
    --npm-package) NPM_PACKAGE="$2"; shift 2 ;;
    --registry) NPM_REGISTRY="$2"; shift 2 ;;
    --docker-registry) IMAGE_REGISTRY="${2%/}"; shift 2 ;;
    --docker-tag) IMAGE_TAG="$2"; shift 2 ;;
    --docker-build) DOCKER_MODE="build"; shift ;;
    --no-cli) INSTALL_CLI=0; shift ;;
    --no-docker) INSTALL_DOCKER=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [ "$INSTALL_CLI" -eq 1 ]; then
  command -v node >/dev/null 2>&1 || { echo "Node.js 26 or newer is required." >&2; exit 1; }
  node_major="$(node -p 'process.versions.node.split(".")[0]')"
  [ "$node_major" -ge 26 ] || { echo "Node.js 26 or newer is required." >&2; exit 1; }
  command -v npm >/dev/null 2>&1 || { echo "npm is required." >&2; exit 1; }
  npm_spec="$NPM_PACKAGE"
  case "$NPM_PACKAGE" in
    ./*|../*|/*|[A-Za-z]:[\\/]*|https://*|http://*|file:*) ;;
    *) npm_spec="${NPM_PACKAGE}@${NPM_VERSION}" ;;
  esac
  echo "Installing ${npm_spec} ..."
  if [ -n "$NPM_REGISTRY" ]; then
    npm install --global --registry "$NPM_REGISTRY" "$npm_spec"
  else
    npm install --global "$npm_spec"
  fi
fi

docker_unavailable() {
  echo "Warning: $1. Start Docker to install the sandbox later, or pass --no-docker to skip it." >&2
  if [ "$INSTALL_CLI" -eq 0 ] || [ "$DOCKER_MODE" = "build" ]; then exit 1; fi
}

if [ "$INSTALL_DOCKER" -eq 1 ]; then
  if ! command -v docker >/dev/null 2>&1; then
    docker_unavailable "Docker is unavailable"
  elif [ "$DOCKER_MODE" = "build" ]; then
    [ -f "docker/sandboxes/build.sh" ] || { echo "Run --docker-build from the Saturn repository root." >&2; exit 1; }
    ./docker/sandboxes/build.sh --tag "$IMAGE_TAG"
  else
    image_prefix="${IMAGE_REGISTRY:+${IMAGE_REGISTRY}/}saturn-sandbox"
    image="${image_prefix}:${IMAGE_TAG}"
    echo "Pulling ${image} ..."
    docker pull "$image" || docker_unavailable "Could not pull the sandbox image"
  fi
fi

echo "Saturn installation complete. Run 'saturn provider add' and then 'saturn'."
