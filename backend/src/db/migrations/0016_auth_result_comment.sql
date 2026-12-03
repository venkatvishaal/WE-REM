-- SPF/DMARC inside auth_result_json are recorded for audit only. Guarded by a self-check so a later reader can't miss it.
COMMENT ON COLUMN email_messages.auth_result_json IS
  'Audit record of mail authentication. spf and dmarc are DECORATIVE: never filter, score or enforce on them. spfIpSource says where the IP came from (none | received-header | relay-unverified | google-delivery). Only auth_tier carries trust.';
