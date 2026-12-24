# Desktop POS and order management

## Scope

The Tauri desktop app now provides a local-first restaurant POS using the existing SQLite schema. The Express API remains the cloud boundary; the desktop never connects to MySQL. This phase adds order entry and local synchronization events, not an outbox uploader or a catalog provisioning API.

## Local workflows

- Sign in through the existing API or unlock a previously authorized offline account. The POS requires `pos.access`; order creation, discounts, finalization, completion, voids and customer edits each check their permission from the signed offline grant.
- Pick a local product variant, search and filter categories, adjust quantities, save and reopen draft orders, and add line notes.
- Create dine-in, takeaway and delivery drafts. Dine-in tables must belong to the signed-in branch and cannot be assigned while another active order occupies them. Delivery requires a recipient, phone, address and nonnegative fee.
- Search and create customers locally. Customer changes are stored with their own outbox event.
- Choose a locally provisioned tax rate, apply a fixed order discount only with `pos.discount.apply`, and enter split cash/card/bank-transfer/other payments. Cash tender above the applied amount records change; non-cash tender must match the amount.
- Complete a finalized order to release its table. Void is available only for a paid finalized order and records a full refund; the operator must confirm the refund was processed outside the application. No gateway or refund processor is integrated.

Prices and payment amounts are integer PKR paisa. Tax and discount allocation use shared integer/BigInt calculations with half-up tax rounding. Ingredient quantities use six decimal places. Recipe yield is normalized to the same scale before ingredient requirements are calculated.

## Atomic SQLite boundaries

SQLite migrations `004_pos_checkout.sql` and `006_order_lifecycle.sql` add single-statement request tables whose triggers process a complete logical operation inside SQLite’s statement transaction:

- Saving a draft atomically writes the order header, replaces draft lines and modifiers, saves delivery information, and appends an outbox event.
- Creating/updating a customer atomically changes the customer and appends an outbox event.
- Checkout validates a nonempty payment split, exact payable total, branch stock location, effective recipes, and aggregated ingredient quantities. One successful statement records payments, finalizes the order, writes product/variant and recipe/unit snapshots, decrements inventory and WAC value, appends immutable sale movements and history, and creates `order.finalized` in the outbox.
- Any validation, constraint or trigger error aborts the statement and its side effects. A second checkout cannot finalize the same order because the request and draft status are unique/checked.
- Completion appends status history and `order.completed`. Void inserts full payment refund records, changes payment state, restores each consumed ingredient at its sale-time cost, writes reversal stock movements linked through `reversal_of_id`, and adds `order.voided`, all in one statement.

The existing API-side `consumeSaleIngredients` and MySQL equivalent also use exact scaled recipe yield arithmetic. The desktop uses SQLite triggers because the Tauri SQL plugin is asynchronous and does not expose a transaction-scoped connection to the React repository; running that synchronous SQL.js service through separate pooled plugin calls would not preserve atomicity.

## Local data requirements and unavailable integrations

The POS does not create sample production data. Before use, local SQLite must already contain the signed organization, branch, user, registered device, one active branch stock location, products/variants, categories, effective recipes, ingredients, inventory balances/costs, tax rates, tables and customers for that branch. It verifies the organization, branch, device and stock location, and the database revalidates those relationships during draft writes and checkout.

The existing API has no catalog, branch configuration, customer, table or inventory provisioning/download routes, and no sync-inbox/outbox upload routes. Therefore an empty local database shows a setup-required state; the user cannot create orders until a trusted provisioning mechanism populates SQLite. Outbox events remain pending and the UI reports their count. The desktop never claims events were uploaded.

The database has no product-image URL or modifier-definition tables. Product cards use an offline-safe visual fallback, and configured modifier selection is not available; modifier snapshots remain supported for future catalog data. Delivery status is initialized as `pending`; delivery dispatch workflows are not included. Printer drivers and actual printing remain deferred.

## Development and migrations

The Tauri app embeds SQLite migrations 001–006. The API migration command can also initialize/inspect a SQLite database for automated checks. Cloud migrations 003 and 004 add customer and order-lifecycle permissions; SQLite 005 and 006 add the matching local permissions and triggers.

```sh
pnpm --filter @restaurant/desktop dev
pnpm --filter @restaurant/desktop build
pnpm --filter @restaurant/api test
```

Set the registered POS device UUID and the API URL/offline public key in `apps/desktop/.env`. API MySQL credentials remain exclusively in `apps/api/.env`. See [authentication and authorization](authentication-authorization.md) and [database relationships](database-relationships.md) for identity and data ownership.
