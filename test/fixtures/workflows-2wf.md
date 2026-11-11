## Triage tickets
Trigger: incoming ticket
Steps:
1. Parse body
2. Classify urgency
Quality bar: Response within 5 minutes
Checked by: lead
Done when: Ticket tagged
Ships to: support-queue
Source: doc:triage

## Resolve refund
Trigger: customer refund request
Steps:
1. Verify payment status
2. Process refund in stripe
Rules:
- Never exceed $100 without manager
Exceptions:
- VIP users can receive up to $500
Checked by: manager
Done when: Refund receipt sent
Ships to: payments
Never without me: all refunds require manual check
Source: doc:refunds
