-- Existing categories require explicit classification before inclusion in operating profit.
ALTER TABLE expense_categories ADD COLUMN category_type ENUM('operating','inventory','unclassified') NOT NULL DEFAULT 'unclassified';
CREATE INDEX ix_expenses_org_branch_date ON expenses(organization_id,branch_id,incurred_at);
