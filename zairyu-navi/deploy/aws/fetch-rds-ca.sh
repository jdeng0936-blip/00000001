#!/usr/bin/env bash
# AWS RDS 的根证书包（应用 sslmode=verify-full 的 sslrootcert，镜像里在 /etc/zairyu/rds-ca.pem）。
# 仓库里存的是东京、大阪两个区域的包连在一起（deploy/aws/ca/rds-ca.pem），下载时的校验值在 deploy/aws/ca/SHA256SUMS（2026-12-12 从
# https://truststore.pki.rds.amazonaws.com/<区域>/<区域>-bundle.pem 下载：每个区域 3 张根证书，RSA2048 G1 到 2061 年，RSA4096 G1、ECC384 G1 到 2121 年）。
# 用法：
#   ./fetch-rds-ca.sh --check    重新下载，和 SHA256SUMS 比；不一样时退出码 1（AWS 换了包：看下面打印的证书，人确认后用 --update）
#   ./fetch-rds-ca.sh --update   重新下载，打印每张证书的主题、到期日和指纹，写回 rds-ca.pem 和 SHA256SUMS（之后提交、重新构建镜像）
# 换 CA 时（docs/ops.md 11.1）：新旧根证书都在这个包里，先换镜像，再在 RDS 上换 ca_cert_identifier。
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ca="$here/ca"
mode="${1:-}"
[ "$mode" = --check ] || [ "$mode" = --update ] || { echo "用法：$0 --check | --update" >&2; exit 2; }
command -v curl >/dev/null || { echo "fetch-rds-ca: 要先装 curl" >&2; exit 2; }

tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
for r in ap-northeast-1 ap-northeast-3; do
  if ! curl -fsS --proto '=https' --tlsv1.2 -m 30 -o "$tmp/$r-bundle.pem" "https://truststore.pki.rds.amazonaws.com/$r/$r-bundle.pem"; then
    echo "fetch-rds-ca: 下载不了 $r 的证书包" >&2; exit 3
  fi
done

if [ "$mode" = --check ]; then
  if (cd "$tmp" && sha256sum -c --quiet "$ca/SHA256SUMS"); then echo "fetch-rds-ca: 和仓库里的一样" >&2; exit 0; fi
  echo "fetch-rds-ca: AWS 发布的证书包和仓库里的不一样，看清新的证书后用 --update" >&2
  exit 1
fi

for f in "$tmp"/ap-northeast-1-bundle.pem "$tmp"/ap-northeast-3-bundle.pem; do
  echo "== $(basename "$f")"
  awk -v d="$tmp" '/BEGIN CERT/{n++} {print > (d "/c" n ".crt")}' "$f"
  for c in "$tmp"/c*.crt; do openssl x509 -in "$c" -noout -subject -enddate -fingerprint -sha256; done
  rm -f "$tmp"/c*.crt
done
cat "$tmp/ap-northeast-1-bundle.pem" "$tmp/ap-northeast-3-bundle.pem" >"$ca/rds-ca.pem"
(cd "$tmp" && sha256sum ap-northeast-1-bundle.pem ap-northeast-3-bundle.pem) >"$ca/SHA256SUMS"
echo "fetch-rds-ca: 写好了 $ca/rds-ca.pem 和 SHA256SUMS，提交后重新构建镜像" >&2
