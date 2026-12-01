#!/bin/bash
set -euo pipefail

TOKEN="$1"
DOMAIN="https://qddjtx.com"

echo "=== 执行测试请求 ==="
echo ""

# 执行一次月视图请求
echo "发送月视图请求..."
start=$(date +%s%3N)
response=$(curl -s -w "\n%{http_code}" -H "Cookie: admin_token=$TOKEN" "${DOMAIN}/api/analytics/traffic?view=month&compare=true")
end=$(date +%s%3N)
http_code=$(echo "$response" | tail -n1)
elapsed=$((end - start))

echo "HTTP: $http_code | 客户端耗时: ${elapsed}ms"
echo ""

if [[ $http_code == "200" ]]; then
    echo "✅ 请求成功"
    echo ""
    echo "等待 10 秒后查询服务端日志..."
    sleep 10
else
    echo "❌ 请求失败"
    exit 1
fi
