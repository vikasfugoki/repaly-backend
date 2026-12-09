#!/usr/bin/env bash
# Deploys the code of the Facebook live DM Lambdas (one zip, three handlers). Tests run first.
# Usage: lambdas/facebook-live/deploy.sh            (needs AWS credentials for account 225989378089)
set -euo pipefail
cd "$(dirname "$0")"
export AWS_REGION=us-west-1

python3 -m unittest discover -s tests -q

zip_file="$(mktemp -d)/fb-live.zip"
python3 - "$zip_file" <<'EOF'
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as z:
    for name in ("common.py", "processor.py", "ws.py", "push.py"):
        z.write(name, name)
EOF

for fn in fb_dm_processor fb_live_ws fb_live_push; do
  aws lambda update-function-code --function-name "$fn" --zip-file "fileb://$zip_file" --query LastUpdateStatus --output text >/dev/null
  aws lambda wait function-updated-v2 --function-name "$fn"
  echo "deployed $fn"
done
