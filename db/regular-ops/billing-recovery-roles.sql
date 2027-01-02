-- The billing role continues to use the original lms_bill_ready view and
-- bill_closures columns. Staff actions and evidence are private to the web app.
GRANT SELECT ON regular27.lms_bill_ready TO regular27_billing;
REVOKE ALL ON regular27.bill_actions,regular27.billing_guard FROM regular27_billing;
