#!/usr/bin/env bash
# What the WhatsApp AI agent needs on AWS. Every command is safe to run again.
#
#   ./scripts/aws/whatsapp-ai-agent.sh table              create the DynamoDB table
#   ./scripts/aws/whatsapp-ai-agent.sh chatbot            let whatsapp_processor read it
#   ./scripts/aws/whatsapp-ai-agent.sh test-chat <user>   let the backend's IAM user run whatsapp_processor, for test chats
#   ./scripts/aws/whatsapp-ai-agent.sh status             show what exists
#
# Order: `table` and `chatbot`, then deploy whatsapp_processor, then the backend. Until the Lambda can read the table
# it answers as it did without an agent.
set -euo pipefail

export AWS_PAGER=""
REGION="${AWS_REGION:-us-west-1}"
TABLE="whatsapp_ai_agents"
FUNCTION="whatsapp_processor"

describe() { aws dynamodb describe-table --region "$REGION" --table-name "$TABLE" --query "$1" --output text; }
lambda_config() { aws lambda get-function-configuration --region "$REGION" --function-name "$FUNCTION" --query "$1" --output text; }

table() {
  if describe Table.TableStatus >/dev/null 2>&1; then
    echo "$TABLE: already there"
    return
  fi
  aws dynamodb create-table --region "$REGION" --table-name "$TABLE" --billing-mode PAY_PER_REQUEST \
    --attribute-definitions AttributeName=account_id,AttributeType=S AttributeName=item_key,AttributeType=S \
    --key-schema AttributeName=account_id,KeyType=HASH AttributeName=item_key,KeyType=RANGE >/dev/null
  aws dynamodb wait table-exists --region "$REGION" --table-name "$TABLE"
  echo "$TABLE: created"
}

# Reading only, and only that table.
chatbot() {
  local role
  role=$(lambda_config Role)
  aws iam put-role-policy --role-name "${role##*/}" --policy-name read-whatsapp-ai-agents \
    --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":\"dynamodb:Query\",\"Resource\":\"$(describe Table.TableArn)\"}]}"
  echo "${role##*/}: may read $TABLE"
}

test_chat() {
  local user="${1:?Give the IAM user of the backend (the one AWS_ACCESS_ID belongs to)}"
  aws iam put-user-policy --user-name "$user" --policy-name invoke-whatsapp-processor \
    --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":\"lambda:InvokeFunction\",\"Resource\":\"$(lambda_config FunctionArn)\"}]}"
  echo "$user: may run $FUNCTION"
}

status() {
  echo "$TABLE: $(describe 'Table.[TableStatus,ItemCount]' 2>/dev/null | tr '\t' ' ' || echo missing)"
  local role
  role=$(lambda_config Role)
  aws iam get-role-policy --role-name "${role##*/}" --policy-name read-whatsapp-ai-agents >/dev/null 2>&1 &&
    echo "$FUNCTION: may read it" || echo "$FUNCTION: may not read it yet"
}

case "${1:-}" in
  table) table ;;
  chatbot) chatbot ;;
  test-chat) test_chat "${2:-}" ;;
  status) status ;;
  *)
    sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'
    exit 1
    ;;
esac
