#!/usr/bin/env bash
# Deploys the whatsapp_processor Lambda (inbox, broadcasts and the AI chatbot of every WhatsApp number). Tests run first.
# Usage: lambdas/whatsapp-processor/deploy.sh      (needs AWS credentials for account 225989378089)
#
# It is also changed straight on AWS sometimes. LIVE_SHA256 is the code this folder was last the same as: when AWS has
# something else, this stops, as deploying would wipe that change. Commit LIVE_SHA256 after each deploy.
set -euo pipefail
cd "$(dirname "$0")"
export AWS_REGION=us-west-1 AWS_PAGER=""
fn=whatsapp_processor
config() { aws lambda get-function-configuration --function-name "$fn" --query "$1" --output text; }

python3 -m unittest discover -s tests -q

live=$(config CodeSha256)
if [ "$live" != "$(cat LIVE_SHA256)" ]; then
  echo "$fn was changed on AWS ($live). Download it, bring that change into this folder, then put its sha in LIVE_SHA256." >&2
  exit 1
fi

# Sheets are kept in memory between messages; 128 MB was nearly full without them.
if [ "$(config MemorySize)" -lt 256 ]; then
  aws lambda update-function-configuration --function-name "$fn" --memory-size 256 >/dev/null
  aws lambda wait function-updated-v2 --function-name "$fn"
  echo "$fn: memory is now 256 MB"
fi

backup=$(aws lambda publish-version --function-name "$fn" --description "before deploy of $(git rev-parse --short HEAD)" \
  --query Version --output text)
zip_file="$(mktemp -d)/whatsapp-processor.zip"
python3 - "$zip_file" <<'PY'
import glob, sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as z:
    for name in sorted(glob.glob("*.py")):
        z.write(name, name)
PY
aws lambda update-function-code --function-name "$fn" --zip-file "fileb://$zip_file" \
  --revision-id "$(config RevisionId)" >/dev/null
aws lambda wait function-updated-v2 --function-name "$fn"
config CodeSha256 > LIVE_SHA256
echo "deployed $fn. To go back: version $backup has the code from before"
