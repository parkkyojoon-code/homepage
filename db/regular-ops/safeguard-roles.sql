-- Applied by the schema owner, after the regular worker roles exist.
GRANT SELECT,INSERT,UPDATE ON regular27.lms_bill_checks TO regular27_lms;
GRANT SELECT ON regular27.lms_bill_input,regular27.lms_guard TO regular27_lms;
GRANT SELECT ON regular27.lms_bill_ready TO regular27_billing;
GRANT SELECT ON regular27.lms_source_check TO regular27_lms,regular27_billing;
