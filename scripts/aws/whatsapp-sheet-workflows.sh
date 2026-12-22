#!/usr/bin/env bash
# What the WhatsApp sheet workflows need on AWS. Every command is safe to run again.
#
#   ./scripts/aws/whatsapp-sheet-workflows.sh tables                  create the four DynamoDB tables
#   ./scripts/aws/whatsapp-sheet-workflows.sh chatbot <function>      let that Lambda (whatsapp_processor) read the sheets shared with the chatbot
#   ./scripts/aws/whatsapp-sheet-workflows.sh schedule <function>     run the job every 5 minutes on that backend Lambda
#   ./scripts/aws/whatsapp-sheet-workflows.sh unschedule <function>   stop running it
#   ./scripts/aws/whatsapp-sheet-workflows.sh status                  show what exists
#
# Order: `tables` first, then deploy the backend, then `schedule`. The schedule must
# not be on before the deployed backend knows the job: the old code would take the
# event for an HTTP request and fail every 5 minutes. `chatbot` can run any time after
# `tables`; until then the chatbot answers without the sheets.
#
# Only one backend Lambda should have the schedule, as they share the tables.
set -euo pipefail

export AWS_PAGER=""
REGION="${AWS_REGION:-us-west-1}"
RULE="whatsapp-sheet-workflows-every-5-minutes"
EVENT='{"source":"repaly.schedule","job":"whatsapp-sheet-workflows"}'

WORKFLOWS="whatsapp_sheet_workflows"
ROWS="whatsapp_sheet_workflow_rows"
SENDS="whatsapp_sheet_workflow_sends"
CHATBOT="whatsapp_chatbot_sheets"
CHATBOT_POLICY="read-whatsapp-chatbot-sheets"

dynamodb() { aws dynamodb --region "$REGION" "$@"; }

exists() { dynamodb describe-table --table-name "$1" >/dev/null 2>&1; }

create() {
  local table="$1"
  shift
  if exists "$table"; then
    echo "$table: already there"
    return
  fi
  dynamodb create-table --table-name "$table" --billing-mode PAY_PER_REQUEST "$@" >/dev/null
  dynamodb wait table-exists --table-name "$table"
  echo "$table: created"
}

tables() {
  create "$WORKFLOWS" \
    --attribute-definitions AttributeName=account_id,AttributeType=S AttributeName=workflow_id,AttributeType=S \
    --key-schema AttributeName=account_id,KeyType=HASH AttributeName=workflow_id,KeyType=RANGE

  create "$ROWS" \
    --attribute-definitions AttributeName=workflow_id,AttributeType=S AttributeName=row_key,AttributeType=S \
    --key-schema AttributeName=workflow_id,KeyType=HASH AttributeName=row_key,KeyType=RANGE

  create "$SENDS" \
    --attribute-definitions \
      AttributeName=workflow_id,AttributeType=S \
      AttributeName=send_id,AttributeType=S \
      AttributeName=created_at,AttributeType=S \
      AttributeName=pending_workflow_id,AttributeType=S \
    --key-schema AttributeName=workflow_id,KeyType=HASH AttributeName=send_id,KeyType=RANGE \
    --local-secondary-indexes '[{
      "IndexName": "created_at_index",
      "KeySchema": [
        {"AttributeName": "workflow_id", "KeyType": "HASH"},
        {"AttributeName": "created_at", "KeyType": "RANGE"}
      ],
      "Projection": {"ProjectionType": "ALL"}
    }]' \
    --global-secondary-indexes '[{
      "IndexName": "pending_index",
      "KeySchema": [
        {"AttributeName": "pending_workflow_id", "KeyType": "HASH"},
        {"AttributeName": "created_at", "KeyType": "RANGE"}
      ],
      "Projection": {"ProjectionType": "ALL"}
    }]'

  create "$CHATBOT" \
    --attribute-definitions AttributeName=account_id,AttributeType=S AttributeName=item_key,AttributeType=S \
    --key-schema AttributeName=account_id,KeyType=HASH AttributeName=item_key,KeyType=RANGE

  # Sends are kept 90 days: DynamoDB deletes them after `expires_at`.
  local ttl
  ttl=$(dynamodb describe-time-to-live --table-name "$SENDS" \
    --query 'TimeToLiveDescription.TimeToLiveStatus' --output text 2>/dev/null || echo UNKNOWN)
  if [ "$ttl" = "ENABLED" ] || [ "$ttl" = "ENABLING" ]; then
    echo "$SENDS: expiry already on"
  elif dynamodb update-time-to-live --table-name "$SENDS" \
    --time-to-live-specification Enabled=true,AttributeName=expires_at >/dev/null 2>&1; then
    echo "$SENDS: expiry on (expires_at)"
  else
    echo "$SENDS: could not turn expiry on. Sends will be kept until deleted with their workflow"
  fi
}

