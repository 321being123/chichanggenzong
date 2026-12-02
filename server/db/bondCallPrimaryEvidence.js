// Same-day supporting evidence must never displace a complete issuer decision.
function hasCompleteIssuerCallNotice(candidate) {
  return `
    (${candidate}.event_type IN ('exercise','implementation')
     AND ${candidate}.details->>'call_kind' = 'early'
     AND ${candidate}.title ~ '(法律意见书|核查意见)[[:space:]]*$'
     AND EXISTS (
       SELECT 1 FROM event.convertible_bond_call_events issuer
        WHERE issuer.source_id = ${candidate}.source_id
          AND issuer.instrument_id = ${candidate}.instrument_id
          AND issuer.announced_at = ${candidate}.announced_at
          AND issuer.event_type IN ('exercise','implementation')
          AND issuer.details->>'call_kind' = 'early'
          AND issuer.parse_status = 'complete'
          AND issuer.title ~ '提前赎回.*的公告[[:space:]]*$'
          AND issuer.title !~ '(提示性|法律意见|核查意见)'
          AND issuer.decision_date IS NOT NULL
          AND issuer.last_trade_date IS NOT NULL
          AND issuer.last_conversion_date IS NOT NULL
          AND issuer.redemption_record_date IS NOT NULL
          AND issuer.redemption_price IS NOT NULL
          AND (${candidate}.parse_status <> 'complete' OR ${candidate}.decision_date IS NULL OR ${candidate}.decision_date = issuer.decision_date)
          AND (${candidate}.last_trade_date IS NULL OR ${candidate}.last_trade_date = issuer.last_trade_date)
          AND (${candidate}.last_conversion_date IS NULL OR ${candidate}.last_conversion_date = issuer.last_conversion_date)
          AND (${candidate}.redemption_record_date IS NULL OR ${candidate}.redemption_record_date = issuer.redemption_record_date)
          AND (${candidate}.redemption_price IS NULL OR ${candidate}.redemption_price = issuer.redemption_price)
     )) IS TRUE
  `;
}

module.exports = { hasCompleteIssuerCallNotice };
