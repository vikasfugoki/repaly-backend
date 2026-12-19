# Stops all processing by disabling this Lambda's SQS trigger (used after MAX_ATTEMPTS failures).

import logging

from helpers import log

_lambda = None  # boto3 Lambda client, created only when we actually need to stop


def stop_processing(function_name: str, queue_arn: str, reason: dict) -> bool:
    # finds the SQS trigger of this function for this queue and turns it off; True if it was disabled
    global _lambda
    try:
        if _lambda is None:
            import boto3
            _lambda = boto3.client("lambda")
        mappings = _lambda.list_event_source_mappings(FunctionName=function_name, EventSourceArn=queue_arn)
        disabled = False
        for m in mappings.get("EventSourceMappings", []):
            if m.get("State") not in {"Disabled", "Disabling"}:
                _lambda.update_event_source_mapping(UUID=m["UUID"], Enabled=False)
                disabled = True
        log(logging.CRITICAL, "PROCESSING_STOPPED", function=function_name, queue=queue_arn,
            disabled=disabled, **reason)
        return disabled
    except Exception as exc:  # if we can't disable, messages keep retrying; the alarm will still catch it
        log(logging.CRITICAL, "PROCESSING_STOP_FAILED", error=str(exc), **reason)
        return False