function_arn() {
  aws lambda get-function --region "$REGION" --function-name "$1" \
    --query 'Configuration.FunctionArn' --output text
}

schedule() {
  local name="${1:?Give the backend Lambda: schedule <function>}"
  local lambda rule
  lambda=$(function_arn "$name")

  rule=$(aws events put-rule --region "$REGION" --name "$RULE" \
    --schedule-expression "rate(5 minutes)" --state ENABLED \
    --description "Reads the sheets WhatsApp numbers follow and sends their order updates" \
    --query 'RuleArn' --output text)

  aws lambda add-permission --region "$REGION" --function-name "$name" \
    --statement-id "$RULE" --action lambda:InvokeFunction \
    --principal events.amazonaws.com --source-arn "$rule" >/dev/null 2>&1 ||
    echo "$name: the rule may already invoke it"

  aws events put-targets --region "$REGION" --rule "$RULE" \
    --targets "[{\"Id\":\"backend\",\"Arn\":\"$lambda\",\"Input\":$(printf '%s' "$EVENT" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))')}]" >/dev/null
  echo "$RULE: every 5 minutes on $name"
}

# Reading only, and only that table.
chatbot() {
  local name="${1:?Give the chatbot Lambda: chatbot <function>}"
  local role table
  role=$(aws lambda get-function-configuration --region "$REGION" --function-name "$name" \
    --query 'Role' --output text)
  table=$(dynamodb describe-table --table-name "$CHATBOT" --query 'Table.TableArn' --output text)
  aws iam put-role-policy --role-name "${role##*/}" --policy-name "$CHATBOT_POLICY" \
    --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":[\"dynamodb:Query\",\"dynamodb:BatchGetItem\"],\"Resource\":\"$table\"}]}"
  echo "${role##*/}: may read $CHATBOT"
}

unschedule() {
  local name="${1:?Give the backend Lambda: unschedule <function>}"
  aws events remove-targets --region "$REGION" --rule "$RULE" --ids backend >/dev/null 2>&1 || true
  aws events delete-rule --region "$REGION" --name "$RULE" >/dev/null 2>&1 || true
  aws lambda remove-permission --region "$REGION" --function-name "$name" \
    --statement-id "$RULE" >/dev/null 2>&1 || true
  echo "$RULE: removed"
}

status() {
  for table in "$WORKFLOWS" "$ROWS" "$SENDS" "$CHATBOT"; do
    if exists "$table"; then
      echo "$table: $(dynamodb describe-table --table-name "$table" \
        --query 'Table.[TableStatus,ItemCount]' --output text | tr '\t' ' ') items"
    else
      echo "$table: missing"
    fi
  done
  aws events describe-rule --region "$REGION" --name "$RULE" \
    --query '[Name,ScheduleExpression,State]' --output text 2>/dev/null | tr '\t' ' ' ||
    echo "$RULE: not scheduled"
  aws events list-targets-by-rule --region "$REGION" --rule "$RULE" \
    --query 'Targets[].Arn' --output text 2>/dev/null || true
}

case "${1:-}" in
  tables) tables ;;
  schedule) schedule "${2:-}" ;;
  unschedule) unschedule "${2:-}" ;;
  chatbot) chatbot "${2:-}" ;;
  status) status ;;
  *)
    sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'
    exit 1
    ;;
esac
